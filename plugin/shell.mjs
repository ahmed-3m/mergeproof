// A small, conservative reader for the shell line a Bash tool call runs, just
// enough for the preflight hook: does it run `gh pr create` as a command (not
// as an argument, inside quotes or in a heredoc body), from which directory
// (`cd x && ...`), and against which base (`--base`)?
//
// It is no shell. Anything it cannot read for sure (a `cd "$DIR"`, a
// `--base "$B"`) is reported as unknown, and the hook then fails open.

const OPERATORS = new Set([';', '&', '|', '(', ')', '`', '\n']);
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
 * { words: [{ text, dynamic }], sep } where `dynamic` marks a word with a
 * `$` or backtick expansion and `sep` is the operator that ended it.
 */
export function splitCommands(line) {
  const commands = [];
  let words = [];
  let word = null; // { text, dynamic }
  let dropNext = false; // the next word is a redirection target
  const heredocs = []; // delimiters whose bodies start after the next newline
  const s = String(line);
  let i = 0;

  const endWord = () => {
    if (word === null) return;
    if (dropNext) dropNext = false;
    else words.push(word);
    word = null;
  };
  const endCommand = (sep) => {
    endWord();
    // Every operator is kept, even with no words before it: subshell edges so a
    // reader can pair each opener with its closer (a backtick both opens and
    // closes), and the `;`, `&&` or `|` after a `)` so the list around it reads
    // right (`(x) && cd a; ...`). A newline right after `&&`, `||` or `|` only
    // continues the line, so it ends nothing.
    const continued = sep === '\n' && words.length === 0 && ['&&', '||', '|'].includes(commands.at(-1)?.sep);
    if ((words.length > 0 || sep !== null) && !continued) commands.push({ words, sep });
    words = [];
  };
  const chars = () => (word ??= { text: '', dynamic: false });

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
        } else if ((s[i] === '$' && s[i + 1] === '(' && s[i + 2] !== '(') || s[i] === '`') {
          // A command substitution inside quotes still runs: read its
          // commands as a subshell, ahead of the command it feeds.
          const open = s[i] === '`' ? 1 : 2;
          const end = substitutionEnd(s, i + open, s[i] === '`');
          commands.push({ words: [], sep: '(' }, ...splitCommands(s.slice(i + open, end)), { words: [], sep: ')' });
          w.dynamic = true;
          w.text += s.slice(i, end + 1);
          i = end + 1;
        } else {
          if (s[i] === '$') w.dynamic = true;
          w.text += s[i++];
        }
      }
      i++;
    } else if (c === '#' && word === null) {
      while (i < s.length && s[i] !== '\n') i++;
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
    } else if (c === '$') {
      chars().dynamic = true;
      chars().text += c;
      i++;
    } else if (c === '&' && s[i + 1] === '>') {
      // `&>file`, `&>>file`: both output streams to a file, not the background.
      endWord();
      i += s[i + 2] === '>' ? 3 : 2;
      dropNext = true;
    } else if (OPERATORS.has(c)) {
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
  return commands;
}

// Where a `$( ... )` (or a backtick substitution) that starts at `from` ends:
// the index of its closing `)` or backtick, or the end of the line.
function substitutionEnd(s, from, backtick) {
  let depth = 1;
  let i = from;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') i += 2;
    else if (backtick) {
      if (c === '`') return i;
      i++;
    } else if (c === "'") {
      const end = s.indexOf("'", i + 1);
      i = end === -1 ? s.length : end + 1;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
      i++;
    } else {
      if (c === '(') depth++;
      if (c === ')' && --depth === 0) return i;
      i++;
    }
  }
  return s.length;
}

/**
 * The `gh pr create` (or `gh pr new`) the line runs, or null:
 *   { cds, base, head, repo, unknown, movesHead }
 * `cds` are the `cd`/`pushd` targets that run before it in the same shell, in
 * order. `base`, `head` and `repo` are its --base, --head and --repo values
 * (the last of each, as in gh) or null. `unknown` names what could not be
 * read for sure (a dynamic `cd`, a `cd` joined by `||` or inside an `if`,
 * loop or `case`, a dynamic flag value), or is null. `movesHead` names an
 * earlier `git` command that can move HEAD before the PR opens (`git commit`,
 * `git checkout`, ...), or is null.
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
  let inTick = false;
  let compound = 0; // how many `if`s, loops and `case`s are open here
  for (const { words, sep } of splitCommands(line)) {
    const before = prevSep;
    prevSep = sep;
    if (before === '||') listOr = true;
    if (words.length > 0) {
      let k = 0;
      while (k < words.length && (PREFIXES.has(words[k].text) || RESERVED.has(words[k].text) || ASSIGNMENT.test(words[k].text))) {
        if (COMPOUND_START.has(words[k].text)) compound++;
        k++;
      }
      const [cmd, ...args] = words.slice(k);
      if (cmd && COMPOUND_START.has(cmd.text)) compound++;
      if (cmd && COMPOUND_END.has(cmd.text) && compound > 0) compound--;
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
        return { cds, base: flags.base, head: flags.head, repo: flags.repo, unknown: unknown ?? flags.unknown, movesHead };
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
    // `( ... )`, `$( ... )` and backticks run in a subshell: whatever they
    // change (directory, unknowns, the list around them) is gone when they end.
    const opens = sep === '(' || (sep === '`' && !inTick);
    const closes = sep === ')' || (sep === '`' && inTick);
    if (sep === '`') inTick = !inTick;
    if (opens) {
      stack.push({ cds: [...cds], unknown, listCd, listOr, listCondCd, listStart, compound });
      listCd = listOr = listCondCd = false;
      listStart = cds.length;
    }
    if (closes && stack.length > 0) ({ cds, unknown, listCd, listOr, listCondCd, listStart, compound } = stack.pop());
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
 * the last of each flag wins.
 */
export function createFlags(words) {
  const out = { base: null, head: null, repo: null, unknown: null };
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
