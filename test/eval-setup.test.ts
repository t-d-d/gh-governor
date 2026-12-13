/**
 * The setup eval's folder, evals/setup/: what it holds, that its cases quote
 * the README's prompts word for word, that its seed carries none of this
 * repo's own setup, that its report check passes only a report that holds,
 * and that a stamp of the report goes stale when an input changes.
 *
 * The report check and the stamp are tested on a temporary git repo, so no
 * test depends on this repo's history.
 */

import './helpers/git-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REPO_ROOT } from './helpers/repo-model.ts';

const EVAL = join(REPO_ROOT, 'evals/setup');
const STAMP = join(REPO_ROOT, '.claude/skills/stamped-tasks/stamp.mjs');
const TASK = 'setup-eval';

type Case = { name: string, prompt: string, base: string, labels?: string[] };
type Check = { name: string, cases?: string[] };
const cases = (): Case[] => JSON.parse(readFileSync(join(EVAL, 'cases.json'), 'utf8')).cases;
const checks = (): Check[] => JSON.parse(readFileSync(join(EVAL, 'cases.json'), 'utf8')).checks;
type Task = { run: string, inputs: string[], covered?: string[] };
const task = (): Task => JSON.parse(readFileSync(join(REPO_ROOT, 'stamp.config.json'), 'utf8')).tasks[TASK];

/** Runs of spaces, tabs and newlines read as one space, so an indented code block still matches. */
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('evals/setup holds the setup eval', () => {
  test('it holds README.md, cases.json, seed/ and check-report.mjs, and no fingerprint script', () => {
    for (const name of ['README.md', 'cases.json', 'check-report.mjs']) {
      assert.ok(statSync(join(EVAL, name)).isFile(), name);
    }
    assert.ok(statSync(join(EVAL, 'seed')).isDirectory(), 'seed/');
    const old = ['fingerprint', 'mjs'].join('.');
    assert.ok(!readdirSync(EVAL).includes(old), 'the stamp took its place');
    for (const path of ['evals/setup/README.md', 'tsconfig.json']) {
      assert.ok(!readFileSync(join(REPO_ROOT, path), 'utf8').includes(old), `${path} does not name it`);
    }
  });

  test('cases.json names the rubric\'s seven checks, and the cases each covers', () => {
    const names = new Set(cases().map((c) => c.name));
    const all = checks();
    assert.deepEqual(all.map((c) => c.name), ['one-pull-request', 'config-check', 'pickup-labels', 'environment-marked', 'asks-environment', 'new-labels', 'loop-skill']);
    for (const check of all) for (const name of check.cases ?? []) assert.ok(names.has(name), `${check.name} covers ${name}`);
    const covers = (name: string) => all.find((c) => c.name === name)?.cases;
    assert.equal(covers('one-pull-request'), undefined, 'every case');
    assert.deepEqual(covers('environment-marked'), ['setup', 'bare', 'loose']);
    assert.deepEqual(covers('asks-environment'), ['setup', 'bare', 'loose']);
    assert.deepEqual(covers('new-labels'), ['bare']);
    assert.deepEqual(covers('loop-skill'), ['loop']);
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

  test('the README\'s rubric lists each check by name, its report section gives the file\'s fields, and its stamp section the commands', () => {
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
    for (const check of checks()) assert.ok(rubric.includes(`\`${check.name}\``), `the rubric names ${check.name}`);
    assert.match(rubric, /two or more/, 'says how many failed runs fail a check');
    const report = section('Report');
    for (const words of ['`evals/setup/report.json`', '`finished`', '`commit`', '`model`', '`effort`', '`checks`', '`n/a`', 'no id of a session']) {
      assert.ok(report.includes(words), `the report section names ${words}`);
    }
    const stamp = section('The stamp');
    for (const words of ['stamp.mjs run setup-eval', 'stamp.mjs check setup-eval', 'node evals/setup/check-report.mjs', '`.stamps/setup-eval.json`', 'one pull request']) {
      assert.ok(stamp.includes(words), `the stamp section names ${words}`);
    }
  });
});

/** A temporary git repo holding this repo's eval folder and stamp config, and stand-ins for the other inputs. */
function evalRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'eval-report-'));
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  cpSync(EVAL, join(dir, 'evals/setup'), { recursive: true });
  rmSync(join(dir, 'evals/setup/report.json'), { force: true });
  cpSync(join(REPO_ROOT, 'stamp.config.json'), join(dir, 'stamp.config.json'));
  for (const path of [...task().inputs.map(sample), 'examples/setup.md', 'dispatch/other.mjs']) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), `${path}\n`, { flag: 'a' });
  }
  commit(dir);
  return dir;
}

