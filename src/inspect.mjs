import { posix } from 'node:path';
import { bucketPaths, classifyKind } from './classify.mjs';
import { MEASURABLE } from './coverage.mjs';
import { detectTampering, instructionImports, missingTest, SAFE_PATH } from './tamper.mjs';
import { matchesAny } from './glob.mjs';
import { namedConfigs, testSetupFiles, traceLinks } from './testsetup.mjs';
import * as git from './adapters/git.mjs';

export const defaultDeps = { git };

// Claude Code follows imports up to five hops deep.
const IMPORT_HOPS = 5;
// Lines that may hold an import; instructionImports does the real parsing.
const IMPORT_LINE = '(^|[[:space:]])@[^[:space:]]';

// `.` is in: a link may point at the repo's root.
const inRepo = (p) => Boolean(p) && p !== '..' && !p.startsWith('../') && !p.startsWith('/');

/**
 * The base tree's symlinks: `(p) => { link, to }` for the first component of
 * `p` that is one (the whole path included), with `to` = `p` with the link
 * swapped for its target, or null when that is outside the repo. Null when no
 * component is a link.
 */
function linkFollower(root, baseSha, deps, tree) {
  const links = new Map(tree.filter((f) => f.symlink).map((f) => [f.path.toLowerCase(), f.path]));
  const targets = new Map();
  const target = (link) => {
    if (!targets.has(link)) {
      const t = deps.git.showFile(root, baseSha, link)?.trim() ?? '';
      const p = t && !t.startsWith('/') ? posix.normalize(posix.join(posix.dirname(link), t)).replace(/\/$/, '') : null;
      targets.set(link, inRepo(p) ? p : null);
    }
    return targets.get(link);
  };
  return (p) => {
    const parts = links.size === 0 ? [] : p.split('/');
    for (let n = 1; n <= parts.length; n++) {
      const link = links.get(parts.slice(0, n).join('/').toLowerCase());
      if (link === undefined) continue;
      const t = target(link);
      return { link, to: t === null ? null : posix.join(t, ...parts.slice(n)) };
    }
    return null;
  };
}

/**
 * { [lowercasePath]: importer } for every file the base branch's agent
 * instructions pull in, followed hop by hop through `@path` imports. Symlinks
 * are resolved in every component (CLAUDE.md -> docs/rules.md, or an import
 * of shared/rules.md where shared -> docs/ai), so the file git actually holds
 * is protected along with the path that names it; a directory covers every
 * file under it. Read from the base, never the head, so a PR cannot change
 * what counts; a PR that adds an import edits an instruction file, which is
 * already tamper. Each hop greps the exact files it reached, whatever their
 * extension.
 */
function importedInstructions(root, baseSha, config, deps, tree, followLink) {
  const globs = config.paths.agentInstructions.map((g) => g.toLowerCase());
  const isInstruction = (p) => matchesAny(p.toLowerCase(), globs);
  const real = new Map(tree.map((f) => [f.path.toLowerCase(), f]));
  const imports = {};
  // `p` with its first link replaced, `p` itself without one, null when the
  // link leaves the repo. The link is recorded too, so retargeting or deleting
  // it is tamper like editing the file it points at.
  const unlink = (p, via) => {
    const next = followLink(p);
    if (!next) return p;
    if (!isInstruction(next.link)) imports[next.link.toLowerCase()] = via;
    return next.to;
  };
  const seen = new Set();
  // Record `p` (instruction files are protected by their glob already), then
  // the path its symlinks resolve to, the files under it if it is a
  // directory, and queue it for the next grep if it is a regular file. `seen`
  // ends symlink loops.
  const visit = (p, from, next) => {
    const key = p.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (!isInstruction(p)) imports[key] = from;
    const via = isInstruction(p) ? p : from;
    const resolved = unlink(p, via);
    if (resolved !== p) {
      if (resolved) visit(resolved, via, next);
      return;
    }
    const entry = real.get(key);
    if (entry) next.push(entry.path);
    else for (const f of tree) if (f.path.toLowerCase().startsWith(`${key}/`)) visit(f.path, via, next);
  };
  let frontier = [];
  for (const f of tree) if (isInstruction(f.path)) visit(f.path, f.path, frontier);
  for (let hop = 0; hop < IMPORT_HOPS && frontier.length > 0; hop++) {
    const next = [];
    for (const { path, line } of deps.git.grep(root, baseSha, IMPORT_LINE, frontier)) {
      for (const p of instructionImports(line, path)) visit(p, path, next);
    }
    frontier = next;
  }
  return imports;
}

