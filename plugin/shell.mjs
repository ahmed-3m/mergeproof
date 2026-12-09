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
    if (words.length > 0 || sep === '(' || sep === ')') commands.push({ words, sep });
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
        } else {
          if (s[i] === '$' || s[i] === '`') w.dynamic = true;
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
    } else if (OPERATORS.has(c)) {
      let sep = c;
      if ((c === '&' || c === '|') && s[i + 1] === c) sep = c + c;
      endCommand(sep);
      i += sep.length;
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

/**
 * The `gh pr create` (or `gh pr new`) the line runs, or null:
 *   { cds: [dir, ...], base, unknown }
 * `cds` are the `cd`/`pushd` targets that run before it in the same shell,
 * in order; `base` is its --base/-B value or null; `unknown` names what could
 * not be read for sure (a dynamic `cd` or base), or is null.
 */
export function findPullRequest(line) {
  if (typeof line !== 'string') return null;
  const stack = [];
  let cds = [];
  let unknown = null;
  let prevSep = null;
  // Within one and-or list (up to `;`, a newline or a parenthesis), a `cd`
  // next to an `||` may or may not have run: `cd ../b || cd ../a && ...`.
  let listCd = false;
  let listOr = false;
  const LIST_END = new Set([';', '\n', '&', '(', ')', '`', null]);
  let inTick = false;
  for (const { words, sep } of splitCommands(line)) {
    const before = prevSep;
    prevSep = sep;
    if (before === '||') listOr = true;
    if (words.length > 0) {
      let k = 0;
      while (k < words.length && (PREFIXES.has(words[k].text) || ASSIGNMENT.test(words[k].text))) k++;
      const [cmd, ...args] = words.slice(k);
      // A `cd` in a pipeline or in the background runs in a subshell: it moves nothing.
      const ownShell = before !== '|' && sep !== '|' && sep !== '&';
      if (cmd && (cmd.text === 'cd' || cmd.text === 'pushd') && ownShell) {
        listCd = true;
        const target = cdTarget(args);
        if (!target) cds.push('~');
        else if (target.dynamic || target.text === '-' || /^~[^/]/.test(target.text)) unknown ??= `cd ${target.text}`;
        else cds.push(target.text);
      } else if (cmd && /(^|[/\\])gh(\.exe)?$/i.test(cmd.text) && args[0]?.text === 'pr' && ['create', 'new'].includes(args[1]?.text)) {
        if (listCd && listOr) unknown ??= 'a cd joined by ||';
        return { cds, ...baseOf(args.slice(2)), unknown };
      }
    }
    if (sep === '||') listOr = true;
    if (LIST_END.has(sep)) {
      if (listCd && listOr) unknown ??= 'a cd joined by ||';
      listCd = listOr = false;
    }
    // `( ... )`, `$( ... )` and backticks run in a subshell: whatever they
    // change (directory, unknowns) is gone when they end.
    const opens = sep === '(' || (sep === '`' && !inTick);
    const closes = sep === ')' || (sep === '`' && inTick);
    if (sep === '`') inTick = !inTick;
    if (opens) stack.push({ cds: [...cds], unknown });
    if (closes && stack.length > 0) ({ cds, unknown } = stack.pop());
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

// gh keeps the last --base/-B given, so the last one wins here too.
function baseOf(words) {
  let found = { base: null, baseUnknown: null };
  for (let j = 0; j < words.length; j++) {
    const t = words[j].text;
    let value = null;
    if (t === '--') break;
    if (t === '--base' || t === '-B') value = words[++j] ?? null;
    else if (t.startsWith('--base=')) value = { ...words[j], text: t.slice(7) };
    else if (/^-B./.test(t)) value = { ...words[j], text: t.slice(2).replace(/^=/, '') };
    else continue;
    if (!value || !value.text) found = { base: null, baseUnknown: '--base with no value' };
    else if (value.dynamic) found = { base: null, baseUnknown: `--base ${value.text}` };
    else found = { base: value.text, baseUnknown: null };
  }
  return found;
}