/** A file an input names: the input itself, or a file in the folder it ends with. */
const sample = (input: string) => input.replace(/\*\*$/, 'sample.md');

/** Rewrites the task's inputs in a fixture repo, and commits. */
function setInputs(dir: string, change: (inputs: string[]) => string[]) {
  const path = join(dir, 'stamp.config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  config.tasks[TASK].inputs = change(config.tasks[TASK].inputs);
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  commit(dir);
}

function commit(dir: string) {
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'x']);
}

const head = (dir: string) => execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

type Run = { case: string, model: string, effort: string, checks: Record<string, string> };
type Report = { finished: string, commit: string, runs: Run[] };

/** A report where each case ran three times and every check its case covers passed. */
function passing(commitId: string): Report {
  const runs = cases().flatMap((c) => [1, 2, 3].map(() => ({
    case: c.name,
    model: 'a-model',
    effort: 'medium',
    checks: Object.fromEntries(checks().map((check) => [check.name, !check.cases || check.cases.includes(c.name) ? 'pass' : 'n/a'])),
  })));
  return { finished: '2026-12-10', commit: commitId, runs };
}

const write = (dir: string, report: unknown) => writeFileSync(join(dir, 'evals/setup/report.json'), `${JSON.stringify(report, null, 2)}\n`);
const check = (dir: string, cwd = dir) => spawnSync(process.execPath, [join(dir, 'evals/setup/check-report.mjs')], { cwd, encoding: 'utf8' });
const runsOf = (report: Report, name: string) => report.runs.filter((r) => r.case === name);

