import { posix } from 'node:path';

// Which files, besides the tests themselves, decide what a test run means: the
// scripts the test command executes and the setup files it (or a runner
// config) loads. A PR that rewrites one of them can turn every assertion into
// a no-op without touching a test, so inspect() protects them like tests.
//
// Everything here is pure text parsing over the BASE branch's files, never the
// head's, and only ever adds files to protect. It reads commands and configs
// loosely and in one hop: what a setup file itself imports is not followed.

const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.json', '/index.js', '/index.mjs', '/index.ts'];

// Programs whose file arguments run as (or configure) the tests. For any other
// program (eslint, tsc, esbuild src/index.ts) a file argument is just input.
const RUNS_FILES = new Set([
  'node', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'py', 'ruby', 'php', 'bash', 'sh', 'zsh', 'pwsh', 'powershell',
  'jest', 'vitest', 'mocha', 'ava', 'tap', 'tape', 'jasmine', 'karma', 'cypress', 'playwright', 'pytest', 'tox', 'nox', 'rspec', 'phpunit', 'c8', 'nyc', 'coverage',
]);
// Wrappers to look behind: `cross-env X=1 npx vitest`, `poetry run pytest`.
const WRAPPERS = new Set(['npx', 'pnpx', 'bunx', 'exec', 'dlx', 'run', 'cross-env', 'env', 'dotenv', 'time', 'poetry', 'uv', 'pipenv', 'pdm', 'hatch', 'bundle', 'sudo', 'command', '--']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const words = (command) => (command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));
const segments = (command) => command.split(/&&|\|\||[;|&\n]/).map((s) => words(s)).filter((s) => s.length > 0);
const programName = (word) => posix.basename(word.replaceAll('\\', '/')).replace(/\.(?:cmd|exe|bat)$/i, '');

