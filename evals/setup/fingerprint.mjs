#!/usr/bin/env node
/**
 * The setup eval's fingerprint: one SHA-256 over the git hash, at HEAD, of
 * each input the eval reads. A report records it, so a later check can tell
 * whether a report still holds for the inputs as they stand.
 *
 * Run it from anywhere in this repo: `node evals/setup/fingerprint.mjs`. It
 * reads HEAD, so an uncommitted edit does not change it. A file's hash is its
 * blob and a folder's is its tree, so any change under a folder, a new file
 * included, changes the folder's hash.
 *
 * It prints the fingerprint and exits 0, or names each input missing at HEAD
 * on stderr and exits 1. It also exits 1, saying why, where git cannot run
 * or the folder is in no git repo.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

/** The eval's inputs, in the order they are hashed. */
const INPUTS = ['README.md', 'examples', 'schema', 'checker/config-check.mjs', 'evals/setup'];

const top = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { encoding: 'utf8' });
if (top.error !== undefined) {
  process.stderr.write(`fingerprint: git did not run: ${top.error.message}\n`);
  process.exit(1);
}
if (top.status !== 0) {
  process.stderr.write('fingerprint: this folder is in no git repo with a commit at HEAD\n');
  process.exit(1);
}

const hashes = [];
const missing = [];
for (const input of INPUTS) {
  const git = spawnSync('git', ['rev-parse', '--verify', '--quiet', `HEAD:${input}`], { encoding: 'utf8' });
  const hash = git.stdout.trim();
  if (git.status === 0 && /^[0-9a-f]{40,64}$/.test(hash)) hashes.push(`${input} ${hash}\n`);
  else missing.push(input);
}

if (missing.length > 0) {
  for (const input of missing) process.stderr.write(`fingerprint: ${input} is not at HEAD\n`);
  process.exit(1);
}

process.stdout.write(`${createHash('sha256').update(hashes.join('')).digest('hex')}\n`);