/**
 * { [lowercasePath]: loader } for every file the base branch's test command,
 * package.json scripts and runner configs load. Read from the base like the
 * instruction imports: a PR that points a config somewhere else edits that
 * config, which is already tamper.
 */
function testSetup(root, baseSha, config, deps, tree, followLink) {
  const globs = config.paths.testConfig.map((g) => g.toLowerCase());
  const paths = tree.map((f) => f.path);
  const files = new Map(tree.filter((f) => !f.symlink).map((f) => [f.path.toLowerCase(), f.path]));
  const texts = {};
  // A config behind a link is read as both: a runner may resolve what it loads
  // against either place.
  const read = (wanted) => {
    const names = new Map();
    for (const p of wanted) {
      const real = files.get(traceLinks(p, followLink).real?.toLowerCase());
      if (real !== undefined) names.set(real, new Set([...(names.get(real) ?? [real]), p]));
    }
    const fresh = [...names.keys()].filter((p) => !Object.hasOwn(texts, p));
    for (const { path, line } of deps.git.grep(root, baseSha, '.', fresh)) texts[path] = `${texts[path] ?? ''}${line}\n`;
    for (const [real, all] of names) for (const p of all) if (Object.hasOwn(texts, real)) texts[p] = texts[real];
  };
  read(paths.filter((p) => !/(^|\/)node_modules\//.test(p) && (posix.basename(p) === 'package.json' || matchesAny(p.toLowerCase(), globs))));
  const input = { paths, texts, testCommand: config.testCommand, testFileCommand: config.testFileCommand, followLink };
  read(namedConfigs(input));
  return testSetupFiles(input);
}

/**
 * Paths → kind + tamper notes, using git only. This is the part of the gate
 * that both `check` and `apply` run, factored out so the two cannot drift:
 * `apply` re-derives it in the write job, where no PR code ever runs, instead
 * of trusting the verdict file's kind.
 * @param {{ root: string, baseSha: string, headSha: string, config: object,
 *           claims: { title?: string, labels?: string[], subjects: string[] }, issueLabels?: string[] }} input
 * @returns {{ kind: string|null, files: object[], testFiles: string[], addedLines: object, tamperNotes: object[], holdNotes: object[], missingTest: boolean }}
 */
export function inspect({ root, baseSha, headSha, config, claims, issueLabels = [] }, deps = defaultDeps) {
  const files = deps.git.changedFiles(root, baseSha, headSha);
  // Classification sees the old path of a rename too: renaming a manifest
  // away (package-lock.json → backups/…) is still touching a manifest, so it
  // stays `deps` — which never auto-merges — instead of escaping to refactor.
  const touchedPaths = files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
  const kind = classifyKind(touchedPaths, config, { issueLabels });
  const testFiles = files
    .filter((f) => f.status !== 'D' && matchesAny(f.path, config.paths.tests) && SAFE_PATH.test(f.path))
    .map((f) => f.path);
  // A fixture without lines (an image, a video) has nothing to read.
  const withLines = testFiles.filter((p) => files.find((f) => f.path === p).added !== 0);
  let addedLines = {};
  let unread = null;
  try {
    addedLines = deps.git.addedLines(root, baseSha, headSha, withLines);
  } catch (err) {
    if (!git.isTooLarge(err)) throw err;
    unread = { ok: false, rule: 'diffTooLarge', text: 'the diff of the test files is too large to read' };
  }
  const tree = deps.git.listFiles(root, baseSha);
  const followLink = linkFollower(root, baseSha, deps, tree);
  const instructionImports = importedInstructions(root, baseSha, config, deps, tree, followLink);
  const tamperNotes = detectTampering({ kind, files, addedLines, claims, config, instructionImports, testSetup: testSetup(root, baseSha, config, deps, tree, followLink) });
  if (unread && !tamperNotes.some((n) => n.rule === unread.rule)) tamperNotes.push(unread);
  const humanOnly = config.paths?.humanOnly ?? [];
  const holdPath = touchedPaths.find((p) => matchesAny(p, humanOnly));
  const holdNotes = holdPath ? [{ ok: false, text: `touches a human-only path: ${holdPath}` }] : [];
  // A refactor is proven by the tests that already exist, so they have to run
  // the lines it adds (proof.minRefactorCoverage). Only JavaScript and
  // TypeScript can be measured; any other source file needs a human.
  if (kind === 'refactor' && config.proof.minRefactorCoverage > 0) {
    const blind = bucketPaths(touchedPaths, config).source.find((p) => !MEASURABLE.test(p));
    if (blind) holdNotes.push({ ok: false, text: `cannot measure whether tests run ${blind}` });
  }
  return { kind, files, testFiles, addedLines, tamperNotes, holdNotes, missingTest: missingTest(kind, claims) };
}
