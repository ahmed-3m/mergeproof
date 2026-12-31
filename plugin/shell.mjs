// A small, conservative reader for the shell line a Bash tool call runs, just
// enough for the preflight hook: does it run `gh pr create` as a command (not
// as an argument, inside quotes or in a heredoc body), from which directory
// (`cd x && ...`), and against which base (`--base`)?
//
// It is no shell. Anything it cannot read for sure (a `cd "$DIR"`, a
// `--base "$B"`) is reported as unknown, and the hook then fails open.

const OPERATORS = new Set([';', '&', '|', '(', ')', '\n']);
// Words that run the rest of the line as the command.
const PREFIXES = new Set(['{', '!', 'time', 'command', 'exec', 'env', 'nohup']);
// Reserved words a command may follow (`then gh pr create`), and the words that
// open and close an `if`, loop or `case`, whose body may not run.
const RESERVED = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do']);
const COMPOUND_START = new Set(['if', 'while', 'until', 'for', 'select', 'case']);
const COMPOUND_END = new Set(['fi', 'done', 'esac']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Split a shell line into simple commands. Each is
 * { words: [{ text, dynamic, split }], sep } where `dynamic` marks a word with
 * a `$` or backtick expansion, `split` one whose expansion can become several
 * words (unquoted, or "$@"), and `sep` is the operator that ended it. The
 * commands of a substitution come before the command it is part of, between a
 * `$(` and a `)` entry.
 */
export function splitCommands(line) {
  return readCommands(String(line), 0, false).commands;
}

// Read commands from `start` to the end of `s`, or, `nested`, to the `)` that
// closes the substitution it is in: { commands, end } with that `)`'s index.
function readCommands(s, start, nested) {
  const commands = [];
  let words = [];
  let word = null; // { text, dynamic, split }
  let dropNext = false; // the next word is a redirection target
  const heredocs = []; // delimiters whose bodies start after the next newline
  let depth = 0; // subshells open inside a nested read
  let i = start;

  const endWord = () => {
    if (word === null) return;
    if (dropNext) dropNext = false;
    else words.push(word);
    word = null;
  };
  const endCommand = (sep) => {
    endWord();
    // Every operator is kept, even with no words before it: subshell edges so a
    // reader can pair each opener with its closer, and the `;`, `&&` or `|`
    // after a `)` so the list around it reads right (`(x) && cd a; ...`).
    // A newline right after `&&`, `||` or `|` only continues the line, so it
    // ends nothing.
    const continued = sep === '\n' && words.length === 0 && ['&&', '||', '|'].includes(commands.at(-1)?.sep);
    if ((words.length > 0 || sep !== null) && !continued) commands.push({ words, sep });
    words = [];
  };
  const chars = () => (word ??= { text: '', dynamic: false, split: false });
  // A substitution (`$( )`, backticks, `<( )`) at i, whose body starts at
  // `from`: its commands run first, in a subshell, and it stays part of the word.
  const substitution = (from, split) => {
    let end;
    let inner;
    if (s[i] === '`') {
      end = from;
      while (end < s.length && s[end] !== '`') end += s[end] === '\\' ? 2 : 1;
      inner = readCommands(s.slice(from, end).replace(/\\([\\`$])/g, '$1'), 0, false).commands;
    } else ({ commands: inner, end } = readCommands(s, from, true));
    commands.push({ words: [], sep: '$(' }, ...inner, { words: [], sep: ')' });
    const w = chars();
    w.text += s.slice(i, end + 1);
    w.dynamic = true;
    if (split) w.split = true;
    i = end + 1;
  };

  while (i < s.length) {
    const c = s[i];
    if (c === '\\') {
      if (s[i + 1] === '\n') i += 2; // line continuation
      else {
        chars().text += s[i + 1] ?? '';
        i += 2;
      }
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      const stop = end === -1 ? s.length : end;
      chars().text += s.slice(i + 1, stop);
      i = stop + 1;
    } else if (c === '"') {
      const w = chars();
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`\n'.includes(s[i + 1])) {
          if (s[i + 1] !== '\n') w.text += s[i + 1];
          i += 2;
        } else if (s[i] === '`') substitution(i + 1, false);
        else if (s[i] === '$' && s[i + 1] === '(' && s[i + 2] !== '(') substitution(i + 2, false);
        else {
          if (s[i] === '$') {
            w.dynamic = true;
            // "$@", "${args[@]}" and "${!args[@]}" are several words even in quotes.
            const at = s.indexOf('@', i);
            const close = s.indexOf('}', i);
            if (at === i + 1 || (s[i + 1] === '{' && at !== -1 && (close === -1 || at < close))) w.split = true;
          }
          w.text += s[i++];
        }
      }
      i++;
    } else if (c === '#' && word === null) {
      while (i < s.length && s[i] !== '\n') i++;
    } else if ((c === '<' || c === '>') && s[i + 1] === '(') {
      substitution(i + 2, false); // a process substitution: one file name
    } else if (c === '<' || c === '>') {
      // A bare file-descriptor number before it ("2>") belongs to the redirection.
      if (word !== null && /^\d+$/.test(word.text) && !word.dynamic) word = null;
      else endWord();
      if (s.startsWith('<<<', i)) i += 3;
      else if (s.startsWith('<<', i)) {
        i += 2;
        const strip = s[i] === '-';
        if (strip) i++;
        while (s[i] === ' ' || s[i] === '\t') i++;
        let delim = '';
        while (i < s.length && !/[\s;&|()<>]/.test(s[i])) {
          if (s[i] !== "'" && s[i] !== '"' && s[i] !== '\\') delim += s[i];
          i++;
        }
        if (delim) heredocs.push({ delim, strip });
        continue;
      } else {
        i++;
        if (s[i] === '>' || s[i] === '|') i++;
        if (s[i] === '&') {
          // ">&2", ">&-": a descriptor, not a background operator.
          i++;
          while (i < s.length && /[\d-]/.test(s[i])) i++;
          continue;
        }
      }
      dropNext = true;
    } else if (c === '`') {
      substitution(i + 1, true);
    } else if (c === '$' && s[i + 1] === "'") {
      // $'...': a literal in which a backslash escapes, also a quote.
      const w = chars();
      for (i += 2; i < s.length && s[i] !== "'"; i++) {
        if (s[i] === '\\') {
          w.dynamic = true; // escapes are not decoded
          w.text += s[i++];
        }
        w.text += s[i] ?? '';
      }
      i++;
    } else if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
      substitution(i + 2, true);
    } else if (c === '$') {
      const w = chars();
      w.dynamic = true;
      if (/[\w{@*]/.test(s[i + 1] ?? '')) w.split = true;
      if (s[i + 1] === '(') {
        // $(( ... )): arithmetic, no commands.
        const end = arithmeticEnd(s, i + 1);
        w.text += s.slice(i, end);
        i = end;
      } else {
        w.text += c;
        i++;
      }
    } else if (c === '&' && s[i + 1] === '>') {
      // `&>file`, `&>>file`: both output streams to a file, not the background.
      endWord();
      i += s[i + 2] === '>' ? 3 : 2;
      dropNext = true;
    } else if (OPERATORS.has(c)) {
      if (nested && c === ')' && depth === 0) break;
      if (c === '(') depth++;
      if (c === ')') depth--;
      let sep = c;
      if ((c === '&' || c === '|') && s[i + 1] === c) sep = c + c;
      endCommand(sep);
      // `|&` is a pipe that carries stderr too: one `|`, no background `&`.
      i += c === '|' && sep === '|' && s[i + 1] === '&' ? 2 : sep.length;
      if (c === '\n') {
        // Heredoc bodies are data, never commands.
        for (const { delim, strip } of heredocs.splice(0)) {
          for (;;) {
            if (i >= s.length) break;
            let end = s.indexOf('\n', i);
            if (end === -1) end = s.length;
            let body = s.slice(i, end).replace(/\r$/, '');
            if (strip) body = body.replace(/^\t+/, '');
            // `$(cat <<EOF ... EOF)`: bash ends the body there, with a warning.
            if (nested && body.startsWith(`${delim})`)) {
              i = s.indexOf(`${delim})`, i) + delim.length;
              break;
            }
            i = end + 1;
            if (body === delim) break;
          }
        }
      }
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else {
      chars().text += c;
      i++;
    }
  }
  endCommand(null);
  return { commands, end: i };
}

// The index after the `)` that pairs with the `(` at `from`, or the end of the line.
function arithmeticEnd(s, from) {
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    if (s[i] === '(') depth++;
    if (s[i] === ')' && --depth === 0) return i + 1;
  }
  return s.length;
}

/**
 * The `gh pr create` (or `gh pr new`) the line runs, or null:
 *   { cds, base, head, repo, unknown, movesHead, ghRepo? }
 * `cds` are the `cd`/`pushd` targets that run before it in the same shell, in
 * order. `base`, `head` and `repo` are its --base, --head and --repo values
 * (the last of each, as in gh) or null. `unknown` names what could not be
 * read for sure (a dynamic `cd`, a `cd` joined by `||` or inside an `if`,
 * loop or `case`, a dynamic flag value, an unquoted `$FLAGS`), or is null. `movesHead` names an
 * earlier `git` command that can move HEAD before the PR opens (`git commit`,
 * `git checkout`, ...), or is null. `ghRepo` is the GH_REPO value the line sets
 * for it (`GH_REPO=o/r gh ...`, `export GH_REPO=o/r`), '' when it clears it
 * (`GH_REPO= gh ...`), absent when it sets none.
 */
export function findPullRequest(line) {
  if (typeof line !== 'string') return null;
  const stack = [];
  let cds = [];
  let unknown = null;
  let movesHead = null; // a subshell's commit is still a commit: never restored
  let prevSep = null;
  // Within one and-or list (up to `;`, a newline or a subshell), a `cd` next
  // to an `||` may or may not have run: `cd ../b || cd ../a && ...`. So may a
  // `cd` after `&&` in a list that ends before the PR: `false && cd ../a; ...`.
  // (Within the PR's own list, `x && cd a && gh ...` reaches gh only via the cd.)
  let listCd = false;
  let listOr = false;
  let listCondCd = false;
  let listStart = 0; // cds.length when the list began: `... &` runs it in a subshell
  const LIST_END = new Set([';', '\n', '&', null]);
  let ghRepo; // GH_REPO as set for the rest of the line
  let compound = 0; // how many `if`s, loops and `case`s are open here
  for (const { words, sep } of splitCommands(line)) {
    const before = prevSep;
    prevSep = sep;
    if (before === '||') listOr = true;
    if (words.length > 0) {
      let k = 0;
      let prefixRepo;
      while (k < words.length && (PREFIXES.has(words[k].text) || RESERVED.has(words[k].text) || ASSIGNMENT.test(words[k].text))) {
        if (COMPOUND_START.has(words[k].text)) compound++;
        prefixRepo = ghRepoValue(words[k]) ?? prefixRepo;
        k++;
      }
      const [cmd, ...args] = words.slice(k);
      if (cmd && COMPOUND_START.has(cmd.text)) compound++;
      if (cmd && COMPOUND_END.has(cmd.text) && compound > 0) compound--;
      // On its own or with `export`, GH_REPO=x holds for the rest of the line. An
      // empty one there may not run (`false && GH_REPO=; ...`), so it clears nothing.
      if (!cmd) ghRepo = prefixRepo || ghRepo;
      else if (['export', 'declare', 'typeset'].includes(cmd.text)) for (const w of args) ghRepo = ghRepoValue(w) || ghRepo;
      const prFlags = cmd && /(^|[/\\])gh(\.exe)?$/i.test(cmd.text) ? prCreateFlags(args) : null;
      // A `cd` in a pipeline or in the background runs in a subshell: it moves nothing.
      const ownShell = before !== '|' && sep !== '|' && sep !== '&';
      if (cmd && (cmd.text === 'cd' || cmd.text === 'pushd') && ownShell) {
        listCd = true;
        if (before === '&&' || before === '||') listCondCd = true;
        if (compound > 0) unknown ??= 'a cd inside an if, loop or case';
        const target = cdTarget(args);
        if (!target) cds.push('~');
        else if (target.dynamic || target.text === '-' || /^~[^/]/.test(target.text)) unknown ??= `cd ${target.text}`;
        else cds.push(target.text);
      } else if (prFlags) {
        if (listCd && listOr) unknown ??= 'a cd joined by ||';
        const flags = createFlags(prFlags);
        // On the gh command itself it always holds, also when empty (gh: unset).
        const setRepo = prefixRepo ?? ghRepo;
        return { cds, base: flags.base, head: flags.head, repo: flags.repo, unknown: unknown ?? flags.unknown, movesHead, ...(setRepo !== undefined && { ghRepo: setRepo }) };
      } else if (cmd && /(^|[/\\])git(\.exe)?$/i.test(cmd.text)) {
        movesHead ??= headMover(args);
      }
    }
    if (sep === '||') listOr = true;
    if (LIST_END.has(sep)) {
      if (sep === '&') cds.length = listStart; // the whole list ran in the background
      else if (listCd && listOr) unknown ??= 'a cd joined by ||';
      else if (listCondCd) unknown ??= 'a cd after && that may not have run';
      listCd = listOr = listCondCd = false;
      listStart = cds.length;
    }
    // `( ... )` and substitutions run in a subshell: whatever they change
    // (directory, unknowns, the list around them) is gone when they end.
    if (sep === '(' || sep === '$(') {
      stack.push({ cds: [...cds], unknown, listCd, listOr, listCondCd, listStart, compound, ghRepo, before: sep === '$(' ? before : sep });
      listCd = listOr = listCondCd = false;
      listStart = cds.length;
      prevSep = sep;
    }
    if (sep === ')' && stack.length > 0) {
      // After a substitution comes the command it is part of, joined to the
      // list by the operator before both.
      ({ cds, unknown, listCd, listOr, listCondCd, listStart, compound, ghRepo, before: prevSep } = stack.pop());
    }
  }
  return null;
}

// The flag words of `gh pr create` (or `new`), or null for any other gh
// command. gh also takes flags before and between the two command words
// (`gh -R o/r pr create`); there, one without an attached value takes the next word.
function prCreateFlags(args) {
  const flags = [];
  let inPr = false;
  for (let j = 0; j < args.length; j++) {
    const t = args[j].text;
    if (t.startsWith('-') && t !== '-') {
      flags.push(args[j]);
      if (!t.includes('=') && (t.startsWith('--') || t.length === 2) && j + 1 < args.length) flags.push(args[++j]);
    } else if (!inPr && t === 'pr') inPr = true;
    else if (inPr && (t === 'create' || t === 'new')) return [...flags, ...args.slice(j + 1)];
    else return null;
  }
  return null;
}

// The value of a `GH_REPO=value` word, or undefined.
function ghRepoValue({ text }) {
  return text.startsWith('GH_REPO=') ? text.slice('GH_REPO='.length) : undefined;
}

// The directory word of `cd`/`pushd` args: options first, `--` ends them.
function cdTarget(args) {
  for (let j = 0; j < args.length; j++) {
    const t = args[j].text;
    if (t === '--') return args[j + 1] ?? null;
    if (/^-[LPe@]+$/.test(t)) continue;
    return args[j];
  }
  return null;
}

// git subcommands that can move HEAD, so a check run before them would judge
// a commit the pull request will not have.
const HEAD_MOVERS = new Set(['commit', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'pull', 'cherry-pick', 'revert', 'am', 'stash']);
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

function headMover(args) {
  for (let j = 0; j < args.length; j++) {
    const t = args[j].text;
    if (GIT_VALUE_OPTIONS.has(t)) j++;
    else if (!t.startsWith('-')) return HEAD_MOVERS.has(t) ? `git ${t}` : null;
  }
  return null;
}

// gh pr create's options that take a value; every other option is a switch.
const LONG_VALUE = new Set(['title', 'body', 'body-file', 'base', 'head', 'repo', 'assignee', 'label', 'milestone', 'project', 'reviewer', 'template', 'recover']);
const SHORT_VALUE = { t: 'title', b: 'body', F: 'body-file', B: 'base', H: 'head', R: 'repo', a: 'assignee', l: 'label', m: 'milestone', p: 'project', r: 'reviewer', T: 'template' };
const WANTED = new Set(['base', 'head', 'repo']);

/**
 * --base, --head and --repo of `gh pr create`, read the way gh reads its
 * flags: option values are consumed whole (a `--title -Bdev` is a title), and
 * the last of each flag wins. A word that can expand to several may hold any
 * flag, so it makes the target unknown.
 */
export function createFlags(words) {
  const out = { base: null, head: null, repo: null, unknown: null };
  const splits = words.find((w) => w.split);
  if (splits) out.unknown = `the unquoted ${splits.text.split('\n')[0].slice(0, 80)}`;
  const seen = {};
  const take = (name, value) => {
    if (WANTED.has(name)) seen[name] = value ?? { text: '', dynamic: false };
  };
  for (let j = 0; j < words.length; j++) {
    const { text: t, dynamic } = words[j];
    if (t === '--') break;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
      if (!LONG_VALUE.has(name)) continue;
      take(name, eq === -1 ? words[++j] : { text: t.slice(eq + 1), dynamic });
    } else if (t.startsWith('-') && t.length > 1) {
      // A cluster of short switches, maybe ending in one that takes a value.
      for (let k = 1; k < t.length; k++) {
        const name = SHORT_VALUE[t[k]];
        if (!name) continue;
        const rest = t.slice(k + 1).replace(/^=/, '');
        take(name, rest ? { text: rest, dynamic } : words[++j]);
        break;
      }
    }
  }
  for (const name of WANTED) {
    const value = seen[name];
    if (!value) continue;
    if (!value.text) out.unknown ??= `--${name} with no value`;
    else if (value.dynamic) out.unknown ??= `--${name} ${value.text}`;
    else out[name] = value.text;
  }
  return out;
}
