#!/usr/bin/env node
// Entry for the plugin's PreToolUse hook (hooks.json runs this file). The
// logic lives in preflight.mjs so tests can import it without running it.
// Any failure fails open: exit 1 is a non-blocking hook error the user sees.
import { readFileSync } from 'node:fs';
import { main } from './preflight.mjs';

try {
  const { code, stdout, stderr } = main(readFileSync(0, 'utf8'));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = code;
} catch (err) {
  process.stderr.write(`mergeproof preflight skipped: ${String(err?.message ?? err).split('\n')[0]}\n`);
  process.exitCode = 1;
}
