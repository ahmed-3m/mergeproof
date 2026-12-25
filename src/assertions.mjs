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

// Blank out comments and the contents of strings, so a test title ("should
// add") or a commented-out assertion never counts. Template literals keep
// nothing either: an assertion lives in code, not in text.
function stripJs(text) {
  let out = '';
  let tail = ''; // the end of `out`: slicing `out` itself at every `/` is quadratic
  const emit = (piece) => {
    out += piece;
    tail = (tail.length > 60 ? tail.slice(-20) : tail) + piece;
  };
  let i = 0;
  const skipTo = (end) => {
    while (i < text.length && text[i] !== end && (end === '`' || text[i] !== '\n')) i += text[i] === '\\' ? 2 : 1;
    if (text[i] === end) i++;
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
      skipTo(c);
      emit('""');
    } else if (c === '/' && /(?:^|[(,=:[!&|?{};\n]|=>|\breturn)\s*$/.test(tail.slice(-20))) {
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
  return out;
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
      new RegExp(String.raw`\b(?:t\.)?assert(?:\.\w+)*\s*${ARGS}`, 'g'),
      // expect(true).toBe(true), or a bare expect(true); expect(true).toBe(f()) stays.
      new RegExp(String.raw`\bexpect\s*${ARGS}(?:(?:\s*\.\s*\w+)+\s*(?:${ARGS}|\(\s*\))|(?!\s*\.))`, 'g'),
      new RegExp(String.raw`\bt\.\w+\s*${ARGS}`, 'g'),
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
      new RegExp(String.raw`\b(?:assert|require)\.\w+\s*\(\s*t\s*,\s*${CONST}(?:\s*,\s*${CONST})*\s*\)`, 'g'),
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
