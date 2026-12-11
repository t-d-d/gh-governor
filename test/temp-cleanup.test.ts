/**
 * A test that makes a temporary folder removes it when it ends, pass or
 * fail. These run the tests that once left one behind on every run under
 * an empty TMPDIR, and expect it to stay empty.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO_ROOT } from './helpers/repo-model.ts';

const leftBehind = (file: string, name: string): string[] => {
  const scratch = mkdtempSync(join(tmpdir(), 'temp-cleanup-'));
  try {
    const { NODE_TEST_CONTEXT: _runner, ...env } = process.env;
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${name}`, file], { cwd: REPO_ROOT, env: { ...env, TMPDIR: scratch }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /# pass [1-9]/, 'the test ran');
    return readdirSync(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

describe('a test that makes a temporary folder', () => {
  test('constraints builds its index elsewhere and removes the folder it ran in', () => {
    assert.deepEqual(leftBehind('test/vendored-skills.test.ts', 'constraints builds its index from the repo root'), []);
  });

  test('clearing a turn removes the folder the turn ran in', () => {
    assert.deepEqual(leftBehind('test/dispatch-lane.test.ts', 'clears what a turn leaves behind'), []);
  });
});
