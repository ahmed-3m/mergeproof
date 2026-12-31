import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Diff-line coverage for Node repos, with zero dependencies (PROTOTYPE.md
// constraint 1). `proof.minDiffCoverage` and `proof.minRefactorCoverage`
// use it; the pieces:
//
//   addedLineNumbers   a unified diff (git.diff, -U0 or with context) → the
//                      1-based head line numbers each file gained
//   coveredLinesFromV8  NODE_V8_COVERAGE output (the runner collects it) →
//                      which lines of each repo file executed, per the
//                      innermost V8 range covering the line
//   computeDiffCoverage  the two above + the PR's changed source files →
//                      { total, covered, ratio } over the ADDED executable
//                      lines only
//
//   measureAddedLines   the same share for refactors (proof.minRefactorCoverage),
//                      stricter: data that does not fit the file on disk is
//                      not used, and a line that starts a never-called
//                      function does not count as run
//
// Everything here is in the gate's import closure, so it may only use
// relative and node: imports, and it never runs PR code: it reads files the
// caller points it at (the head worktree, while it exists) and pure data.

// `@@ -a,b +c,d @@`: only the new side matters — where the added lines sit.
// Either count may be omitted (then it is 1).
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse a unified diff (git.diff output, with or without context lines) and
 * map each repo-relative POSIX file path (`+++ b/<path>`) to the 1-based line
 * numbers it gained on head. Deleted files (`+++ /dev/null`) are ignored.
 * Hunk body lines are only read while the header's new-side count lasts, so
 * diff metadata (an added line that itself starts with `+++`) is never
 * misread as a header.
 * @param {string} patchText the `git diff` text
 * @returns {Record<string, number[]>} added line numbers per file, in order.
 */
export function addedLineNumbers(patchText) {
  const result = {};
  let current = null; // the file whose hunks we are inside
  let head = 0; // 1-based head line number of the next body line
  let remaining = 0; // new-side lines still expected in the current hunk
  for (const line of String(patchText ?? '').split('\n')) {
    if (remaining > 0) {
      // A hunk body line always starts with ' ', '+', '-' or '\'. An empty
      // string is the split's tail after a trailing newline, never a line.
      if (line.startsWith('+')) {
        if (current) result[current].push(head);
        head++;
        remaining--;
      } else if (line !== '' && (line.startsWith(' ') || line.startsWith('\t'))) {
        head++; // context: present on both sides
        remaining--;
      } else if (line.startsWith('-') || line.startsWith('\\')) {
        // removed, or "\ No newline at end of file": neither side moves.
      } else {
        remaining = 0; // the diff ended mid-hunk; back to headers
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      current = line === '+++ /dev/null' ? null : line.slice(4).replace(/^b\//, '');
      if (current) result[current] = [];
    } else if (line.startsWith('@@')) {
      const m = HUNK_HEADER.exec(line);
      if (m) {
        head = Number(m[1]);
        remaining = m[2] === undefined ? 1 : Number(m[2]);
      }
    }
  }
  return result;
}

// Lines that carry no executable code, so formatting can never cost coverage:
// blank lines, `//`-comment-only lines and lone closing punctuation (`}`,
// `);`, `});`). Added lines like these are simply not counted.
const CLOSE_ONLY = /^[}\])]+[;,]?$/;

/** @returns {Set<number>} the 1-based numbers of the lines that may execute. */
function executableLineNumbers(text) {
  const lines = new Set();
  String(text ?? '')
    .split('\n')
    .forEach((raw, i) => {
      const t = raw.trim();
      if (t === '' || t.startsWith('//') || CLOSE_ONLY.test(t)) return;
      lines.add(i + 1);
    });
  return lines;
}

// JavaScript also ends a line at a lone CR, U+2028 and U+2029; git and this
// module do not, so code after one would hide behind a `//` on "the same" line.
const HIDDEN_NEWLINE = /\r(?!\n)|[\u2028\u2029]/;

/**
 * Lines that look like comments, without parsing JavaScript to be sure: those
 * inside `/* ... *\/`, and `//` lines that may really sit in a block comment,
 * a template, JSX text (`// <Run />`) or a continued string and run code. measureAddedLines counts one
 * only when it did NOT run, so a comment can never raise the share and code
 * dressed as a comment can never disappear from it.
 */
