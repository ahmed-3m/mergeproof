// `node scripts/check-release.mjs <tag>`
//
// Runs first in the release workflow. A tag on the wrong commit publishes the
// wrong version under the right name: v1.1.0 was tagged on a commit whose
// package.json still said 1.0.0, so npm "already had" the version, the job
// went green and `v1` moved, but 1.1.0 never reached npm. A maintainer script,
// not part of the published package.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Every reason the tree at `root` is not the release `tag` names; empty when it is. */
export function releaseProblems(root, tag) {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag ?? '')?.[1];
  if (!version) return [`"${tag ?? ''}" is not a release tag (want vX.Y.Z)`];
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const problems = [];
  const pkg = JSON.parse(read('package.json')).version;
  if (pkg !== version) problems.push(`package.json says ${pkg}, the tag says ${version}`);
  const src = /VERSION\s*=\s*'([^']+)'/.exec(read('src/version.mjs'))?.[1];
  if (src !== version) problems.push(`src/version.mjs says ${src}, the tag says ${version}`);
  const lines = read('CHANGELOG.md').split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(`## [${version}]`));
  const end = lines.findIndex((l, i) => i > at && l.startsWith('## ['));
  if (at < 0) problems.push(`CHANGELOG.md has no "## [${version}]" section`);
  else if (lines.slice(at + 1, end < 0 ? undefined : end).join('').trim() === '') problems.push(`the CHANGELOG.md section for ${version} is empty`);
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2];
  const problems = releaseProblems(process.cwd(), tag);
  for (const p of problems) console.error(`check-release: ${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(`check-release: ${tag} matches the tree`);
}
