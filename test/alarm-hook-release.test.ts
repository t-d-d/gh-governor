/**
 * The alarm hook's releases. A served repo pins the action to a commit with
 * its tag beside it, and its Dependabot moves the pin when a newer tag
 * appears. So each change to the action carries a new version, in the
 * action's VERSION file, and a workflow on a push to main tags that commit
 * `v<version>` when the version has no tag yet. It never moves a tag.
 *
 * The version check compares this clone's tree with origin/main, and with
 * the commit tagged v<version> where the clone holds that tag, so the
 * gate's checkout fetches the whole history and the tags
 * (.github/workflows/gate.yml).
 * The workflow's tag step runs here with bash and git, against a bare repo
 * in a temporary folder standing in for GitHub.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { REPO_ROOT } from './helpers/repo-model.ts';
import { loadWorkflow } from './helpers/workflow.ts';

const ACTION_DIR = '.github/actions/alarm-hook';
const VERSION_FILE = `${ACTION_DIR}/VERSION`;
const WORKFLOW = resolve(REPO_ROOT, '.github/workflows/release-alarm-hook.yml');
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

function git(cwd: string, ...args: string[]) {
  const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (run.error !== undefined) throw run.error;
  return run;
}

function parse(version: string): [number, number, number] | undefined {
  const m = SEMVER.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function newer(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return (a[i] as number) > (b[i] as number);
  return false;
}

/**
 * What is wrong with the action's version in the tree at `cwd`, against the
 * action as it is on `main`. A file under the action's folder that differs
 * from main needs a version newer than main's, and the version is never
 * lower than main's, since Dependabot would never move a pin to a lower
 * tag. Where the clone holds the tag v<version>, the action, VERSION aside,
 * also matches the commit that tag names. None means the version is
 * well formed and every change is released. A clone without `main` is a
 * problem, never a pass.
 */
export function releaseProblems(cwd: string, main = 'origin/main'): string[] {
  let text: string;
  try {
    text = readFileSync(join(cwd, VERSION_FILE), 'utf8');
  } catch {
    return [`${VERSION_FILE} is missing`];
  }
  const version = text.trim();
  const ours = parse(version);
  if (ours === undefined || text !== `${version}\n`) {
    return [`${VERSION_FILE} must hold one line, <major>.<minor>.<patch>, not ${JSON.stringify(text)}`];
  }
  if (git(cwd, 'rev-parse', '--verify', '--quiet', `${main}^{commit}`).status !== 0) {
    return [`there is no ${main} in this clone: run git fetch origin main`];
  }
  const diff = git(cwd, 'diff', '--name-only', main, '--', ACTION_DIR);
  const untracked = git(cwd, 'ls-files', '--others', '--exclude-standard', '--', ACTION_DIR);
  if (diff.status !== 0 || untracked.status !== 0) return [`git could not compare ${ACTION_DIR} with ${main}`];
  const changed = [...diff.stdout.split('\n'), ...untracked.stdout.split('\n')]
    .filter((path) => path !== '' && path !== VERSION_FILE);
  const shown = git(cwd, 'show', `${main}:${VERSION_FILE}`);
  const theirs = shown.status === 0 ? parse(shown.stdout.trim()) : undefined;
  if (theirs !== undefined && newer(theirs, ours)) {
    return [`${VERSION_FILE} holds ${version}, lower than ${shown.stdout.trim()} on ${main}: a version never goes back`];
  }
  const problems = taggedProblems(cwd, version);
  if (changed.length === 0) return problems;
  if (theirs === undefined || newer(ours, theirs)) return problems;
  return [`${changed.join(', ')} changed from ${main}, so ${VERSION_FILE} needs a version newer than ${shown.stdout.trim()}, not ${version}`, ...problems];
}

/**
 * Where this clone holds the tag `v<version>`, the files under the action,
 * VERSION aside, that differ from the commit it names. Main alone is not
 * enough: a check that ran before another change to the action merged
 * compared with a main that did not yet hold it. A clone without the tag
 * has nothing to compare, and the release workflow still refuses a tag it
 * cannot push.
 */