function commentLikeLines(text) {
  // One pass over a line: what is left without comments and strings, and
  // whether it ends inside a block comment. A quote nothing closes is a plain
  // character (an apostrophe in a regex or in JSX text).
  const strip = (line, inBlock) => {
    let code = '';
    let i = 0;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) return { code, inBlock };
      i = end + 2;
    }
    const unclosed = new Set();
    while (i < line.length) {
      const c = line[i];
      if (c === '/' && line[i + 1] === '*') {
        const end = line.indexOf('*/', i + 2);
        if (end === -1) return { code, inBlock: true };
        i = end + 2;
        continue;
      }
      if ((c === "'" || c === '"' || c === '`') && !unclosed.has(c)) {
        let end = i + 1;
        while (end < line.length && line[end] !== c) end += line[end] === '\\' ? 2 : 1;
        if (end < line.length) i = end;
        else unclosed.add(c);
      }
      code += c;
      i++;
    }
    return { code, inBlock: false };
  };
  const lines = new Set();
  let inBlock = false;
  let previous = '';
  text.split('\n').forEach((raw, i) => {
    const t = raw.trim();
    const slashes = !inBlock && t.startsWith('//');
    if (slashes && (/\*\/|[`{<]/.test(t) || previous.endsWith('\\'))) lines.add(i + 1);
    previous = t;
    if (t === '' || slashes) return;
    const rest = strip(t, inBlock);
    inBlock = rest.inBlock;
    if (rest.code.trim() === '' || t.startsWith('//')) lines.add(i + 1); // `// */ run()` closes the block
  });
  return lines;
}

// 1-based line number → [start, end) span of the line's content, newline
// excluded. A trailing newline does not create a phantom line worth reading.
function lineSpans(text) {
  const spans = [];
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) {
      if (start < text.length) spans.push([start, text.length]);
      return spans;
    }
    spans.push([start, nl]);
    start = nl + 1;
  }
}

// Leading whitespace and module-level `export [default]` syntax sit outside a
// declared function's V8 range (which begins at `function` / `async function`),
// so stripping them ensures an uncalled exported function line lies inside its
// own count-0 range rather than the module's top-level range.
const DECL_PREFIX = /^\s*(?:export\s+(?:default\s+)?)?/;
const HAS_TOKEN = /[A-Za-z0-9_$]/;

/**
 * The lines one V8 script entry executed. V8 reports a tree of ranges
 * (outer to inner); the top-level module range [0, source.length] has
 * count 1 for a file that was merely imported, while inner functions and
 * branches carry their own counts, 0 when never run. Each line's code span is
 * partitioned by the range boundaries overlapping it: the line is covered iff
 * at least one code sub-span has an innermost enclosing range with count > 0
 * (so an inline untaken branch like `if (x < 0) return -1;` does not hide the
 * executed condition on the same line, while an uncalled function stays 0).
 */
function coveredInScript(script, text) {
  const spans = lineSpans(text);
  const ranges = [];
  for (const fn of script?.functions ?? []) {
    for (const r of fn?.ranges ?? []) {
      if (Number.isFinite(r?.startOffset) && Number.isFinite(r?.endOffset) && spans.length > 0) {
        ranges.push([r.startOffset, r.endOffset, r.count]);
      }
    }
  }
  const covered = new Set();
  if (ranges.length === 0) return covered;
  for (let line = 1; line <= spans.length; line++) {
    let [ls, le] = spans[line - 1];
    const prefix = DECL_PREFIX.exec(text.slice(ls, le));
    if (prefix) ls += prefix[0].length;
    while (le > ls && /\s/.test(text[le - 1])) le--;
    if (ls >= le) continue;
    const bounds = [ls, le];
    const overlapping = [];
    for (const r of ranges) {
      if (r[0] >= le || r[1] <= ls) continue;
      overlapping.push(r);
      if (r[0] > ls) bounds.push(r[0]);
      if (r[1] < le) bounds.push(r[1]);
    }
    if (overlapping.length === 0) continue;
    const pts = [...new Set(bounds)].sort((a, b) => a - b);
    const lineHasToken = HAS_TOKEN.test(text.slice(ls, le));
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const slice = text.slice(a, b);
      if (slice.trim() === '' || (lineHasToken && !HAS_TOKEN.test(slice))) continue;
      let inner = null;
      for (const r of overlapping) {
        if (r[0] > a || r[1] < b) continue;
        if (inner === null || r[0] > inner[0] || (r[0] === inner[0] && r[1] < inner[1])) inner = r;
      }
      if (inner !== null && inner[2] > 0) {
        covered.add(line);
        break;
      }
    }
  }
  return covered;
}

/** Source files whose execution V8 can report. */
export const MEASURABLE = /\.[cm]?[jt]sx?$/;

// Did V8 run this very text? vitest, tsx and other transforms run a rewritten
// copy under the original URL, whose offsets mean nothing in the file on disk.
// The module's own range spans the whole script, so its end gives the length
// away. Node's own type stripping keeps every offset and appends a sourceURL
// comment of known length.
function ranAsWritten(script, text) {
  let end = -1;
  for (const fn of script?.functions ?? []) for (const r of fn?.ranges ?? []) if (r?.startOffset === 0) end = Math.max(end, r.endOffset);
  return end === text.length || (/\.[cm]?ts$/.test(script.url) && end === text.length + `\n\n//# sourceURL=${script.url}`.length);
}

