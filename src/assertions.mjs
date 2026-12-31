// Does a new test file check anything? "Fails on base, passes on head" is also
// true of a test that only imports the new module: the import fails on base.
// This is a static scan over the text, no parser and no model. It is generous
// on purpose, because a wrong RETRY costs an honest agent a round: anything
// that could be an assertion counts, and a language it does not know is never
// flagged. It stops empty tests and constants (`assert.ok(true)`), not a
// determined author, who can always assert something true but irrelevant.

const JS = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const PY = /\.py$/i;
const GO = /\.go$/i;

// Where a "/" starts a regex and not a division: after these characters or
// words. After "++", "--" or ")" it is read as a division, after "<" as JSX.
const REGEX_AFTER = /(?:^|[(,=:[!&|?{};\n*%~^]|=>|(?<!\+)\+|(?<!-)-|(?<![\w$.])(?:return|else|do|typeof|case|in|of|void|delete|throw|new|await|yield|instanceof|default|extends))\s?$/;
// Packages whose exports are assertions: import { ok } from 'node:assert'.
const ASSERT_MODULE = /^[^./].*assert|^assert|^chai$/i;

// Blank out comments and the contents of strings, so a test title ("should
// add") or a commented-out assertion never counts. Template literals keep
// nothing either: an assertion lives in code, not in text. One with a ${...}
// becomes a name, because its value is not a constant.
function stripJs(text) {
  let out = '';
  // The end of `out`, each run of whitespace cut to one character: slicing
  // `out` itself at every `/` is quadratic.
  let tail = '';
  const assertImports = []; // where in `out` the name of an assertion package stood
  const emit = (piece) => {
    out += piece;
    if (tail.length > 60) tail = tail.slice(-20);
    if (/\S/.test(piece) || !/\s$/.test(tail)) tail += piece;
    else if (piece === '\n') tail = tail.slice(0, -1) + piece;
  };
  let i = 0;
  // Moves past the closing quote; true when a template held a ${...}.
  const skipTo = (end) => {
    let filled = false;
    while (i < text.length && text[i] !== end && (end === '`' || text[i] !== '\n')) {
      if (end === '`' && text[i] === '$' && text[i + 1] === '{') filled = true;
      i += text[i] === '\\' ? 2 : 1;
    }
    if (text[i] === end) i++;
    return filled;
  };
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      emit(' ');
    } else if (c === '"' || c === "'" || c === '`') {
      i++;
      const start = i;
      const filled = skipTo(c);
      if (i - start < 100 && ASSERT_MODULE.test(text.slice(start, i - 1))) assertImports.push(out.length);
      emit(filled ? ' _ ' : '""');
    } else if (c === '/' && REGEX_AFTER.test(tail.slice(-20))) {
      // A regex literal: its quotes are not string quotes.
      i++;
      let inClass = false;
      while (i < text.length && text[i] !== '\n' && (inClass || text[i] !== '/')) {
        if (text[i] === '[') inClass = true;
        else if (text[i] === ']') inClass = false;
        i += text[i] === '\\' ? 2 : 1;
      }
      i++;
      emit('""');
    } else {
      emit(c);
      i++;
    }
  }
  return nameAsserts(out, assertImports);
}

