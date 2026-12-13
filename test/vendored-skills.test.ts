/**
 * A skill copied from another repo (`.claude/skills/<name>/`, with a
 * `credits` block in its `SKILL.md`). The copy is kept the same as its
 * upstream but for the sections the repo owns, so a later session can update
 * it from a diff. Three things in this repo have to know a copy is there: the
 * test command runs a copied script's test, lint leaves the folder alone, and
 * a stamped task runs the stamped-tasks copy's own tests, and a copy's own name is the only one anything
 * here uses for it.
 * The copy itself tells a session what to read before editing it, beside its
 * credits, where a session opening the file to edit it meets the line.
 */

import './helpers/git-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import eslintConfig from '../eslint.config.js';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const SKILLS = '.claude/skills/';

type Credit = { skill?: unknown; url?: unknown };

/** A skill's `metadata.credits`, or undefined where its front matter has none. */
const creditsOf = (folder: string): unknown => {
  const path = `${SKILLS}${folder}/SKILL.md`;
  if (!existsSync(new URL(path, root))) return undefined;
  const front = /^---\n([\s\S]*?)\n---\n/.exec(read(path))?.[1] ?? '';
  return (yaml.load(front) as { metadata?: { credits?: unknown } } | undefined)?.metadata?.credits;
};

const copies = () => readdirSync(new URL(SKILLS, root)).filter((folder) => creditsOf(folder) !== undefined);
/** Every file in a copy, at any depth, as a path below its folder. */
const filesOf = (folder: string) => readdirSync(new URL(`${SKILLS}${folder}/`, root), { recursive: true, encoding: 'utf8' });
const isScript = (file: string) => /\.[cm]?[jt]s$/.test(file);
const isTest = (file: string) => /\.test\.[cm]?[jt]s$/.test(file);

