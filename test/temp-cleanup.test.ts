/**
 * Two tests once left a temporary folder behind on every run. These run
 * each of them alone under an empty TMPDIR, and expect it to stay empty.
 * They cover those two tests only, not the whole suite.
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
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', '--test-reporter=tap', `--test-name-pattern=${name}`, file], { cwd: REPO_ROOT, env: { ...env, TMPDIR: scratch }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.error, undefined, `the nested run did not finish: ${run.error?.message}`);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /# pass [1-9]/, 'the test ran');
    return readdirSync(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

describe('a test that once left a temporary folder behind', () => {
  test('the vendored-skills index test removes the folder it ran the command in', () => {
    assert.deepEqual(leftBehind('test/vendored-skills.test.ts', 'constraints builds its index from the repo root'), []);
  });

  test('the dispatch-lane turn test removes the folder it built the turn in', () => {
    assert.deepEqual(leftBehind('test/dispatch-lane.test.ts', 'clears what a turn leaves behind'), []);
  });
});
