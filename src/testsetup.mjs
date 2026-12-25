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
// Programs that run a named script in other packages of the repo.
const MONOREPO = new Set(['turbo', 'nx', 'lerna']);
const ALL_PACKAGES = /^(?:-w|-ws|-r|-F|--workspaces?|--filter|--recursive|workspaces?)(?:=|$)/;
// Options that move a command to another directory.
const DIR_OPTION = /^(?:-C|--prefix|--cwd|--dir|--directory)(?:=(.*))?$/;
// Shell syntax after which a `cd` may no longer hold: a subshell, a pipe, a background job, going back.
const LEAVES_DIR = /[()]|\bpopd\b|\bcd\s+-|(?:^|[^&])&(?!&)|(?:^|[^|])\|(?!\|)/;
// Programs that run a directory's index file; for a test runner a bare directory only says where the tests are.
const INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'py', 'php']);

const words = (command) => (command.match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));
const segments = (command) => command.split(/&&|\|\||[;|&\n()]/).map((s) => words(s)).filter((s) => s.length > 0);
const programName = (word) => posix.basename(word.replaceAll('\\', '/')).replace(/\.(?:cmd|exe|bat)$/i, '');

const joinDir = (dir, raw) => {
  const at = posix.normalize(posix.join(dir, raw.replaceAll('\\', '/'))).replace(/\/$/, '');
  return raw.startsWith('/') || raw.startsWith('~') || at.startsWith('..') ? null : at;
};

/**
 * Every path `raw` (relative to `dir`) can name: `./setup` is setup.js, setup.ts
 * or setup/index.js, whichever the loader tries first. When the base has one of
 * them, or the reference is spelled as a path, all are returned, so a PR cannot
 * add setup.js next to a protected setup.ts and have it loaded instead.
 */
function resolveIn(tree, dir, raw) {
  const p = raw.replaceAll('\\', '/').replace(/^<rootDir>\/?/, './').replace(/^file:/, '');
  if (!p || p.startsWith('/') || p.startsWith('~') || p.includes('://')) return [];
  const at = posix.normalize(posix.join(dir, p));
  if (at === '.' || at.startsWith('..') || at.endsWith('/')) return [];
  if (tree.has(at.toLowerCase())) return [tree.get(at.toLowerCase())]; // an exact name always wins
  const all = EXTENSIONS.map((ext) => `${at}${ext}`);
  return /^\.{1,2}\//.test(p) || all.some((c) => tree.has(c.toLowerCase())) ? all.map((c) => tree.get(c.toLowerCase()) ?? c) : [];
}

/**
 * Files a command executes or loads, following `npm run x` (and `run-s x`)
 * into `scripts` ({ [dir]: that package.json's scripts }), and `cd x` or
 * `--prefix x` into another directory. A shell can leave a directory again
 * (`(cd x && y) && z`, popd) and an option can mean something else (`vitest
 * --dir src`); then a reference is looked up in every directory it may mean,
 * which can only protect more. `seen` stops scripts that call each other.
 */