describe('a skill copied from another repo', () => {
  test('constraints, fetch-ticket, pr-description, pre-push, stamped-tasks and unslop are copies', () => {
    for (const folder of ['constraints', 'fetch-ticket', 'pr-description', 'pre-push', 'stamped-tasks', 'unslop']) assert.ok(copies().includes(folder), `${folder} is a copy: the copies are ${copies().join(', ') || 'none'}`);
  });

  test('no skill says where it came from in an UPSTREAM.md, which names no commit: its credits do', () => {
    for (const folder of readdirSync(new URL(SKILLS, root))) {
      const found = filesOf(folder).filter((file) => /(^|\/)upstream\.md$/i.test(file));
      assert.deepEqual(found, [], folder);
    }
  });

  test('unslop keeps the licence its author gave it', () => {
    assert.match(read(`${SKILLS}unslop/LICENSE`), /MIT License/);
  });

  test('credits its upstream first, in a list, with the url pinned to a full commit id', () => {
    for (const folder of copies()) {
      const credits = creditsOf(folder);
      assert.ok(Array.isArray(credits) && credits.length > 0, `${folder}: credits is a list`);
      const first = credits[0] as Credit;
      assert.equal(typeof first.skill, 'string', `${folder}: the first credit names the skill`);
      assert.match(String(first.url), /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/blob\/[0-9a-f]{40}\/.+\/SKILL\.md$/, `${folder}: pinned to a commit`);
    }
  });

  const SUITE = `${SKILLS}stamped-tasks/stamp*.test.mjs`;

  test('the test command runs each copied script\'s test, but for the stamped-tasks suite, which a stamped task runs', () => {
    // A word of the command is a path or, in quotes, a glob node --test expands.
    const words = (JSON.parse(read('package.json')) as { scripts: { test: string } }).scripts.test.split(/\s+/).map((word) => word.replace(/^'(.*)'$/, '$1'));
    const runs = (path: string) => words.some((word) => word === path || matchesGlob(path, word));
    const tests = copies().flatMap((folder) => filesOf(folder).filter(isTest).map((file) => `${SKILLS}${folder}/${file}`));
    const suite = tests.filter((path) => matchesGlob(path, SUITE));
    assert.ok(suite.length >= 10, `stamped-tasks has its tests: ${suite.join(', ')}`);
    for (const path of tests) assert.equal(runs(path), !suite.includes(path), `npm test runs ${path}, unless the suite's task does`);
  });

  test('a task runs the stamped-tasks suite, and its stamp is of the copy and the task as they stand', () => {
    const task = (JSON.parse(read('stamp.config.json')) as { tasks: Record<string, unknown> }).tasks['stamped-tasks-tests'];
    // Upstream's task, less its tools: no workflow here writes the stamp, and a session's Node and
    // git differ from the runner's, so the stamp a session writes would read stale in the gate.
    assert.deepEqual(task, { run: `node --test ${SUITE}`, inputs: [`${SKILLS}stamped-tasks/**`] });
    const stamp = JSON.parse(read('.stamps/stamped-tasks-tests.json')) as { enforced?: boolean };
    assert.equal(stamp.enforced, true, 'the stamp is from an enforced run');
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('STAMP_')));
    const check = spawnSync(process.execPath, [fileURLToPath(new URL(`${SKILLS}stamped-tasks/stamp.mjs`, root)), 'check', 'stamped-tasks-tests'], { cwd: fileURLToPath(root), env, encoding: 'utf8' });
    assert.equal(check.status, 0, `the copy or the task changed since the stamp: run \`node .claude/skills/stamped-tasks/stamp.mjs run --write stamped-tasks-tests\` on Linux where it can enforce, and commit the stamp\n${check.stdout}${check.stderr}`);
    assert.match(check.stdout, /^fresh\s+stamped-tasks-tests/m, 'fresh from .stamps, not only on this machine');
  });

  test('nothing names the skill the copy was before upstream renamed it, or its property test\'s task', () => {
    const old = ['stamped', 'tests'].join('-');
    const files = execFileSync('git', ['ls-files'], { cwd: fileURLToPath(root), encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.deepEqual(files.filter((file) => file.includes(old)), [], 'no tracked path names it');
    const grep = spawnSync('git', ['grep', '-n', '-I', '-F', old], { cwd: fileURLToPath(root), encoding: 'utf8' });
    assert.equal(grep.status, 1, `no tracked file names it, where git grep exits 1 for no match:\n${grep.stdout}${grep.stderr}`);
  });

  test('no stamped task keeps the untraceable key, which the copy refuses', () => {
    const tasks = (JSON.parse(read('stamp.config.json')) as { tasks: Record<string, Record<string, unknown>> }).tasks;
    for (const [name, task] of Object.entries(tasks)) assert.ok(!('untraceable' in task), name);
    const list = spawnSync(process.execPath, [fileURLToPath(new URL(`${SKILLS}stamped-tasks/stamp.mjs`, root)), 'list'], { cwd: fileURLToPath(root), encoding: 'utf8' });
    assert.equal(list.status, 0, `the copy reads stamp.config.json\n${list.stdout}${list.stderr}`);
  });

  test('the stamped-tasks closing section names the script, its tests and the workflow there is not', () => {
    const closing = closingOf('stamped-tasks');
    for (const value of ['**Script:** `.claude/skills/stamped-tasks/stamp.mjs`', '**Test:** the stamped task `stamped-tasks-tests`', '`npm test` leaves the `stamp*.test.mjs` files out', '**Workflow:** none', '`stamp run --write`']) assert.ok(closing.includes(value), value);
  });

  test('lint leaves a copy with a script alone, so it stays the same as upstream', () => {
    const ignores = (eslintConfig as { ignores?: string[] }[]).flatMap((entry) => (Object.keys(entry).length === 1 ? entry.ignores ?? [] : []));
    const withScript = copies().filter((folder) => filesOf(folder).some(isScript));
    assert.ok(withScript.includes('stamped-tasks'), 'stamped-tasks has its script');
    for (const folder of withScript) assert.ok(ignores.includes(`${SKILLS}${folder}/**`), `eslint ignores ${SKILLS}${folder}/**`);
  });

  test('pr-description says in "Running it here" what a body in this repo is held to', () => {
    const parts = read(`${SKILLS}pr-description/SKILL.md`).split('\n## Running it here\n');
    assert.equal(parts.length, 2, 'one "Running it here" section');
    const closing = parts[1] ?? '';
    assert.doesNotMatch(closing, /Replace each line/, 'upstream\'s placeholder lines are filled in');
    for (const value of ['.github/pull_request_template.md', 'The owner', 'governor\'s review', 'this public repo', 'design records', '`type: prd`', 'docs/constraints/', 'npm run gate', 'scripts/conformance.mjs', 'https://raw.githack.com/t-d-d/gh-governor/<branch>/docs/pages/<page>.html']) {
      assert.ok(closing.includes(value), value);
    }
    assert.ok(closing.replace(/\s+/g, ' ').includes('`pre-push` sends a session here: step 4 for an open pull request, step 5 for a new one'), 'both steps of pre-push that send a session here are named');
  });

  /** A copy's closing section, which is the part this repo writes, with each line wrap read as a space. */
  const closingOf = (folder: string) => {
    const parts = read(`${SKILLS}${folder}/SKILL.md`).split('\n## Running it here\n');
    assert.equal(parts.length, 2, `${folder}: one "Running it here" section`);
    const closing = parts[1] ?? '';
    assert.doesNotMatch(closing, /Replace each line/, `${folder}: upstream's placeholder lines are filled in`);
    return closing.replace(/\s+/g, ' ');
  };

  test('constraints says in "Running it here" what counts as code and what a change to a rule takes', () => {
    const closing = closingOf('constraints');
    for (const value of ['**Code:** config, the stack', 'the workflows', 'the Dockerfile', '`package.json`', '`.claude/rules/constraints.md`', '**Changing a constraint:**', 'an issue the owner agrees to', 'History line']) assert.ok(closing.includes(value), value);
  });

  test('constraints builds its index from the repo root, wherever the session starts', (t) => {
    const command = /^!`(.+)`$/m.exec(read(`${SKILLS}constraints/SKILL.md`))?.[1] ?? '';
    const elsewhere = mkdtempSync(join(tmpdir(), 'index-'));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    const out = execFileSync('bash', ['-c', command], { cwd: elsewhere, env: { PATH: process.env.PATH, CLAUDE_SKILL_DIR: fileURLToPath(new URL(`${SKILLS}constraints`, root)) }, encoding: 'utf8' });
    const files = readdirSync(new URL('docs/constraints/', root)).filter((file) => file.endsWith('.md') && file !== 'README.md');
    assert.deepEqual(out.trim().split('\n').map((line) => line.split(':Relevance:')[0]), files.sort().map((file) => `docs/constraints/${file}`));
  });

  test('pre-push says in "Running it here" what a push in this repo runs and waits for', () => {
    const closing = closingOf('pre-push');
    for (const value of ['**Checks:** `npm run gate`', 'A docs-only change still runs `npm run scan`', '**Written rules:**', '`docs/constraints/`', 'The `constraints` skill', 'History line', '**Pull request check:** `gate`. It runs on a draft too', 'Governor\'s own check comes only once the pull request is ready', '**Who merges:** The owner, or governor\'s review', '**Draft and ready:** `github-tooling` gives the two calls', 'A draft gets no review and no conflict message from governor, so set ready, before the turn ends, a pull request you set to draft, as step 4 says', 'Report a draft you left alone in a comment on the pull request (`github-tooling` gives the call), unless your last comment already says so', '**More:** No run starts on a branch here']) assert.ok(closing.includes(value), value);
  });

  test('github-tooling gives the calls that pre-push needs on an open pull request, and the edit call for an issue', () => {
    assert.match((read(`${SKILLS}pre-push/SKILL.md`).split('\n## Running it here\n')[0] ?? '').replace(/\s+/g, ' '), /\*\*Draft:\*\* if the pull request is already open and ready, set it to draft\./, 'upstream still has the step');
    assert.match((read(`${SKILLS}pre-push/SKILL.md`).split('\n## Running it here\n')[0] ?? '').replace(/\s+/g, ' '), /where the pull request check runs on a draft, once that check is green too/, 'upstream still waits for a check that runs on a draft');
    assert.match((read(`${SKILLS}pre-push/SKILL.md`).split('\n## Running it here\n')[0] ?? '').replace(/\s+/g, ' '), /\*\*Ready:\*\* if this session set the pull request to draft, in this run of the step or an earlier one, and has not set it back to ready since, set it back to ready\./, 'upstream still sets back to ready only a pull request this session left in draft');
    assert.match((read(`${SKILLS}pre-push/SKILL.md`).split('\n## Running it here\n')[0] ?? '').replace(/\s+/g, ' '), /Say it where § Running it here says, and in your reply\./, 'upstream still sends the notice of a draft left alone to the closing section');
    assert.match((read(`${SKILLS}pre-push/SKILL.md`).split('\n## Running it here\n')[0] ?? '').replace(/\s+/g, ' '), /\*\*Description:\*\* if the pull request is open, run the `pr-description` skill over the final diff and update its title and body/, 'upstream still rewrites an open pull request\'s description');
    const tooling = read(`${SKILLS}github-tooling/SKILL.md`);
    for (const row of ['| `gh pr ready <n> --undo` | `gh api -X POST repos/{owner}/{repo}/pulls/<n>/ccr/convert_to_draft` |', '| `gh pr ready <n>` | `gh api -X POST repos/{owner}/{repo}/pulls/<n>/ccr/ready_for_review` |', '| `gh pr edit <n>` | `gh api -X PATCH repos/{owner}/{repo}/pulls/<n> -f title=... -F body=@<file>` |', '| `gh issue edit <n>` | `gh api -X PATCH repos/{owner}/{repo}/issues/<n> -f title=... -F body=@<file>` |', '| `gh issue comment <n>` | `gh api repos/{owner}/{repo}/issues/<n>/comments -f body=...` |']) assert.ok(tooling.split('\n').includes(row), row);
    assert.ok(closingOf('pre-push').includes('**Draft and ready:** `github-tooling` gives the two calls'), 'the closing section points there');
  });

  test('says in its front matter what to read before editing it', () => {
    for (const folder of copies()) {
      const front = /^---\n([\s\S]*?)\n---\n/.exec(read(`${SKILLS}${folder}/SKILL.md`))?.[1] ?? '';
      assert.match(front, /^ {2}# A copy\. Before editing it, read https:\/\/github\.com\/t-d-d\/skills\/blob\/main\/skills\/vendor-skills\/SKILL\.md$/m, folder);
    }
  });
});
