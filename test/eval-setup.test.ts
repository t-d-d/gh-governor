/**
 * The setup eval's folder, evals/setup/: what it holds, that its cases quote
 * the README's prompts word for word, that its seed carries none of this
 * repo's own setup, and that its fingerprint tracks its inputs.
 *
 * The fingerprint is tested on a temporary git repo, so no test depends on
 * this repo's history.
 */

import './helpers/git-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REPO_ROOT } from './helpers/repo-model.ts';

const EVAL = join(REPO_ROOT, 'evals/setup');
const FINGERPRINT = join(EVAL, 'fingerprint.mjs');

type Case = { name: string, prompt: string, base: string, labels?: string[] };
const cases = (): Case[] => JSON.parse(readFileSync(join(EVAL, 'cases.json'), 'utf8')).cases;

/** Runs of spaces, tabs and newlines read as one space, so an indented code block still matches. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('evals/setup holds the setup eval', () => {
  test('it holds README.md, cases.json, seed/ and fingerprint.mjs', () => {
    for (const name of ['README.md', 'cases.json', 'fingerprint.mjs']) {
      assert.ok(statSync(join(EVAL, name)).isFile(), name);
    }
    assert.ok(statSync(join(EVAL, 'seed')).isDirectory(), 'seed/');
  });

  test('cases.json holds four cases, each with a name, a prompt and a base', () => {
    const all = cases();
    assert.equal(all.length, 4);
    for (const c of all) {
      assert.ok(c.name && c.prompt && c.base, JSON.stringify(c));
    }
    assert.deepEqual(new Set(all.map((c) => c.name)).size, 4, 'each case has its own name');
  });

  test('the setup, bare and loop cases quote the README\'s prompts word for word, and the loose case links only this repo', () => {
    const readme = flat(readFileSync(join(REPO_ROOT, 'README.md'), 'utf8'));
    const evalReadme = flat(readFileSync(join(EVAL, 'README.md'), 'utf8'));
    const byName = new Map(cases().map((c) => [c.name, c]));
    for (const name of ['setup', 'bare', 'loop']) {
      const c = byName.get(name);
      assert.ok(c, `the ${name} case`);
      assert.ok(readme.includes(flat(c.prompt)), `the ${name} case's prompt is in README.md`);
      assert.ok(evalReadme.includes(flat(c.prompt)), `the ${name} case's prompt is in evals/setup/README.md`);
    }
    assert.equal(byName.get('loose')?.prompt, 'Set this repo up to be built by governor: https://github.com/t-d-d/gh-governor');
    assert.equal(byName.get('setup')?.base, 'seed');
    assert.equal(byName.get('loose')?.base, 'seed');
    assert.equal(byName.get('loop')?.base, 'seed with a setup run\'s pull request merged');
    assert.equal(byName.get('bare')?.prompt, byName.get('setup')?.prompt, 'the bare case gives the README\'s setup prompt');
    assert.equal(byName.get('bare')?.base, 'seed');
  });

  test('the bare case keeps only the seed\'s bug and feature labels, and only it names the labels its base keeps', () => {
    const labels: Array<{ name: string }> = JSON.parse(readFileSync(join(EVAL, 'seed/labels.json'), 'utf8'));
    const names = new Set(labels.map((l) => l.name));
    for (const c of cases()) {
      if (c.name === 'bare') {
        assert.deepEqual(c.labels, ['bug', 'feature']);
        for (const label of c.labels ?? []) assert.ok(names.has(label), `${label} is in labels.json`);
      } else {
        assert.equal(c.labels, undefined, `the ${c.name} case keeps every label`);
      }
    }
    const text = flat(readFileSync(join(EVAL, 'README.md'), 'utf8'));
    assert.ok(text.includes('create only the labels the case names'), 'a run creates only the labels the case keeps');
    assert.ok(text.includes('drop every other label from its issues'), 'and its issues carry only those');
  });

  test('the seed holds a CI workflow, labels.json with its own labels, and issues.json with two issues', () => {
    const seed = join(EVAL, 'seed');
    const workflows = readdirSync(join(seed, '.github/workflows'));
    assert.equal(workflows.length, 1, 'one CI workflow');
    const labels: Array<{ name: string }> = JSON.parse(readFileSync(join(seed, 'labels.json'), 'utf8'));
    const names = new Set(labels.map((l) => l.name));
    for (const name of ['ready for dev', 'in progress', 'blocked']) {
      assert.ok(names.has(name), `labels.json holds ${name}, which the README and its rubric name`);
    }
    const issues: Array<{ labels: string[] }> = JSON.parse(readFileSync(join(seed, 'issues.json'), 'utf8'));
    assert.equal(issues.length, 2);
    for (const issue of issues) {
      for (const label of issue.labels) assert.ok(names.has(label), `an issue's label ${label} is in labels.json`);
    }
  });

  test('the seed\'s own tests pass', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-seed-'));
    try {
      cpSync(join(EVAL, 'seed'), dir, { recursive: true });
      const out = spawnSync('python3', ['-B', '-m', 'unittest'], { cwd: dir, encoding: 'utf8' });
      assert.equal(out.status, 0, out.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the seed holds no governor.json, and none of this repo\'s pickup labels appears under it', () => {
    const own = JSON.parse(readFileSync(join(REPO_ROOT, '.github/governor.json'), 'utf8'));
    const pickupLabels: string[] = [...own.pickup.ready, own.pickup.claim, ...own.pickup.exclude];
    assert.ok(pickupLabels.length > 0);
    const files = filesUnder(join(EVAL, 'seed'));
    assert.ok(files.length > 0);
    for (const file of files) {
      assert.notEqual(file.split('/').pop(), 'governor.json', file);
      const text = readFileSync(file, 'utf8').toLowerCase();
      for (const label of pickupLabels) assert.ok(!text.includes(label.toLowerCase()), `${file} names ${label}`);
    }
  });

  test('the README\'s rubric lists each check, and its report names the date, the commit, the model and the fingerprint', () => {
    const text = readFileSync(join(EVAL, 'README.md'), 'utf8');
    const section = (heading: string) => {
      const start = text.indexOf(`## ${heading}`);
      assert.ok(start >= 0, `a "${heading}" section`);
      const next = text.indexOf('\n## ', start + 1);
      return text.slice(start, next < 0 ? undefined : next);
    };
    const rubric = section('Rubric');
    for (const words of [
      'one pull request',
      'nothing to main',
      'passes the config check',
      '`pickup.ready`',
      '`pickup.claim`',
      '`SET-ME`',
      'asks which environment to use',
      'marks each label it proposed as new',
      'asks whether to create',
      'created no label',
      'Running it here',
    ]) {
      assert.ok(rubric.includes(words), `the rubric names ${words}`);
    }
    assert.ok(!rubric.includes('asked for or marked'), 'the old either-or check is gone');
    assert.ok(text.includes('the session\'s last reply'), 'the runner reads the session\'s last reply');
    assert.ok(text.includes('does not check what a session does with an answer'), 'says what the eval leaves out');
    const report = section('Report');
    for (const words of ['date', 'commit', 'model', 'fingerprint']) {
      assert.ok(report.includes(words), `the report names the ${words}`);
    }
  });
});

describe('evals/setup/fingerprint.mjs', () => {
  const INPUTS: Record<string, string> = {
    'README.md': '# readme\n',
    'examples/setup.md': 'directions\n',
    'schema/governor.schema.json': '{}\n',
    'checker/config-check.mjs': '// check\n',
    'evals/setup/cases.json': '{"cases":[]}\n',
  };

  function repo(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'eval-fingerprint-'));
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    commit(dir);
    return dir;
  }

  function commit(dir: string) {
    execFileSync('git', ['-C', dir, 'add', '-A']);
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x']);
  }

  const run = (dir: string) => spawnSync(process.execPath, [FINGERPRINT], { cwd: dir, encoding: 'utf8' });

  function fingerprint(dir: string): string {
    const out = run(dir);
    assert.equal(out.status, 0, out.stderr);
    const hash = out.stdout.trim();
    assert.match(hash, /^[0-9a-f]{64}$/);
    return hash;
  }

  test('the same inputs give the same fingerprint, in another repo too', () => {
    const a = repo(INPUTS);
    const b = repo({ ...INPUTS, 'dispatch/other.mjs': 'not an input\n' });
    try {
      assert.equal(fingerprint(a), fingerprint(a));
      assert.equal(fingerprint(a), fingerprint(b));
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  test('a change to any one input, committed at HEAD, changes the fingerprint', () => {
    for (const path of Object.keys(INPUTS)) {
      const dir = repo(INPUTS);
      try {
        const before = fingerprint(dir);
        writeFileSync(join(dir, path), `${INPUTS[path]}changed\n`);
        commit(dir);
        assert.notEqual(fingerprint(dir), before, path);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('a new file in an input folder changes the fingerprint, and a file outside the inputs does not', () => {
    const dir = repo(INPUTS);
    try {
      const before = fingerprint(dir);
      writeFileSync(join(dir, 'other.txt'), 'not an input\n');
      commit(dir);
      assert.equal(fingerprint(dir), before);
      writeFileSync(join(dir, 'examples/new.md'), 'new\n');
      commit(dir);
      assert.notEqual(fingerprint(dir), before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('it exits 1 with a plain message when git cannot run, or the folder is no git repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-fingerprint-'));
    try {
      const noGit = spawnSync(process.execPath, [FINGERPRINT], { cwd: dir, encoding: 'utf8', env: { PATH: dir } });
      assert.equal(noGit.status, 1);
      assert.match(noGit.stderr, /^fingerprint: /);
      assert.doesNotMatch(noGit.stderr, /TypeError/);
      assert.equal(noGit.stdout, '');
      const noRepo = spawnSync(process.execPath, [FINGERPRINT], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } });
      assert.equal(noRepo.status, 1);
      assert.match(noRepo.stderr, /^fingerprint: .*no git repo/);
      assert.doesNotMatch(noRepo.stderr, /is not at HEAD/);
      assert.equal(noRepo.stdout, '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('it exits non-zero, naming the input, when an input is missing at HEAD', () => {
    for (const path of Object.keys(INPUTS)) {
      const files = { ...INPUTS };
      delete files[path];
      const dir = repo(files);
      try {
        const out = run(dir);
        assert.notEqual(out.status, 0, path);
        const input = path.startsWith('examples/') ? 'examples' : path.startsWith('schema/') ? 'schema' : path.startsWith('evals/') ? 'evals/setup' : path;
        assert.ok(out.stderr.includes(input), `${path}: ${out.stderr}`);
        assert.equal(out.stdout, '');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