// The lines of a TypeScript file that Node erases before it runs it: interfaces,
// type aliases, `import type`. V8 reports them as run with the module, though
// nothing on them can run. Node's own stripper leaves blanks (or a lone `;`)
// in their place. Null when that cannot be told: a Node without the stripper,
// or a file it does not take.
function erasedLines(text) {
  if (typeof nodeModule.stripTypeScriptTypes !== 'function') return null;
  const { emitWarning } = process;
  process.emitWarning = () => {}; // "stripTypeScriptTypes is an experimental feature"
  try {
    const stripped = nodeModule.stripTypeScriptTypes(text);
    if (stripped.length !== text.length || stripped.split('\n').length !== text.split('\n').length) return null;
    const left = executableLineNumbers(stripped);
    return new Set([...executableLineNumbers(text)].filter((line) => !left.has(line)));
  } catch {
    return null;
  } finally {
    process.emitWarning = emitWarning;
  }
}

// Lines on which a function that never ran begins. `export const f = () => x`
// does execute on import, but nothing the function does was tested.
function uncalledFunctionLines(script, text) {
  const spans = lineSpans(text);
  const starts = (script?.functions ?? []).map((fn) => fn?.ranges?.[0]).filter((r) => r?.count === 0).map((r) => r.startOffset);
  return new Set(starts.map((at) => spans.findIndex(([ls, le]) => at >= ls && at <= le) + 1));
}

// A repo-relative POSIX path for a V8 script URL, or null: `node:` internals,
// node_modules, and anything outside repoRoot never count. Both sides are
// realpathed before comparing: Node's ESM loader resolves a module's real
// path, and the worktree (a temp dir) can sit behind a symlink, e.g. macOS
// /tmp → /private/tmp — without this every file would look outside the tree.
function repoPathOf(url, base, realBase) {
  if (typeof url !== 'string' || url === '' || url.startsWith('node:')) return null;
  let abs;
  try {
    abs = fileURLToPath(url);
  } catch {
    return null; // not a file URL this side of the gate cares about
  }
  let realAbs = abs;
  try {
    realAbs = realpathSync(abs);
  } catch {
    // unreadable or already gone: compare with the URL's path as-is
  }
  for (const root of realAbs === abs ? [base, realBase] : [realBase, base]) {
    const relPath = relative(root, realAbs);
    if (relPath && !relPath.startsWith('..') && !isAbsolute(relPath)) {
      const posixPath = relPath.split(sep).join('/');
      return posixPath.split('/').includes('node_modules') ? null : posixPath;
    }
  }
  return null;
}

function readSource(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ? readFileSync(path, 'utf8') : null;
}

/** realpath of the tree root for URL comparison; the path itself when absent. */
function realRoot(repoRoot) {
  try {
    return realpathSync(repoRoot);
  } catch {
    return repoRoot;
  }
}

/**
 * Parse the NODE_V8_COVERAGE blobs a full-suite run produced and map each
 * repo-relative POSIX source path to the lines that executed. `node:` and
 * node_modules entries are ignored; the same file in several blobs (one per
 * test process — `node --test` spawns children) is merged, a line covered by
 * any process counts.
 * @param {Array<object>} v8JsonObjects parsed V8 coverage JSON blobs
 * @param {string} repoRoot the tree the tests ran in (files are read from it)
 * @param {{ inexact?: Set<string> }} [strict] measureAddedLines' stricter
 *   reading; the paths whose data was not usable are added to `inexact`
 * @returns {Record<string, { covered: Set<number>, executable: Set<number> }>}
 */
export function coveredLinesFromV8(v8JsonObjects, repoRoot, { inexact = null } = {}) {
  const files = new Map();
  const realBase = realRoot(repoRoot);
  for (const blob of v8JsonObjects ?? []) {
    for (const script of blob?.result ?? []) {
      const path = repoPathOf(script?.url, repoRoot, realBase);
      if (!path) continue;
      const text = readSource(join(repoRoot, path));
      if (text === null) continue;
      if (inexact && !ranAsWritten(script, text)) {
        inexact.add(path);
        continue;
      }
      const uncalled = inexact ? uncalledFunctionLines(script, text) : null;
      let entry = files.get(path);
      if (!entry) {
        const erased = inexact && /\.[cm]?ts$/.test(path) ? erasedLines(text) : new Set();
        if (erased === null) {
          inexact.add(path);
          continue;
        }
        entry = readLines(text, inexact !== null);
        for (const line of erased) entry.executable.delete(line);
        files.set(path, entry);
      }
      // Only executable lines can be "covered": blank, comment and lone-brace
      // lines ride along on whatever outer range contains them.
      for (const line of coveredInScript(script, text)) {
        if (entry.executable.has(line) && !uncalled?.has(line)) entry.covered.add(line);
      }
    }
  }
  return Object.fromEntries(files);
}

