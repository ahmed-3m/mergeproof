// The helper scripts that are not part of the shipped package.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { listTestFiles } from '../scripts/run-tests.mjs';
import { releaseProblems } from '../scripts/check-release.mjs';
import { VERSION } from '../src/version.mjs';

test('listTestFiles returns only the top-level *.test.mjs files, sorted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mp-scripts-'));
  try {
    mkdirSync(join(dir, 'fixtures'));
    mkdirSync(join(dir, 'nested.test.mjs')); // a directory with a test-like name is not a suite
    for (const name of ['b.test.mjs', 'a.test.mjs', 'fixtures/c.test.mjs', 'helper.mjs', 'notes.test.md']) writeFileSync(join(dir, name), '');
    assert.deepEqual(listTestFiles(dir), [join(dir, 'a.test.mjs'), join(dir, 'b.test.mjs')]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('listTestFiles finds every suite in this repo and none under fixtures', () => {
  const files = listTestFiles('tests').map((f) => f.split(sep).join('/'));
  assert.ok(files.includes('tests/structure.test.mjs'));
  assert.ok(files.includes('tests/scripts.test.mjs'));
  assert.ok(files.every((f) => /^tests\/[^/]+\.test\.mjs$/.test(f)), files.join(', '));
});

test('releaseProblems refuses a tag that does not name the version in the tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mp-release-'));
  const tree = ({ pkg = '1.2.3', src = '1.2.3', log = '## [Unreleased]\n\n## [1.2.3] - 2026-01-01\n\n- x\n\n## [1.2.2]\n' } = {}) => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: pkg }));
    writeFileSync(join(dir, 'src', 'version.mjs'), `export const VERSION = '${src}';\n`);
    writeFileSync(join(dir, 'CHANGELOG.md'), log);
    return dir;
  };
  try {
    assert.deepEqual(releaseProblems(tree(), 'v1.2.3'), []);
    assert.deepEqual(releaseProblems(tree({ pkg: '1.2.2' }), 'v1.2.3'), ['package.json says 1.2.2, the tag says 1.2.3'], 'the v1.1.0 mistake');
    assert.equal(releaseProblems(tree({ src: '1.2.2' }), 'v1.2.3').length, 1);
    assert.match(releaseProblems(tree({ log: '## [Unreleased]\n' }), 'v1.2.3')[0], /has no/);
    assert.match(releaseProblems(tree({ log: '## [1.2.3]\n\n## [1.2.2]\n- x\n' }), 'v1.2.3')[0], /is empty/);
    for (const bad of [undefined, '', 'v1', '1.2.3', 'v1.2.3-rc.1']) assert.match(releaseProblems(tree(), bad)[0], /not a release tag/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('this tree could be released under its own version, and the workflow checks that first', () => {
  assert.deepEqual(releaseProblems('.', `v${VERSION}`), []);
  const yml = readFileSync('.github/workflows/release.yml', 'utf8');
  const at = yml.indexOf('node scripts/check-release.mjs "$TAG"');
  assert.ok(at > 0 && at < yml.indexOf('npm publish') && at < yml.indexOf('tag -fa v1'), 'the check runs before anything is published or moved');
});
