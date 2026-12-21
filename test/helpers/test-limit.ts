/**
 * Names a test that hangs. `npm test` loads this into every test file's
 * process with --import.
 *
 * On Node 22 the runner's --test-timeout limits a whole file and names only
 * the file. This times each test, and when one runs past the limit it prints
 * the test's name, with its suites and its file, and ends the process, so the
 * runner fails the file.
 *
 * A test's subtests, run with t.test(), count towards its limit, and a hung
 * subtest is reported under the test's name.
 *
 * A test that blocks the process, such as in spawnSync, holds up the timer
 * too. A hang there is left to the file's own limit.
 */

import { beforeEach } from 'node:test';
import type { TestContext } from 'node:test';
import { writeSync } from 'node:fs';
import { clearTimeout, setTimeout } from 'node:timers';

// Below the file's limit in package.json, so this runs out first. The
// variable is for the test of this module, which cannot wait 30 seconds.
export const TEST_LIMIT_MS = Number(process.env.TEST_LIMIT_MS || 30_000);

beforeEach((context) => {
  const { filePath, fullName, signal } = context as TestContext;
  const timer = setTimeout(() => {
    // Written at once, since the process ends on the next line. It names the
    // file because the runner reports no failure for the file itself when a
    // test in it has already failed.
    writeSync(2, `test timed out after ${TEST_LIMIT_MS} ms: ${fullName}, in ${filePath}\n`);
    process.exit(1);
  }, TEST_LIMIT_MS);
  // So the timer never keeps a process running that would have ended.
  timer.unref();
  // Node aborts a test's signal however the test ends. It runs no afterEach
  // for a test that skips itself, so a timer cleared there would go off later
  // and name a test that had finished.
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
});
