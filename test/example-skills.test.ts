/**
 * The skills a session runs inside a loop (examples/skills/): one folder per
 * skill, each with a `SKILL.md` written for any repo and a README an agent
 * reads, and no `entry.json`, since governor never starts a skill. This repo
 * runs the examples it publishes: its own `.claude/skills/<skill>/SKILL.md`
 * keeps its front matter, pulls the example's body in with a command when the
 * skill loads, and gives this repo's own "Running it here". So the example
 * and this repo's skill cannot drift, and the examples join the paths only
 * the owner merges.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { humanOnlyHits } from '../dispatch/checklist.mjs';
import { readConfig } from '../dispatch/repo-config.mjs';

const SKILLS = 'examples/skills/';
const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const isDir = (path: string) => statSync(new URL(path, root)).isDirectory();
const folders = existsSync(new URL(SKILLS, root))
  ? readdirSync(new URL(SKILLS, root)).filter((name) => isDir(`${SKILLS}${name}`)).sort()
  : [];

const HEADINGS = ['What it does', 'When a session runs it', 'What it needs', 'Fitting it to a repo'];

/** The front matter between the opening `---` lines, or undefined. */
const frontOf = (text: string) => /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];

/** The command a skill runs when it loads: the text of a line that is `!` and a backquoted command. */
const commandsOf = (text: string) => [...text.matchAll(/^!`(.+)`$/gm)].map((m) => m[1] ?? '');

describe('examples/skills/', () => {
  test('holds the fetch-ticket skill', () => {
    assert.ok(folders.includes('fetch-ticket'), `folders: ${folders.join(', ')}`);
  });

  test('every folder holds a README of at most 60 lines with the four headings, a SKILL.md, and no entry.json', () => {
    for (const folder of folders) {
      assert.deepEqual(readdirSync(new URL(`${SKILLS}${folder}`, root)).sort(), ['README.md', 'SKILL.md'], folder);
      const readme = read(`${SKILLS}${folder}/README.md`);
      const lines = readme.trimEnd().split('\n').length;
      assert.ok(lines <= 60, `${folder}/README.md has ${lines} lines`);
      const headings = [...readme.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
      assert.deepEqual(headings, HEADINGS, `${folder}: the README's headings`);
    }
  });

  test('every SKILL.md carries its folder\'s name, one "Running it here" section, and no issue number', () => {
    for (const folder of folders) {
      const text = read(`${SKILLS}${folder}/SKILL.md`);
      const front = frontOf(text);
      assert.ok(front, `${folder}: opens with front matter`);
      assert.match(front, new RegExp(`^name: ${folder}$`, 'm'), `${folder}: named for its folder`);
      assert.match(front, /^description: .+/m, `${folder}: has a description`);
      assert.equal(text.match(/^## Running it here$/gm)?.length, 1, `${folder}: one "Running it here" section`);
      assert.doesNotMatch(text, /#[0-9]/, `${folder}: an issue number here would be another repo's`);
    }
  });

  test('setup.md names every skill folder', () => {
    const setup = read('examples/setup.md');
    assert.match(setup, /^## Add one skill$/m);
    for (const folder of folders) assert.ok(setup.includes(`(skills/${folder}/README.md)`), `setup.md links ${folder}`);
  });

  test('the ticket workflow\'s README links the fetch-ticket skill', () => {
    const readme = read('examples/loops/ticket-workflow/README.md');
    assert.ok(readme.includes('(../../skills/fetch-ticket/README.md)'), 'links the skill\'s README');
  });

  test('no skill or loop prompt tells a session to read or write a `Blocked by:` line in an issue body', () => {
    // Pickup reads a ticket's blockers from its native blocked-by links alone,
    // so a body line is a second record that can disagree with them.
    const dirs = ['.claude/skills/', SKILLS, 'examples/loops/'];
    for (const dir of dirs) {
      for (const name of readdirSync(new URL(dir, root))) {
        for (const file of ['SKILL.md', 'prompt.md']) {
          const path = `${dir}${name}/${file}`;
          if (!existsSync(new URL(path, root))) continue;
          assert.doesNotMatch(read(path), /blocked by:/i, path);
        }
      }
    }
  });

  test('fetch-ticket still checks the blockers through the issue\'s dependencies', () => {
    assert.match(read(`${SKILLS}fetch-ticket/SKILL.md`), /dependencies\/blocked_by/);
  });

  test('fetch-ticket counts a blocker the dependencies list hides, by the issue\'s dependency summary', () => {
    // GitHub leaves a blocker the caller cannot see out of the `blocked_by`
    // rows, but the summary on the issue still counts it, as pickup reads it.
    assert.match(read(`${SKILLS}fetch-ticket/SKILL.md`), /issue_dependencies_summary/);
  });

  test('the ticket workflow\'s README says a ticket\'s body carries no `Blocked by:` line', () => {
    assert.match(read('examples/loops/ticket-workflow/README.md'), /body carries no `Blocked by:` line/);
  });

  test('this repo\'s humanOnly list covers the examples\' skills', () => {
    const got = readConfig(read('.github/governor.json'));
    assert.ok(got.ok, JSON.stringify(got));
    const humanOnly = got.config.review?.humanOnly ?? [];
    assert.equal(humanOnlyHits([{ filename: 'examples/skills/fetch-ticket/SKILL.md', status: 'modified' }], humanOnly).length, 1);
  });
});

describe('this repo\'s fetch-ticket runs the example', () => {
  const OWN = '.claude/skills/fetch-ticket/SKILL.md';
  const EXAMPLE = `${SKILLS}fetch-ticket/SKILL.md`;
  const own = () => read(OWN);

  test('pulls the example in with one command, allows it, and says what to do if it did not run', () => {
    const text = own();
    const commands = commandsOf(text);
    assert.equal(commands.length, 1, 'one command');
    assert.ok(commands[0]?.includes(EXAMPLE), `the command reads ${EXAMPLE}`);
    // Only the exact command: a rule such as `Bash(awk *)` would let any awk
    // run unprompted while the skill is loaded, and awk can start a shell.
    const allowed = /^allowed-tools: (.+)$/m.exec(frontOf(text) ?? '')?.[1] ?? '';
    assert.equal(allowed, `Bash(${commands[0]})`, 'allows the exact command and nothing else');
    assert.match(text, /the command did not run/);
    assert.match(text, /\$ARGUMENTS/, 'the wrapper takes the argument');
    assert.equal(text.match(/^## Running it here$/gm)?.length, 1, 'gives this repo\'s own "Running it here"');
  });

  test('run from the repo root, the command prints each numbered step of the example, and neither its front matter nor its "Running it here"', () => {
    const command = commandsOf(own())[0] ?? '';
    const out = execFileSync('bash', ['-c', command], { cwd: fileURLToPath(root), encoding: 'utf8' });
    const example = read(EXAMPLE);
    const steps = [...example.matchAll(/^\d+\. .+$/gm)].map((m) => m[0]);
    assert.ok(steps.length >= 6, `the example has its steps: ${steps.length}`);
    let at = -1;
    for (const step of steps) {
      const next = out.indexOf(step);
      assert.ok(next > at, `prints, in order: ${step}`);
      at = next;
    }
    assert.doesNotMatch(out, /^---$/m, 'no front matter fence');
    assert.doesNotMatch(out, /^(name|description|argument-hint):/m, 'no front matter');
    assert.doesNotMatch(out, /Running it here\n/, 'no "Running it here" section');
  });
});