// Calls through a name imported from an assertion package, `ok(x)` or
// `a.ok(x)`, become `assert(x)`, so the rules below see them for what they are.
// `fail` and `expect` keep the name they were exported under: `fail('wrong')` is
// no check of a constant, and `expect(x)` has rules of its own.
function nameAsserts(code, assertImports) {
  const names = new Map(); // local name → what to read it as
  for (const at of assertImports) {
    const before = code.slice(Math.max(0, at - 1000), at).trimEnd();
    let declared = '';
    if (/\bfrom$/.test(before)) { // `import { ok }` and the package's name
      const last = /^.*\bimport\b(.*)\w{4}$/s.exec(before); // what the last import names
      if (last) declared = last[1];
    } else if (before.endsWith('(')) { // const { ok } = require("...")
      const start = Math.max(...['const ', 'let ', 'var '].map((k) => before.lastIndexOf(k)));
      const [left, right = ''] = start < 0 ? [''] : before.slice(start).split('=');
      if (/^\s*(?:require|await\s+import)\s*\($/.test(right)) declared = left.replace(/^\w+/, '');
    }
    // `{ ok, match as m }` or `{ match: m }`: the last word is the local name.
    const braces = declared.indexOf('{');
    for (const { 0: part, index } of declared.matchAll(/[^,{}]+/g)) {
      const words = part.split(/[^\w$]+/).filter(Boolean);
      const own = braces >= 0 && index > braces && /^(?:fail|expect)$/.test(words[0]);
      if (words.length > 0) names.set(words.at(-1), own ? words[0] : 'assert');
    }
  }
  return names.size === 0 ? code : code.replace(/(?<![\w$.])[\w$]+(?=\s*[.(])/g, (w) => names.get(w) ?? w);
}

// An unclosed string or comment runs to its end, so no text is scanned twice.
const stripPy = (text) => text
  .replace(/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|#[^\n]*/g, (m) => (m[0] === '#' ? '' : '""'));

const stripGo = (text) => text
  .replace(/`[^`]*`?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (m) => (m.startsWith('/') ? ' ' : '""'));

// A constant expression: literals, and literals compared or combined. A word
// operator needs its word boundaries: without them `1is1is1` splits in 2^n ways.
const ATOM = String.raw`(?:""|!*(?:true|false|True|False)|null|undefined|None|nil|-?\d[\w.]*|\[\s*\]|\{\s*\})`;
const CONST = String.raw`${ATOM}(?:\s*(?:[=!]==?|[<>]=?|[-+*]|&&|\|\||\b(?:and|or|is)\b)\s*${ATOM})*`;
const ARGS = String.raw`\(\s*${CONST}(?:\s*,\s*${CONST})*\s*,?\s*\)`;

const LANGUAGES = [
  {
    file: JS,
    strip: stripJs,
    drop: [
      /\bimport\b[^;\n]{0,1000}?\bfrom\s*""|\bimport\s*\{[^{}]*\}\s*from\s*""|\bimport\s*""/g,
      /\b(?:const|let|var)\s+(?:\{[^{}]*\}|[\w$]+)\s*=\s*(?:await\s+import|require)\s*\(\s*""\s*\)(?:\.\w+)*/g,
      // Not assert.fail('wrong') or t.fail('wrong'): a constant message is all they take.
      new RegExp(String.raw`\b(?:t\.)?assert(?:\.(?!fail\b)\w+)*\s*${ARGS}`, 'g'),
      // expect(true).toBe(true), or a bare expect(true); expect(true).toBe(f()) stays.
      new RegExp(String.raw`\bexpect\s*${ARGS}(?:(?:\s*\.\s*\w+)+\s*(?:${ARGS}|\(\s*\))|(?!\s*\.))`, 'g'),
      new RegExp(String.raw`\bt\.(?!fail\b)\w+\s*${ARGS}`, 'g'),
    ],
    asserts: /assert|expect|should|verify|check|ensure|must|snapshot|throw|reject|fail|equal|compar|matches|\bcy\s*\.|\bt\s*\.\s*(?:ok|not|is|true|false|truthy|falsy|same|like|match|deep\w*|regex|error)\b|\bprocess\s*\.\s*exit/i,
  },
  {
    file: PY,
    strip: stripPy,
    drop: [
      /^\s*(?:from\s+\S+\s+)?import\s+(?:\([^()]*\)|[^\n]*)/gm,
      /\bdef\s+\w+/g,
      new RegExp(String.raw`\bassert\s+\(?\s*${CONST}\s*\)?\s*(?:,[^\n]*)?(?=\n|;|$)`, 'g'),
      new RegExp(String.raw`\bself\.assert\w+\s*${ARGS}`, 'g'),
    ],
    asserts: /assert|expect|should|verify|check|ensure|snapshot|raise|warns|compar|fail|equal|\bsys\s*\.\s*exit/i,
  },
  {
    file: GO,
    strip: stripGo,
    drop: [
      /^\s*import\s+(?:\([^()]*\)|[^\n]*)/gm,
      /\bfunc\s+\w+/g,
      new RegExp(String.raw`\b(?:assert|require)\.(?!Fail)\w+\s*\(\s*t\s*,\s*${CONST}(?:\s*,\s*${CONST})*\s*\)`, 'g'),
    ],
    asserts: /\b\w+\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|assert|require|expect|should|verify|check|ensure|must|snapshot|panic|equal|diff/i,
    keep: /^[ \t]*\/\/[ \t]*(?:Unordered output|Output):/im, // an Example test: its comment is the assertion
  },
];

/**
 * True when a new test file has no assertion at all, or only assertions on
 * constants. False for a language this scan does not know.
 * @param {string} path the test file
 * @param {string[]} lines its content
 *
 * The text is the PR author's, so every pattern here must stay linear on hostile
 * input: whitespace is collapsed first, and no pattern rescans an open bracket.
 */
export function assertsNothing(path, lines) {
  const lang = LANGUAGES.find((l) => l.file.test(path));
  if (!lang) return false;
  const text = lines.join('\n').replaceAll('\r', '');
  if (lang.keep?.test(text)) return false;
  let code = lang.strip(text).replace(/\s+/g, (m) => (m.includes('\n') ? '\n' : ' '));
  for (const re of lang.drop) code = code.replace(re, ' ');
  return !lang.asserts.test(code);
}
