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
  'node', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'py', 'ruby', 'php', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell',
  'jest', 'vitest', 'mocha', 'ava', 'tap', 'tape', 'jasmine', 'karma', 'cypress', 'playwright', 'pytest', 'tox', 'nox', 'rspec', 'phpunit', 'c8', 'nyc', 'coverage',
]);
// Wrappers to look behind: `cross-env X=1 npx vitest`, `poetry run pytest`.
const WRAPPERS = new Set(['npx', 'pnpx', 'bunx', 'exec', 'dlx', 'run', 'cross-env', 'env', 'dotenv', 'time', 'poetry', 'uv', 'pipenv', 'pdm', 'hatch', 'bundle', 'sudo', 'command', '--']);
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
// Programs that run a named script in other packages of the repo.
const MONOREPO = new Set(['turbo', 'nx', 'lerna']);
const ALL_PACKAGES = /^(?:-w|-ws|-r|-F|--workspaces?|--filter|--recursive|workspaces?)(?:=|$)/;
// Options that move a command to another directory.
const DIR_OPTION = /^(?:-C|--prefix|--cwd|--dir|--directory)(?:=(.*))?$|^-C(.+)$/;
// Shell syntax after which a `cd` may no longer hold: a subshell, a pipe, a background job, going back.
const LEAVES_DIR = /[()]|\bpopd\b|\bcd\s+-|(?:^|[^&])&(?!&)|(?:^|[^|])\|(?!\|)/;
// Programs that run a directory's index file; for a test runner a bare directory only says where the tests are.
const INTERPRETERS = new Set(['node', 'tsx', 'ts-node', 'bun', 'deno', 'python', 'python3', 'py', 'php']);
// Shells, which take a whole command as one argument: `sh -c 'node run.mjs'`.
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);
const SHELL_COMMAND = /^(?:-\w*c|-command|\/c)$/i;
// Options of a test runner that name its config, whatever the file is called.
const CONFIG_OPTION = /^(?:-c|--config|--config-file|--configuration|--rcfile|--nycrc-path|--workspace|--opts)(?:=(.*))?$|^-c(.+)$/;
// How often one script is followed with different arguments: a script that
// calls itself with one more argument would never end.
const MAX_FORWARDS = 20;