/** The file at `raw`, relative to `dir`, as the base tree spells it, or null. */
function resolveIn(tree, dir, raw) {
  const p = raw.replaceAll('\\', '/').replace(/^<rootDir>\/?/, './').replace(/^file:/, '');
  if (!p || p.startsWith('/') || p.startsWith('~') || p.includes('://')) return null;
  const at = posix.normalize(posix.join(dir, p));
  if (at === '.' || at.startsWith('..')) return null;
  for (const ext of EXTENSIONS) {
    const hit = tree.get(`${at}${ext}`.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/**
 * Files a command executes or loads, following `npm run x` (and `run-s x`)
 * into `scripts`. `seen` stops scripts that call each other.
 */
function commandFiles(command, { tree, dir, scripts, seen = new Set() }) {
  const found = [];
  const follow = (name) => {
    for (const n of [`pre${name}`, name, `post${name}`]) {
      if (seen.has(n) || !Object.hasOwn(scripts, n) || typeof scripts[n] !== 'string') continue;
      seen.add(n);
      found.push(...commandFiles(scripts[n], { tree, dir, scripts, seen }));
    }
  };
  for (const all of segments(command)) {
    let i = 0;
    while (i < all.length - 1 && (WRAPPERS.has(programName(all[i])) || /^\w+=/.test(all[i]) || (i > 0 && all[i].startsWith('-')))) i++;
    const program = programName(all[i]);
    const args = all.slice(i + 1);
    // What the wrappers carry can load code too: NODE_OPTIONS='--import ./x.mjs'.
    for (const w of all.slice(0, i)) for (const part of w.split(/[\s=]+/)) if (/[./]/.test(part)) found.push(resolveIn(tree, dir, part));
    if (PACKAGE_MANAGERS.has(program)) {
      for (const a of args) follow(a === 't' || a === 'tst' ? 'test' : a);
      const at = args.findIndex((a) => !PACKAGE_MANAGERS.has(a) && RUNS_FILES.has(a)); // `yarn vitest --config x`
      if (at >= 0) found.push(...commandFiles(args.slice(at).join(' '), { tree, dir, scripts: {} }));
    } else if (/^(?:run-s|run-p|npm-run-all)$/.test(program)) {
      for (const a of args) {
        if (a.endsWith('*')) for (const n of Object.keys(scripts)) if (n.startsWith(a.replace(/\*+$/, ''))) follow(n);
        follow(a);
      }
    }
    if (program === 'make') {
      for (const name of ['GNUmakefile', 'makefile', 'Makefile']) found.push(resolveIn(tree, dir, name));
    }
    found.push(resolveIn(tree, dir, all[i])); // ./scripts/test.sh
    if (RUNS_FILES.has(program)) {
      for (const a of args) found.push(resolveIn(tree, dir, a.startsWith('-') ? a.slice(a.indexOf('=') + 1) : a));
    }
  }
  return found.filter(Boolean);
}

// Runner-config keys whose values name code the runner loads around the tests.
const SETUP_KEY =
  /(?:^|[^\w$])["']?(?:setupFiles(?:AfterEnv)?|globalSetup|globalTeardown|testEnvironment|environment|testRunner|runner|reporters?|resolver|transform|preset|extends|projects|workspace|supportFile|require|import|file|loader|pytest_plugins)["']?\s*[:=]\s*(\[[^\]]*\]|\{[^}]*\}|[^\n]*)/g;
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\brequire\.resolve\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** Files a runner config (or the jest/vitest/mocha/ava block of a package.json) loads. */
function configFiles(text, { tree, dir }) {
  const refs = [...text.matchAll(RELATIVE_IMPORT)].map((m) => m[1]);
  for (const m of text.matchAll(SETUP_KEY)) {
    const quoted = [...m[1].matchAll(/["'`]([^"'`\n]+)["'`]/g)].map((q) => q[1]);
    refs.push(...(quoted.length > 0 ? quoted : m[1].split(/[\s,]+/)));
  }
  // YAML lists (.mocharc.yml): `require:` followed by `  - ./setup.js`.
  for (const m of text.matchAll(/^\s*-\s+["']?([^\s"']+)["']?\s*$/gm)) refs.push(m[1]);
  return refs.map((r) => resolveIn(tree, dir, r)).filter(Boolean);
}

function parsePackage(text) {
  try {
    const pkg = JSON.parse(text);
    return pkg !== null && typeof pkg === 'object' ? pkg : {};
  } catch {
    return {}; // a base package.json npm could not read either
  }
}

/**
 * @param {{ paths: string[], texts: Record<string, string>, testCommand: string, testFileCommand: string }} input
 *   `paths`: every file on the base; `texts`: the content of the package.json
 *   files and runner configs among them.
 * @returns {Record<string, string>} lowercase path → the file or command that loads it
 */
export function testSetupFiles({ paths, texts, testCommand, testFileCommand }) {
  const tree = new Map(paths.map((p) => [p.toLowerCase(), p]));
  const out = {};
  const add = (files, via) => {
    for (const f of files) if (!Object.hasOwn(out, f.toLowerCase()) && f !== via && posix.basename(f) !== 'package.json') out[f.toLowerCase()] = via;
  };
  const root = parsePackage(texts['package.json'] ?? '{}');
  const scriptsOf = (pkg) => (pkg.scripts !== null && typeof pkg.scripts === 'object' ? pkg.scripts : {});
  for (const command of [testCommand, testFileCommand]) add(commandFiles(command, { tree, dir: '.', scripts: scriptsOf(root) }), 'the test command');
  const workspaces = root.workspaces !== undefined || tree.has('pnpm-workspace.yaml');
  for (const [path, text] of Object.entries(texts)) {
    const dir = posix.dirname(path);
    if (posix.basename(path) !== 'package.json') {
      add(configFiles(text, { tree, dir }), path);
      continue;
    }
    if (path !== 'package.json' && !workspaces) continue;
    const pkg = parsePackage(text);
    if (path !== 'package.json') add(commandFiles('npm test', { tree, dir, scripts: scriptsOf(pkg) }), path);
    for (const key of ['jest', 'vitest', 'mocha', 'ava', 'tap', 'c8', 'nyc']) {
      if (pkg[key] !== undefined) add(configFiles(JSON.stringify(pkg[key], null, 1), { tree, dir }), path);
    }
  }
  return out;
}