function taggedProblems(cwd: string, version: string): string[] {
  const tag = `v${version}`;
  if (git(cwd, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`).status !== 0) return [];
  const diff = git(cwd, 'diff', '--name-only', `refs/tags/${tag}`, '--', ACTION_DIR, `:(exclude)${VERSION_FILE}`);
  const untracked = git(cwd, 'ls-files', '--others', '--exclude-standard', '--', ACTION_DIR, `:(exclude)${VERSION_FILE}`);
  if (diff.status !== 0 || untracked.status !== 0) return [`git could not compare ${ACTION_DIR} with ${tag}`];
  const changed = [...diff.stdout.split('\n'), ...untracked.stdout.split('\n')].filter((path) => path !== '');
  if (changed.length === 0) return [];
  return [`${changed.join(', ')} ${changed.length === 1 ? 'differs' : 'differ'} from ${tag}, which is already tagged, so ${VERSION_FILE} needs a version with no tag, not ${version}`];
}

/** A repo with the action's folder committed on main, its origin/main pointing there. */
function fixtureRepo(version: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'alarm-hook-release-'));
  git(dir, 'init', '--quiet', '--initial-branch=main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, ACTION_DIR), { recursive: true });
  mkdirSync(join(dir, 'docs'));
  writeFileSync(join(dir, ACTION_DIR, 'action.yml'), 'name: Alarm hook\n');
  writeFileSync(join(dir, 'docs/hooks.md'), '# Hooks\n');
  if (version !== null) writeFileSync(join(dir, VERSION_FILE), `${version}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '-m', 'main');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

function withRepo(version: string | null, body: (dir: string) => void) {
  const dir = fixtureRepo(version);
  try {
    body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const write = (dir: string, path: string, text: string) => writeFileSync(join(dir, path), text);

describe('every change to the alarm hook action carries a new version', () => {
  test('a tree that matches main passes', () => {
    withRepo('1.0.0', (dir) => assert.deepEqual(releaseProblems(dir), []));
  });

  test('a changed file under the action with the version as on main fails', () => {
    withRepo('1.0.0', (dir) => {
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
      const problems = releaseProblems(dir);
      assert.equal(problems.length, 1);
      assert.match(problems[0] as string, /action\.yml changed from origin\/main/);
    });
  });

  test('a new file under the action, even one not yet added to git, fails', () => {
    withRepo('1.0.0', (dir) => {
      write(dir, `${ACTION_DIR}/helper.sh`, 'echo\n');
      assert.match(releaseProblems(dir)[0] as string, /helper\.sh/);
    });
  });

  test('a committed change fails as an uncommitted one does', () => {
    withRepo('1.0.0', (dir) => {
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
      git(dir, 'commit', '--quiet', '-am', 'change');
      assert.equal(releaseProblems(dir).length, 1);
    });
  });

  test('a version no newer than main\'s fails', () => {
    withRepo('1.2.0', (dir) => {
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
      write(dir, VERSION_FILE, '1.1.9\n');
      assert.equal(releaseProblems(dir).length, 1);
    });
  });

  test('a change with a newer version passes, whichever part moved', () => {
    for (const next of ['1.0.10', '1.1.0', '2.0.0']) {
      withRepo('1.0.9', (dir) => {
        write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
        write(dir, VERSION_FILE, `${next}\n`);
        assert.deepEqual(releaseProblems(dir), [], next);
      });
    }
  });

  test('a version lower than main\'s fails, even with nothing else changed', () => {
    withRepo('1.1.0', (dir) => {
      write(dir, VERSION_FILE, '1.0.9\n');
      assert.match(releaseProblems(dir)[0] as string, /lower than/);
    });
  });

  test('a change to the docs alone needs no version', () => {
    withRepo('1.0.0', (dir) => {
      write(dir, 'docs/hooks.md', '# Hooks, changed\n');
      assert.deepEqual(releaseProblems(dir), []);
    });
  });

  test('the first version, where main has none, passes', () => {
    withRepo(null, (dir) => {
      write(dir, VERSION_FILE, '1.0.0\n');
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
      assert.deepEqual(releaseProblems(dir), []);
    });
  });

  test('a version that is not <major>.<minor>.<patch> on one line fails', () => {
    for (const bad of ['v1.0.0\n', '1.0\n', '1.0.0', '1.0.0\n\n', '1.0.0-rc.1\n']) {
      withRepo('1.0.0', (dir) => {
        write(dir, VERSION_FILE, bad);
        assert.equal(releaseProblems(dir).length, 1, JSON.stringify(bad));
      });
    }
  });

  test('a clone without main is a problem, not a pass', () => {
    withRepo('1.0.0', (dir) => {
      git(dir, 'update-ref', '-d', 'refs/remotes/origin/main');
      assert.match(releaseProblems(dir)[0] as string, /there is no origin\/main/);
    });
  });

  test('a change under a version already tagged fails, though main has an older version', () => {
    withRepo('1.1.0', (dir) => {
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, one change\n');
      write(dir, VERSION_FILE, '1.2.0\n');
      git(dir, 'commit', '--quiet', '-am', 'the change that merged first');
      git(dir, 'tag', 'v1.2.0');
      git(dir, 'checkout', '--quiet', '-b', 'second', 'origin/main');
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, another change\n');
      write(dir, VERSION_FILE, '1.2.0\n');
      const problems = releaseProblems(dir);
      assert.equal(problems.length, 1);
      assert.match(problems[0] as string, /action\.yml differs from v1\.2\.0/);
    });
  });

  test('a new file under the action, not yet added to git, differs from the tag', () => {
    withRepo('1.1.0', (dir) => {
      write(dir, VERSION_FILE, '1.2.0\n');
      git(dir, 'commit', '--quiet', '-am', 'version');
      git(dir, 'tag', 'v1.2.0');
      git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
      write(dir, `${ACTION_DIR}/helper.sh`, 'echo\n');
      write(dir, VERSION_FILE, '1.2.0\n');
      assert.ok(releaseProblems(dir).some((p) => /helper\.sh differs from v1\.2\.0/.test(p)));
    });
  });

  test('a tree that matches the commit its version is tagged at passes', () => {
    withRepo('1.1.0', (dir) => {
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
      write(dir, VERSION_FILE, '1.2.0\n');
      git(dir, 'commit', '--quiet', '-am', 'release');
      git(dir, 'tag', 'v1.2.0');
      write(dir, 'docs/hooks.md', '# Hooks, changed\n');
      assert.deepEqual(releaseProblems(dir), []);
    });
  });

  test('another version\'s tag is not compared', () => {
    withRepo('1.1.0', (dir) => {
      git(dir, 'tag', 'v1.1.0');
      write(dir, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
      write(dir, VERSION_FILE, '1.2.0\n');
      assert.deepEqual(releaseProblems(dir), []);
    });
  });

  test('this repo\'s action is released: any change under it from main moves its version', () => {
    assert.deepEqual(releaseProblems(REPO_ROOT), []);
  });
});

type Job = { 'runs-on'?: unknown, uses?: string, needs?: unknown, permissions?: unknown, steps?: { name?: string, run?: string, uses?: string, with?: Record<string, unknown> }[] };

const workflow = () => loadWorkflow(WORKFLOW).workflow as { on?: any, permissions?: unknown, jobs: Record<string, Job> };

/** The run step that tags the commit. */
function tagStep(): string {
  const steps = Object.values(workflow().jobs).flatMap((job) => job.steps ?? []);
  const runs = steps.filter((s) => typeof s.run === 'string');
  assert.equal(runs.length, 1, 'one run step');
  return runs[0]!.run as string;
}

/**
 * Runs the workflow's tag step in a clone of a bare repo that stands in for
 * GitHub, at its newest commit, with `tags` already on the bare repo at its
 * first commit. With `changeAction`, the newest commit also changes a file
 * under the action beside VERSION. Returns the step's exit code and the
 * bare repo's tags.
 */
function runTagStep(version: string, tags: string[], changeAction = false): { status: number | null, output: string, tags: Record<string, string>, head: string, first: string } {
  const root = mkdtempSync(join(tmpdir(), 'alarm-hook-tag-'));
  try {
    const origin = join(root, 'origin.git');
    const work = join(root, 'work');
    git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
    git(root, 'init', '--quiet', '--initial-branch=main', work);
    for (const [k, v] of [['user.email', 'test@example.com'], ['user.name', 'test'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false']]) git(work, 'config', k as string, v as string);
    mkdirSync(join(work, ACTION_DIR), { recursive: true });
    write(work, VERSION_FILE, '0.9.0\n');
    write(work, `${ACTION_DIR}/action.yml`, 'name: Alarm hook\n');
    git(work, 'add', '.');
    git(work, 'commit', '--quiet', '-m', 'first');
    const first = git(work, 'rev-parse', 'HEAD').stdout.trim();
    for (const tag of tags) git(work, 'tag', tag);
    write(work, VERSION_FILE, `${version}\n`);
    if (changeAction) write(work, `${ACTION_DIR}/action.yml`, 'name: Alarm hook, changed\n');
    git(work, 'commit', '--quiet', '-am', 'second');
    const head = git(work, 'rev-parse', 'HEAD').stdout.trim();
    git(work, 'remote', 'add', 'origin', origin);
    git(work, 'push', '--quiet', 'origin', 'main', ...tags.map((t) => `refs/tags/${t}`));
    for (const tag of tags) git(work, 'tag', '-d', tag);
    const run = spawnSync('bash', ['-e', '-c', tagStep()], {
      cwd: work,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, GITHUB_SHA: head },
    });
    const listed = git(origin, 'for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/tags').stdout;
    const found = Object.fromEntries(listed.split('\n').filter(Boolean).map((line) => line.split(' ') as [string, string]));
    return { status: run.status, output: `${run.stdout}${run.stderr}`, tags: found, head, first };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('a push to main tags the action\'s version once, and never moves a tag', () => {
  test('it runs on a push to main and nothing else', () => {
    assert.deepEqual(workflow().on, { push: { branches: ['main'] } });
  });

  test('it holds contents: write and no other permission, and runs on GitHub\'s runners', () => {
    const w = workflow();
    assert.deepEqual(w.permissions, { contents: 'write' });
    for (const [id, job] of Object.entries(w.jobs)) {
      assert.ok(job.permissions === undefined || JSON.stringify(job.permissions) === JSON.stringify({ contents: 'write' }), `job ${id} widens its permissions`);
      if (job.uses !== undefined) continue;
      assert.match(String(job['runs-on']), /^ubuntu-\d/, `job ${id} runs on GitHub's runners`);
    }
  });

  test('it tags only after the gate passes on the pushed commit', () => {
    const jobs = workflow().jobs;
    const gates = Object.entries(jobs).filter(([, job]) => job.uses === './.github/workflows/gate.yml').map(([id]) => id);
    assert.equal(gates.length, 1, 'one job calls the gate');
    for (const [id, job] of Object.entries(jobs)) {
      if (!(job.steps ?? []).some((s) => typeof s.run === 'string')) continue;
      const needs = [job.needs].flat();
      assert.ok(needs.includes(gates[0]), `job ${id} needs the gate`);
    }
  });

  test('where v<version> has no tag, it pushes one at the pushed commit', () => {
    const r = runTagStep('1.0.0', []);
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.tags, { 'v1.0.0': r.head });
  });

  test('where v<version> already has a tag, it pushes nothing and moves nothing', () => {
    const r = runTagStep('1.0.0', ['v1.0.0']);
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.tags, { 'v1.0.0': r.first });
  });

  test('where v<version> has a tag on another tree of the action, it fails and moves nothing', () => {
    const r = runTagStep('1.0.0', ['v1.0.0'], true);
    assert.notEqual(r.status, 0);
    assert.match(r.output, /differs from v1\.0\.0/);
    assert.deepEqual(r.tags, { 'v1.0.0': r.first });
  });

  test('another version\'s tag does not stop a new one', () => {
    const r = runTagStep('1.1.0', ['v1.0.0']);
    assert.equal(r.status, 0, r.output);
    assert.deepEqual(r.tags, { 'v1.0.0': r.first, 'v1.1.0': r.head });
  });

  test('a malformed version fails and pushes nothing', () => {
    const r = runTagStep('1.0', []);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.tags, {});
  });
});
