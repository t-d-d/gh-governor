/**
 * A test that builds a temporary git repo must not write to the repo the
 * tests run in. A git hook sets GIT_DIR and its kin, and git obeys them over
 * the folder it runs in, so test/helpers/git-env.ts takes them out of
 * process.env, and every test file that runs git imports it first.
 */

import './helpers/git-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { GIT_LOCAL_ENV } from './helpers/git-env.ts';
import { REPO_ROOT } from './helpers/repo-model.ts';

const TEST_DIR = join(REPO_ROOT, 'test');

const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : filesUnder(path);
  return entry.name.endsWith('.ts') ? [path] : [];
});

describe('a test that runs git, with GIT_DIR set', () => {
  test('the helper clears every variable git names as local to a repo', () => {
    const named = execFileSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.deepEqual(named.filter((name) => !GIT_LOCAL_ENV.includes(name)), [], 'a newer git names more: add them to the helper');
    for (const name of GIT_LOCAL_ENV) assert.equal(process.env[name], undefined, name);
  });

  test('test/public-repo-scan.test.ts leaves the surrounding repo\'s HEAD and working tree as they were', () => {
    const outer = mkdtempSync(join(tmpdir(), 'git-env-'));
    try {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: outer, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'main');
      writeFileSync(join(outer, 'outer.txt'), 'outer');
      git('add', '.');
      git('commit', '-qm', 'outer');
      const before = { head: git('rev-parse', 'HEAD'), status: git('status', '--porcelain') };
      const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
      const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', '--test', 'test/public-repo-scan.test.ts'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...env, GIT_DIR: join(outer, '.git') },
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.deepEqual({ head: git('rev-parse', 'HEAD'), status: git('status', '--porcelain') }, before);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test('every test file that runs git imports the helper before anything else', () => {
    const runsGit = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\(\s*['"]git\b/;
    const code = (path: string) => readFileSync(path, 'utf8').replace(/`[^`]*`/g, '``');
    const firstImport = (path: string) => readFileSync(path, 'utf8').match(/^import .*$/m)?.[0];
    const missing = filesUnder(TEST_DIR)
      .filter((path) => runsGit.test(code(path)))
      .filter((path) => !/^import '(?:\.\.?\/)+(?:helpers\/)?git-env\.ts';$/.test(firstImport(path) ?? ''))
      .map((path) => relative(REPO_ROOT, path));
    assert.deepEqual(missing, []);
  });
});