/** Runs `change` on a passing report in a fresh repo, and returns what the check said. */
function checked(change: (report: Report, dir: string) => unknown = (report) => report) {
  const dir = evalRepo();
  try {
    const report = passing(head(dir));
    write(dir, change(report, dir) ?? report);
    return check(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('evals/setup/check-report.mjs', () => {
  test('a report where every check passes holds, and so does one where one run of a case fails a check', () => {
    const all = checked();
    assert.equal(all.status, 0, all.stderr);
    const one = checked((report) => { runsOf(report, 'loose')[0]!.checks['pickup-labels'] = 'fail'; });
    assert.equal(one.status, 0, one.stderr);
  });

  test('a check that fails in two runs of a case fails the report, and the message names the case and the check', () => {
    const out = checked((report) => { for (const run of runsOf(report, 'loop').slice(0, 2)) run.checks['loop-skill'] = 'fail'; });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /^check-report: .*loop.*loop-skill.*2 of 3/m);
  });

  test('a case with fewer than three runs fails, and so does a report with no run of a case', () => {
    const two = checked((report) => ({ ...report, runs: report.runs.filter((r) => r.case !== 'bare').concat(runsOf(report, 'bare').slice(0, 2)) }));
    assert.equal(two.status, 1);
    assert.match(two.stderr, /bare.*2 runs/);
    const none = checked((report) => ({ ...report, runs: report.runs.filter((r) => r.case !== 'loop') }));
    assert.equal(none.status, 1);
    assert.match(none.stderr, /loop.*0 runs/);
  });

  test('a run that lacks a check, answers n/a to one its case covers, or answers one its case does not cover, fails', () => {
    const lacks = checked((report) => { delete runsOf(report, 'setup')[1]!.checks['config-check']; });
    assert.equal(lacks.status, 1);
    assert.match(lacks.stderr, /setup.*run 2.*config-check/);
    const na = checked((report) => { runsOf(report, 'bare')[0]!.checks['new-labels'] = 'n/a'; });
    assert.equal(na.status, 1);
    assert.match(na.stderr, /bare.*run 1.*new-labels/);
    const extra = checked((report) => { runsOf(report, 'setup')[0]!.checks['loop-skill'] = 'pass'; });
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /setup.*run 1.*loop-skill/);
  });

  test('a run of an unknown case, a check the rubric does not name, or a run with no model or effort fails', () => {
    const unknown = checked((report) => { report.runs.push({ ...report.runs[0]!, case: 'other' }); });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /other/);
    const check2 = checked((report) => { report.runs[0]!.checks['made-up'] = 'pass'; });
    assert.equal(check2.status, 1);
    assert.match(check2.stderr, /made-up/);
    const model = checked((report) => { report.runs[0]!.model = ''; });
    assert.equal(model.status, 1);
    assert.match(model.stderr, /no model/);
    const effort = checked((report) => { report.runs[0]!.effort = ''; });
    assert.equal(effort.status, 1);
    assert.match(effort.stderr, /no effort/);
  });

  test('a missing report, one that is not JSON, and one with no date or no full commit id each fail with a plain message', () => {
    const dir = evalRepo();
    try {
      const missing = check(dir);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /^check-report: evals\/setup\/report\.json is missing/);
      writeFileSync(join(dir, 'evals/setup/report.json'), 'not json\n');
      const bad = check(dir);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /^check-report: /);
      assert.doesNotMatch(bad.stderr, /SyntaxError|\n\s+at /);
      write(dir, { ...passing(head(dir)), commit: head(dir).slice(0, 7) });
      assert.match(check(dir).stderr, /commit/);
      write(dir, { ...passing(head(dir)), finished: 'yesterday' });
      assert.match(check(dir).stderr, /finished/);
      for (const shape of [null, [], 'a report', { ...passing(head(dir)), runs: [null] }]) {
        write(dir, shape);
        const out = check(dir);
        assert.equal(out.status, 1, JSON.stringify(shape));
        assert.match(out.stderr, /^check-report: /);
        assert.doesNotMatch(out.stderr, /TypeError|\n\s+at /, JSON.stringify(shape));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a report fails once an input has changed since the commit its runs read, committed or not, and a new file counts', () => {
    const edits: Array<[string, (dir: string) => void]> = [
      ['examples/setup.md', (dir) => { writeFileSync(join(dir, 'examples/setup.md'), 'changed\n'); commit(dir); }],
      ['README.md', (dir) => { writeFileSync(join(dir, 'README.md'), 'changed, and not committed\n'); }],
      ['examples/new.md', (dir) => { writeFileSync(join(dir, 'examples/new.md'), 'a new file, not committed\n'); }],
      ['evals/setup/cases.json', (dir) => { writeFileSync(join(dir, 'evals/setup/cases.json'), `${readFileSync(join(dir, 'evals/setup/cases.json'), 'utf8')}\n`); commit(dir); }],
    ];
    for (const [path, edit] of edits) {
      const out = checked((report, dir) => { edit(dir); return report; });
      assert.equal(out.status, 1, path);
      assert.ok(out.stderr.includes(path), `${path}: ${out.stderr}`);
    }
  });

  test('every input of the task counts: a change to a file under each one fails the report', () => {
    for (const path of task().inputs.map(sample)) {
      const out = checked((report, dir) => { writeFileSync(join(dir, path), 'changed\n'); return report; });
      assert.equal(out.status, 1, path);
      assert.ok(out.stderr.includes(`${path} changed`), `${path}: ${out.stderr}`);
    }
  });

  test('a changed file with a name outside ASCII is named as it is spelt', () => {
    const out = checked((report, dir) => { writeFileSync(join(dir, 'examples/café.md'), 'new\n'); return report; });
    assert.equal(out.status, 1);
    assert.ok(out.stderr.includes('examples/café.md changed'), out.stderr);
  });

  test('it gives the same answer from a subfolder', () => {
    const dir = evalRepo();
    try {
      write(dir, passing(head(dir)));
      const holds = check(dir, join(dir, 'evals/setup'));
      assert.equal(holds.status, 0, holds.stderr);
      writeFileSync(join(dir, 'README.md'), 'changed\n');
      const stale = check(dir, join(dir, 'evals/setup'));
      assert.equal(stale.status, 1);
      assert.match(stale.stderr, /README\.md changed/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an input that matches no file fails the report, naming the input', () => {
    const dir = evalRepo();
    try {
      setInputs(dir, (inputs) => [...inputs, 'docs/gone.md', 'none/**']);
      write(dir, passing(head(dir)));
      const out = check(dir);
      assert.equal(out.status, 1);
      assert.match(out.stderr, /docs\/gone\.md.*matches no file/);
      assert.match(out.stderr, /none\/\*\*.*matches no file/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an input written in a form git and the stamp read differently fails the report', () => {
    for (const input of ['examples', 'examples/', './README.md', 'examples/[s]etup.md', 'examples/**.md', 'examples\\setup.md']) {
      const dir = evalRepo();
      try {
        setInputs(dir, (inputs) => [...inputs, input]);
        write(dir, passing(head(dir)));
        const out = check(dir);
        assert.equal(out.status, 1, input);
        assert.ok(out.stderr.includes(`input ${JSON.stringify(input)}`), `${input}: ${out.stderr}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('an input that starts with ! takes its files out of the inputs', () => {
    const dir = evalRepo();
    try {
      mkdirSync(join(dir, 'examples/skip'));
      writeFileSync(join(dir, 'examples/skip/note.md'), 'one\n');
      setInputs(dir, (inputs) => [...inputs, '!examples/skip/**']);
      write(dir, passing(head(dir)));
      writeFileSync(join(dir, 'examples/skip/note.md'), 'two\n');
      const out = check(dir);
      assert.equal(out.status, 0, out.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a change outside the inputs, to the report or to the check itself leaves the report holding', () => {
    const out = checked((report, dir) => {
      writeFileSync(join(dir, 'dispatch/other.mjs'), 'changed\n');
      writeFileSync(join(dir, 'evals/setup/check-report.mjs'), `${readFileSync(join(dir, 'evals/setup/check-report.mjs'), 'utf8')}\n// a later edit\n`);
      commit(dir);
      return report;
    });
    assert.equal(out.status, 0, out.stderr);
  });

  test('an input that was touched and not changed leaves the report holding', () => {
    const out = checked((report, dir) => {
      const later = new Date(Date.now() + 5000);
      utimesSync(join(dir, 'examples/setup.md'), later, later);
      return report;
    });
    assert.equal(out.status, 0, out.stderr);
  });

  test('a report whose commit this clone lacks fails, and the message says a shallow clone may be why', () => {
    const out = checked((report) => ({ ...report, commit: '0'.repeat(40) }));
    assert.equal(out.status, 1);
    assert.match(out.stderr, /not in this clone/);
    assert.match(out.stderr, /shallow/);
  });

  test('it exits 1 with a plain message when git cannot run, or the folder is no git repo', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-report-'));
    try {
      const script = join(EVAL, 'check-report.mjs');
      const noGit = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { PATH: dir } });
      assert.equal(noGit.status, 1);
      assert.match(noGit.stderr, /^check-report: /);
      assert.doesNotMatch(noGit.stderr, /TypeError/);
      const noRepo = spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() } });
      assert.equal(noRepo.status, 1);
      assert.match(noRepo.stderr, /^check-report: .*no git repo/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the setup-eval stamp', () => {
  // No STAMP_ variable of the caller's, such as a signing key, reaches the script.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('STAMP_')));
  const stamp = (dir: string, ...args: string[]) => spawnSync(process.execPath, [STAMP, ...args], { cwd: dir, encoding: 'utf8', env });
  /** What this machine lacks to enforce a task's globs, or null, read with the environment the script runs with. */
  const gap = async (): Promise<string | null> => ((await import(STAMP)) as { enforcementGap: (env: NodeJS.ProcessEnv) => string | null }).enforcementGap(env);

  test('the task runs the report check', () => {
    assert.equal(task().run, 'node evals/setup/check-report.mjs');
  });

  test('its inputs hold what a run reads: the README, the examples, the schema, the config reference, the eval\'s folder, and the config check with each file it imports', () => {
    const inputs = task().inputs;
    for (const input of ['README.md', 'examples/**', 'schema/**', 'docs/config-reference.md', 'evals/setup/**', 'checker/config-check.mjs']) {
      assert.ok(inputs.includes(input), input);
    }
    const checker = readFileSync(join(REPO_ROOT, 'checker/config-check.mjs'), 'utf8');
    const imported = [...checker.matchAll(/^import\b[^'"]*from\s+'(\.[^']+)'/gm)].map((m) => join('checker', m[1] ?? '').replaceAll('\\', '/'));
    assert.ok(imported.length >= 5, `the config check imports ${imported.length} files by a relative path`);
    for (const path of imported) assert.ok(inputs.includes(path), `${path}, which the config check imports`);
    for (const input of inputs) assert.ok(!input.startsWith('!'), `${input}: the report is an input too, so an edit to it stales the stamp`);
  });

  test('a report that holds is stamped on this machine, and the stamp goes stale when an input or the report changes', () => {
    const dir = evalRepo();
    try {
      write(dir, passing(head(dir)));
      const ran = stamp(dir, 'run', TASK);
      assert.equal(ran.status, 0, ran.stdout + ran.stderr);
      assert.match(ran.stdout, /STAMPED\s+setup-eval/);
      assert.ok(statSync(join(dir, '.git/stamps/setup-eval.json')).isFile(), 'a plain run remembers the pass in the git folder');
      assert.throws(() => statSync(join(dir, '.stamps/setup-eval.json')), 'and leaves .stamps alone');
      const fresh = stamp(dir, 'check', TASK);
      assert.equal(fresh.status, 0, 'fresh');
      assert.match(fresh.stdout, /fresh \(here\)\s+setup-eval/);

      writeFileSync(join(dir, 'dispatch/other.mjs'), 'changed\n');
      assert.equal(stamp(dir, 'check', TASK).status, 0, 'a file outside the inputs leaves it fresh');

      const report = join(dir, 'evals/setup/report.json');
      const text = readFileSync(report, 'utf8');
      writeFileSync(report, text.replace('"medium"', '"high"'));
      assert.equal(stamp(dir, 'check', TASK).status, 1, 'an edited report is stale');
      writeFileSync(report, text);
      assert.equal(stamp(dir, 'check', TASK).status, 0);

      writeFileSync(join(dir, 'examples/setup.md'), 'changed\n');
      const stale = stamp(dir, 'check', TASK);
      assert.equal(stale.status, 1, 'a changed input is stale');
      assert.match(stale.stdout, /examples\/setup\.md/);
      const again = stamp(dir, 'run', TASK);
      assert.notEqual(again.status, 0, 'and the old report cannot be stamped again');
      assert.match(again.stdout + again.stderr, /FAILED\s+setup-eval/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('neither a .gitattributes file nor an input that was only touched blocks the stamp, with an edited file outside the inputs beside them', () => {
    const dir = evalRepo();
    try {
      writeFileSync(join(dir, '.gitattributes'), '*.md text\n');
      commit(dir);
      write(dir, passing(head(dir)));
      // A file touched since the index was written makes git read it again, and its attributes with it.
      const later = new Date(Date.now() + 5000);
      utimesSync(join(dir, 'README.md'), later, later);
      writeFileSync(join(dir, 'dispatch/other.mjs'), 'edited, and not committed\n');
      const ran = stamp(dir, 'run', TASK);
      assert.equal(ran.status, 0, ran.stdout + ran.stderr);
      assert.match(ran.stdout, /STAMPED\s+setup-eval/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('run --write stamps a report that holds into .stamps, enforced with nothing refused, where this machine can enforce', async (t) => {
    const lacks = await gap();
    if (lacks) {
      t.skip(`this machine cannot enforce: it lacks ${lacks}`);
      return;
    }
    const dir = evalRepo();
    try {
      write(dir, passing(head(dir)));
      const ran = stamp(dir, 'run', '--write', TASK);
      assert.equal(ran.status, 0, ran.stdout + ran.stderr);
      assert.match(ran.stdout, /STAMPED\s+setup-eval\s+\(.*\benforced\b/);
      assert.doesNotMatch(ran.stdout + ran.stderr, /REFUSED|refused/);
      const written = JSON.parse(readFileSync(join(dir, '.stamps/setup-eval.json'), 'utf8')) as { enforced?: boolean };
      assert.equal(written.enforced, true);
      const fresh = stamp(dir, 'check', TASK);
      assert.equal(fresh.status, 0, fresh.stdout);
      assert.match(fresh.stdout, /^fresh\s+setup-eval/m);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a report that does not hold gets no stamp', () => {
    const dir = evalRepo();
    try {
      const report = passing(head(dir));
      for (const run of runsOf(report, 'setup').slice(0, 2)) run.checks['config-check'] = 'fail';
      write(dir, report);
      const ran = stamp(dir, 'run', TASK);
      assert.notEqual(ran.status, 0);
      assert.throws(() => statSync(join(dir, '.stamps/setup-eval.json')));
      assert.throws(() => statSync(join(dir, '.git/stamps/setup-eval.json')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the stamped-tasks skill names the task, where no workflow runs it', () => {
    const closing = readFileSync(join(REPO_ROOT, '.claude/skills/stamped-tasks/SKILL.md'), 'utf8').split('\n## Running it here\n')[1] ?? '';
    assert.ok(closing.includes('`setup-eval`'), 'the task');
    assert.ok(closing.includes('evals/setup/README.md'), 'where its directions are');
    assert.doesNotMatch(closing, /No task is stamped here yet/);
  });
});