/**
 * The share of the PR's added executable source lines the head suite
 * executed. Only the changed `source`-bucket files count (the caller filters
 * them), and only added lines that may execute: blank, comment and lone
 * closing-punctuation lines never penalize coverage. A changed source file
 * the suite never even loaded has no V8 entry, so every added executable
 * line of it is uncovered — a brand-new dead `src/unused.mjs` is caught too.
 * @param {{ addedLinesByFile: Record<string, number[]>, sourceFiles: string[],
 *           v8Coverage: Array<object>, repoRoot: string }} input
 * @returns {{ total: number, covered: number, ratio: number }} ratio is 1
 *   when nothing executable was added.
 */
export function computeDiffCoverage({ addedLinesByFile, sourceFiles, v8Coverage, repoRoot }) {
  return countAdded(coveredLinesFromV8(v8Coverage, repoRoot), { addedLinesByFile, sourceFiles, repoRoot });
}

/** A file's executable lines, none covered yet; `strict` adds the comment-like ones. */
function readLines(text, strict) {
  const commentLike = strict ? commentLikeLines(text) : new Set();
  return { covered: new Set(), executable: new Set([...executableLineNumbers(text), ...commentLike]), commentLike };
}

function countAdded(loaded, { addedLinesByFile, sourceFiles, repoRoot, strict = false }) {
  let total = 0;
  let covered = 0;
  for (const file of sourceFiles ?? []) {
    const added = addedLinesByFile?.[file];
    if (!added || added.length === 0) continue;
    // A link, or anything else that is no regular file, has no lines of its own
    // to run: what was added counts as not run.
    const path = join(repoRoot, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
      total += added.length;
      continue;
    }
    // A file no run loaded: read it here (the worktree still exists) so its
    // added executable lines still count — all of them uncovered.
    const entry = loaded[file] ?? readLines(readSource(path) ?? '', strict);
    for (const line of added) {
      const ran = entry.covered.has(line);
      if (!entry.executable.has(line) || (ran && entry.commentLike.has(line))) continue;
      total++;
      if (ran) covered++;
    }
  }
  return { total, covered, ratio: total === 0 ? 1 : covered / total };
}

/**
 * computeDiffCoverage for refactors (proof.minRefactorCoverage), plus whether
 * the answer can be trusted. Not measured: no usable data at all (a runner
 * that is not Node, or one that transforms every file), or a changed file that
 * only ran transformed. A changed file nothing loaded is measured, at 0%.
 * Also not measured, whatever ran: a changed file whose added lines cannot be
 * told (the diff shows another number than `addedCounts`, git's own count; a
 * line terminator only JavaScript knows; a symlink).
 * @returns {{ total: number, covered: number, ratio: number, measured: boolean }}
 */
export function measureAddedLines({ addedLinesByFile, addedCounts = {}, sourceFiles, v8Coverage, repoRoot }) {
  const inexact = new Set();
  const loaded = coveredLinesFromV8(v8Coverage, repoRoot, { inexact });
  const counted = countAdded(loaded, { addedLinesByFile, sourceFiles, repoRoot, strict: true });
  const unclear = (sourceFiles ?? []).some((f) => {
    const added = addedLinesByFile?.[f]?.length ?? 0;
    if (added !== (addedCounts[f] ?? added)) return true;
    const path = join(repoRoot, f);
    const stat = lstatSync(path, { throwIfNoEntry: false }); // the link itself, also when it dangles
    if (!stat) return added > 0; // else deleted
    return !stat.isFile() || (added > 0 && HIDDEN_NEWLINE.test(readSource(path)));
  });
  const blind = Object.keys(loaded).length === 0 || (sourceFiles ?? []).some((f) => inexact.has(f) && !loaded[f] && addedLinesByFile?.[f]?.length > 0);
  return { ...counted, measured: !unclear && (counted.total === 0 || !blind) };
}

/** A minimum share as the whole percentage shown to people; a ratio below it always floors to less. */
export const minPercent = (min) => Math.ceil(min * 100 - 1e-9);

/**
 * Why a proven refactor still needs a human, or null. `seen` is what
 * measureAddedLines returned; nothing at all counts as not measured.
 */
export function refactorHold(seen, min) {
  if (!(min > 0)) return null;
  if (!seen?.measured) return { code: 'REFACTOR_UNMEASURED' };
  return seen.total > 0 && seen.ratio < min ? { code: 'REFACTOR_UNCOVERED', pct: Math.floor(seen.ratio * 100), minPct: minPercent(min) } : null;
}