const OPERATOR = /^(?:&&|\|\||[;|&\n()])$/;
// Quoted and bare text that touch are one word, as in a shell: --config="a b.ts".
const TOKEN = /(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s"';|&()])+|&&|\|\||[;|&\n()]/g;
const unquote = (w) => w.replace(/"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'/g, (_, double, single) => single ?? double.replaceAll('\\"', '"'));
const quote = (w) => (/^[^\s"';|&()]+$/.test(w) ? w : w.includes("'") ? `"${w.replaceAll('"', '\\"')}"` : `'${w}'`);
/** The words of each simple command; an operator inside quotes does not split. */
function segments(command) {
  const out = [[]];
  for (const t of command.match(TOKEN) ?? []) {
    if (OPERATOR.test(t)) out.push([]);
    else out[out.length - 1].push(unquote(t));
  }
  return out.filter((s) => s.length > 0);
}
const programName = (word) => posix.basename(word.replaceAll('\\', '/')).replace(/\.(?:cmd|exe|bat)$/i, '');

const joinDir = (dir, raw) => {
  const at = posix.normalize(posix.join(dir, raw.replaceAll('\\', '/'))).replace(/\/$/, '');
  return raw.startsWith('/') || raw.startsWith('~') || at.startsWith('..') ? null : at;
};

/**
 * Follow the symlinks in `path`, in every component. `followLink(p)` gives the
 * first link in `p` as `{ link, to }` (`to`: `p` with the link replaced by its
 * target, null when that is outside the repo), or null when there is none.
 * @returns {{ steps: string[], real: string|null }} every link and path on the
 *   way, and the path without links; null for a loop or a link out of the repo
 */
export function traceLinks(path, followLink) {
  const steps = [];
  let at = path;
  for (let hop = 0; hop < 40; hop++) {
    const next = followLink(at);
    if (!next) return { steps, real: at };
    steps.push(next.link);
    if (next.to === null) return { steps, real: null };
    at = next.to;
    steps.push(at);
  }
  return { steps, real: null };
}

/** The base's files by path, case ignored and links followed. */
function fileTree(paths, followLink) {
  const files = new Map(paths.map((p) => [p.toLowerCase(), p]));
  const real = (p) => traceLinks(p, followLink).real;
  return {
    real,
    steps: (p) => traceLinks(p, followLink).steps,
    /** The path as the base spells it, or undefined when there is no such file. */
    find: (p) => files.get(p.toLowerCase()) ?? (files.has(real(p)?.toLowerCase()) ? p : undefined),
    isDir: (d) => {
      const at = d === '.' ? d : real(d)?.toLowerCase();
      return at === '.' || (at !== undefined && [...files.keys()].some((p) => p.startsWith(`${at}/`)));
    },
  };
}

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
  if (tree.find(at)) return [tree.find(at)]; // an exact name always wins
  const all = EXTENSIONS.map((ext) => `${at}${ext}`);
  return /^\.{1,2}\//.test(p) || all.some((c) => tree.find(c)) ? all.map((c) => tree.find(c) ?? c) : [];
}

/**
 * Files a command executes or loads, following `npm run x` (and `run-s x`)
 * into `scripts` ({ [dir]: that package.json's scripts }), and `cd x` or
 * `--prefix x` into another directory. A shell can leave a directory again
 * (`(cd x && y) && z`, popd) and an option can mean something else (`vitest
 * --dir src`); then a reference is looked up in every directory it may mean,
 * which can only protect more. `seen` stops scripts that call each other. The
 * runner configs an option names are added to `configs`, once for every
 * directory the runner may start in: `{ path, dir }`.
 */
function commandFiles(command, { tree, dir: startDir, scripts, seen = new Map(), configs = [] }) {
  const found = [];
  const nested = (text, dir) => found.push(...commandFiles(text, { tree, dir, scripts, seen, configs }));
  // `extra`: arguments after the script's name, which land behind its command.
  const followIn = (at, name, extra) => {
    const own = scripts[at] ?? scripts[tree.real(at)] ?? {};
    for (const n of [`pre${name}`, name, `post${name}`]) {
      if (!Object.hasOwn(own, n) || typeof own[n] !== 'string') continue;
      const text = [own[n], ...(n === name ? extra.map(quote) : [])].join(' ');
      const key = `${at}\0${n}`;
      const done = seen.get(key) ?? new Set();
      if (done.has(text) || done.size >= MAX_FORWARDS) continue;
      seen.set(key, done.add(text));
      nested(text, at);
    }
  };
  const { isDir } = tree;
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
      if (m) dir = enter(cwd, m[1] ?? m[2] ?? all[n + 1] ?? '.');
    });
    // Where the command most likely runs, then everywhere else it might.
    const dirs = [...new Set([dir, cwd, ...(leaves ? visited : [])])];
    const refs = (raw) => dirs.flatMap((d, n) => {
      const files = resolveIn(tree, d, raw);
      return n === 0 || files.some((f) => tree.find(f)) ? files : [];
    });
    const everywhere = all.some((w) => MONOREPO.has(programName(w)) || ALL_PACKAGES.test(w));
    const follow = (name, extra = []) => (everywhere ? Object.keys(scripts) : dirs).forEach((at) => followIn(at, name, extra));
    let i = 0;
    while (i < all.length - 1 && (WRAPPERS.has(programName(all[i])) || /^\w+=/.test(all[i]) || (i > 0 && all[i].startsWith('-')))) i++;
    const program = programName(all[i]);
    const args = all.slice(i + 1);
    // What the wrappers carry can load code too: NODE_OPTIONS='--import ./x.mjs'.
    for (const w of all.slice(0, i)) for (const part of w.split(/[\s=]+/)) if (/[./]/.test(part)) found.push(...refs(part));
    if (PACKAGE_MANAGERS.has(program) || MONOREPO.has(program)) {
      args.forEach((a, n) => {
        // npm hands on what follows `--`, the others everything after the name.
        const rest = args.slice(n + 1);
        const cut = rest.indexOf('--');
        const ownOptions = program === 'npm' || MONOREPO.has(program);
        follow(a === 't' || a === 'tst' ? 'test' : a, cut < 0 ? (ownOptions ? [] : rest) : [...(ownOptions ? [] : rest.slice(0, cut)), ...rest.slice(cut + 1)]);
      });
      const at = args.findIndex((a) => !PACKAGE_MANAGERS.has(a) && RUNS_FILES.has(a)); // `yarn vitest --config x`
      if (at >= 0) for (const d of dirs) found.push(...commandFiles(args.slice(at).map(quote).join(' '), { tree, dir: d, scripts: {}, configs }));
    } else if (/^(?:run-s|run-p|npm-run-all)$/.test(program)) {
      for (const arg of args) {
        const [a = '', ...rest] = segments(arg)[0] ?? []; // run-s "test -- --config x"
        const extra = rest.filter((w, n) => n > 0 || w !== '--');
        if (a.endsWith('*')) for (const n of dirs.flatMap((d) => Object.keys(scripts[d] ?? {}))) if (n.startsWith(a.replace(/\*+$/, ''))) follow(n, extra);
        follow(a, extra);
      }
    }
    // A quoted argument can be a command of its own: always for a shell, and
    // whenever it holds shell operators.
    all.forEach((w, n) => {
      const toShell = n > i && SHELLS.has(program) && (SHELL_COMMAND.test(all[n - 1]) || /\s/.test(w));
      if (!toShell && !/[;|&\n()]/.test(w)) return;
      // cmd and PowerShell take every word after the option.
      const text = toShell && /^(?:cmd|pwsh|powershell)$/.test(program) && n < all.length - 1 ? all.slice(n).map(quote).join(' ') : program === 'cmd' ? w.replace(/^\/c(?=\S)/i, '') : w; // cmd /c"..."
      if (text.length < command.length) for (const d of dirs) nested(text, d);
    });
    if (program === 'make') {
      // make reads the first of these that exists, so adding one replaces the others.
      const names = ['GNUmakefile', 'makefile', 'Makefile'];
      dirs.forEach((d, n) => {
        const files = names.map((name) => posix.join(d, name));
        if (n === 0 || files.some((f) => tree.find(f))) found.push(...files);
      });
    }
    found.push(...refs(all[i])); // ./scripts/test.sh
    if (RUNS_FILES.has(program)) {
      args.forEach((a, n) => {
        const at = joinDir(dir, a);
        const testDir = !INTERPRETERS.has(program) && !a.startsWith('-') && !args[n - 1]?.startsWith('-') && at !== null && !tree.find(at) && isDir(at);
        const value = !a.startsWith('-') ? a : a.includes('=') ? a.slice(a.indexOf('=') + 1) : a.replace(/^-\w/, ''); // -r./x.mjs
        if (!testDir) found.push(...refs(value)); // not `vitest run src`
        if (INTERPRETERS.has(program) || SHELLS.has(program) || (program === 'mocha' && a === '-c')) return; // mocha -c is --color
        const option = CONFIG_OPTION.exec(a);
        const config = option ? option[1] ?? option[2] ?? args[n + 1] : program === 'karma' && !a.startsWith('-') ? a : null;
        for (const path of config ? refs(config) : []) if (tree.find(path)) configs.push(...dirs.map((d) => ({ path, dir: d })));
      });
    }
  }
  return found;
}