function commandFiles(command, { tree, dir: startDir, scripts, seen = new Set() }) {
  const found = [];
  const followIn = (at, name) => {
    const own = scripts[at] ?? {};
    for (const n of [`pre${name}`, name, `post${name}`]) {
      const key = `${at}\0${n}`;
      if (seen.has(key) || !Object.hasOwn(own, n) || typeof own[n] !== 'string') continue;
      seen.add(key);
      found.push(...commandFiles(own[n], { tree, dir: at, scripts, seen }));
    }
  };
  const isDir = (d) => d === '.' || [...tree.keys()].some((p) => p.startsWith(`${d.toLowerCase()}/`));
  const visited = new Set([startDir]);
  let leaves = LEAVES_DIR.test(command);
  const enter = (from, raw) => {
    for (const d of [...visited]) {
      const to = joinDir(d, raw);
      if (to !== null && isDir(to)) visited.add(to);
    }
    return joinDir(from, raw) ?? from;
  };
  let cwd = startDir;
  for (const all of segments(command)) {
    if (all[0] === 'cd' || all[0] === 'pushd') {
      const to = all.slice(1).find((w) => !w.startsWith('-')); // not `cd -`, `cd -- x`
      const at = to === undefined ? cwd : enter(cwd, to);
      if (at !== cwd && isDir(at)) cwd = at;
      else leaves = true; // `cd "$OLDPWD"`: it could be anywhere by now
      continue;
    }
    let dir = cwd;
    all.forEach((w, n) => {
      const m = DIR_OPTION.exec(w);
      if (m) dir = enter(cwd, m[1] ?? all[n + 1] ?? '.');
    });
    // Where the command most likely runs, then everywhere else it might.
    const dirs = [...new Set([dir, cwd, ...(leaves ? visited : [])])];
    const refs = (raw) => dirs.flatMap((d, n) => {
      const files = resolveIn(tree, d, raw);
      return n === 0 || files.some((f) => tree.has(f.toLowerCase())) ? files : [];
    });
    const everywhere = all.some((w) => MONOREPO.has(programName(w)) || ALL_PACKAGES.test(w));
    const follow = (name) => (everywhere ? Object.keys(scripts) : dirs).forEach((at) => followIn(at, name));
    let i = 0;
    while (i < all.length - 1 && (WRAPPERS.has(programName(all[i])) || /^\w+=/.test(all[i]) || (i > 0 && all[i].startsWith('-')))) i++;
    const program = programName(all[i]);
    const args = all.slice(i + 1);
    // What the wrappers carry can load code too: NODE_OPTIONS='--import ./x.mjs'.
    for (const w of all.slice(0, i)) for (const part of w.split(/[\s=]+/)) if (/[./]/.test(part)) found.push(...refs(part));
    if (PACKAGE_MANAGERS.has(program) || MONOREPO.has(program)) {
      for (const a of args) follow(a === 't' || a === 'tst' ? 'test' : a);
      const at = args.findIndex((a) => !PACKAGE_MANAGERS.has(a) && RUNS_FILES.has(a)); // `yarn vitest --config x`
      if (at >= 0) for (const d of dirs) found.push(...commandFiles(args.slice(at).join(' '), { tree, dir: d, scripts: {} }));
    } else if (/^(?:run-s|run-p|npm-run-all)$/.test(program)) {
      for (const a of args) {
        if (a.endsWith('*')) for (const n of dirs.flatMap((d) => Object.keys(scripts[d] ?? {}))) if (n.startsWith(a.replace(/\*+$/, ''))) follow(n);
        follow(a);
      }
    }
    if (program === 'make') {
      // make reads the first of these that exists, so adding one replaces the others.
      const names = ['GNUmakefile', 'makefile', 'Makefile'];
      dirs.forEach((d, n) => {
        const files = names.map((name) => posix.join(d, name));
        if (n === 0 || files.some((f) => tree.has(f.toLowerCase()))) found.push(...files);
      });
    }
    found.push(...refs(all[i])); // ./scripts/test.sh
    if (RUNS_FILES.has(program)) {
      args.forEach((a, n) => {
        const at = joinDir(dir, a);
        const testDir = !INTERPRETERS.has(program) && !a.startsWith('-') && !args[n - 1]?.startsWith('-') && at !== null && !tree.has(at.toLowerCase()) && isDir(at);
        if (!testDir) found.push(...refs(a.startsWith('-') ? a.slice(a.indexOf('=') + 1) : a)); // not `vitest run src`
      });
    }
  }
  return found;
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
  return refs.flatMap((r) => resolveIn(tree, dir, r));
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
  const packages = Object.fromEntries(Object.entries(texts).filter(([p]) => posix.basename(p) === 'package.json').map(([p, text]) => [posix.dirname(p), parsePackage(text)]));
  const scripts = Object.fromEntries(Object.entries(packages).map(([dir, { scripts: s }]) => [dir, s !== null && typeof s === 'object' ? s : {}]));
  for (const command of [testCommand, testFileCommand]) add(commandFiles(command, { tree, dir: '.', scripts }), 'the test command');
  for (const [path, text] of Object.entries(texts)) {
    const dir = posix.dirname(path);
    if (posix.basename(path) !== 'package.json') {
      add(configFiles(text, { tree, dir }), path);
      continue;
    }
    // Every package's own test script counts, however the test command reaches it.
    const pkg = packages[dir];
    if (path !== 'package.json') add(commandFiles('npm test', { tree, dir, scripts }), path);
    for (const key of ['jest', 'vitest', 'mocha', 'ava', 'tap', 'c8', 'nyc']) {
      if (pkg[key] !== undefined) add(configFiles(JSON.stringify(pkg[key], null, 1), { tree, dir }), path);
    }
  }
  return out;
}