// Runner-config keys whose values name code the runner loads around the tests.
// A value that is no list or object ends with its line, with the object around
// it, or at the next `, key:`; strings and brackets in it are taken whole.
const SETUP_KEY =
  /(?:^|[^\w$])["']?(?:setupFiles(?:AfterEnv)?|globalSetup|globalTeardown|testEnvironment|environment|testRunner|runner|reporters?|resolver|transform|preset|extends|projects|workspace|supportFile|require|import|file|loader|pytest_plugins)["']?\s*[:=]\s*(\[[^\]]*\]|\{[^}]*\}|(?:"[^"\n]*"|'[^'\n]*'|`[^`]*`|\((?:[^()\n]|\([^()\n]*\))*\)|\{[^{}\n]*\}|(?!,\s*["']?[\w$-]+["']?\s*:)[^\n}])*)/g;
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

/** What the base's test commands reach: { tree, packages, scripts, found, configs }. */
function followCommands({ paths, texts, testCommand, testFileCommand, followLink = () => null }) {
  const tree = fileTree(paths, followLink);
  const packages = Object.fromEntries(Object.entries(texts).filter(([p]) => posix.basename(p) === 'package.json').map(([p, text]) => [posix.dirname(p), parsePackage(text)]));
  const scripts = Object.fromEntries(Object.entries(packages).map(([dir, { scripts: s }]) => [dir, s !== null && typeof s === 'object' ? s : {}]));
  const configs = []; // { path, dir }, one per directory the runner may start in
  const found = [];
  for (const command of [testCommand, testFileCommand]) found.push([commandFiles(command, { tree, dir: '.', scripts, configs }), 'the test command']);
  // Every package's own test script counts, however the test command reaches it.
  for (const dir of Object.keys(packages)) if (dir !== '.') found.push([commandFiles('npm test', { tree, dir, scripts, configs }), posix.join(dir, 'package.json')]);
  return { tree, packages, found, configs };
}

/**
 * The runner configs the test commands name themselves (`vitest --config
 * ./cfg/unit.ts`). Their text belongs in `texts` too, whatever they are called.
 * @returns {string[]}
 */
export function namedConfigs(input) {
  return [...new Set(followCommands(input).configs.map((c) => c.path))];
}

/**
 * @param {{ paths: string[], texts: Record<string, string>, testCommand: string, testFileCommand: string, followLink?: Function }} input
 *   `paths`: every file on the base; `texts`: the content of the package.json
 *   files and runner configs among them; `followLink`: see traceLinks.
 * @returns {Record<string, string>} lowercase path → the file or command that loads it
 */
export function testSetupFiles(input) {
  const { tree, packages, found, configs } = followCommands(input);
  const out = {};
  // A link is protected with every path behind it: the file git holds is the
  // one a PR would edit.
  const add = (files, via) => {
    for (const f of files.flatMap((p) => [p, ...tree.steps(p)])) {
      if (!Object.hasOwn(out, f.toLowerCase()) && f !== via && posix.basename(f) !== 'package.json') out[f.toLowerCase()] = via;
    }
  };
  for (const [files, via] of found) add(files, via);
  for (const [path, text] of Object.entries(input.texts)) {
    const dir = posix.dirname(path);
    add([path], path);
    if (posix.basename(path) !== 'package.json') {
      add(configFiles(text, { tree, dir }), path);
      // Some runners resolve against the config, others against where they start.
      for (const c of configs) if (c.path === path && c.dir !== dir) add(configFiles(text, { tree, dir: c.dir }).filter((f) => tree.find(f)), path);
      continue;
    }
    for (const key of ['jest', 'vitest', 'mocha', 'ava', 'tap', 'c8', 'nyc']) {
      if (packages[dir][key] !== undefined) add(configFiles(JSON.stringify(packages[dir][key], null, 1), { tree, dir }), path);
    }
  }
  return out;
}
