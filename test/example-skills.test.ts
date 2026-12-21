/**
 * The skills a session runs whether or not a loop started it
 * (examples/skills/): one folder per skill, each a README an agent reads, and
 * no `entry.json`, since governor never starts a skill. The skill itself
 * lives in t-d-d/skills, and the README links it at a commit. This repo runs
 * the skill its example links: its own `.claude/skills/<skill>/SKILL.md` is a
 * copy credited to that same commit, with this repo's own "Running it here".
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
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

/** The commit a text links a skill's file at, in t-d-d/skills, or undefined. */
const pinOf = (text: string, skill: string) =>
  new RegExp(`https://github\\.com/t-d-d/skills/blob/([0-9a-f]{40})/skills/${skill}/SKILL\\.md`).exec(text)?.[1];

describe('examples/skills/', () => {
  test('holds the fetch-ticket skill', () => {
    assert.ok(folders.includes('fetch-ticket'), `folders: ${folders.join(', ')}`);
  });

  test('every folder holds a README alone, of at most 60 lines with the four headings, that links its skill in t-d-d/skills at a commit', () => {
    for (const folder of folders) {
      assert.deepEqual(readdirSync(new URL(`${SKILLS}${folder}`, root)).sort(), ['README.md'], folder);
      const readme = read(`${SKILLS}${folder}/README.md`);
      const lines = readme.trimEnd().split('\n').length;
      assert.ok(lines <= 60, `${folder}/README.md has ${lines} lines`);
      const headings = [...readme.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
      assert.deepEqual(headings, HEADINGS, `${folder}: the README's headings`);
      assert.ok(pinOf(readme, folder), `${folder}: links skills/${folder}/SKILL.md in t-d-d/skills at a full commit id`);
    }
  });

  test('every README points at "Credit a copy" on the line that says to copy the skill', () => {
    for (const folder of folders) {
      const copyLines = read(`${SKILLS}${folder}/README.md`).split('\n').filter((line) => line.startsWith('- Copy the skill '));
      assert.equal(copyLines.length, 1, `${folder}: one line says to copy the skill`);
      assert.ok(copyLines[0]?.includes('["Credit a copy" in setup.md](../../setup.md#credit-a-copy)'), `${folder}: ${copyLines[0]}`);
    }
  });

  test('setup.md names every skill folder, and sends a session to the link in its README', () => {
    const setup = read('examples/setup.md');
    assert.match(setup, /^## Add one skill$/m);
    for (const folder of folders) assert.ok(setup.includes(`(skills/${folder}/README.md)`), `setup.md links ${folder}`);
    const section = setup.split('## Add one skill')[1]?.split('\n## ')[0] ?? '';
    assert.match(section, /from the link its README gives/);
    // A copy this repo's own rule would accept carries the comment that sends an editor to the vendor-skills skill.
    assert.match(section, /comment line[^.]*https:\/\/github\.com\/t-d-d\/skills\/blob\/main\/skills\/vendor-skills\/SKILL\.md/);
  });

  test('setup.md says where a copy of fetch-ticket credited to this repo updates from', () => {
    const section = read('examples/setup.md').split('## Update a copy')[1] ?? '';
    assert.match(section, /fetch-ticket/);
    assert.match(section, /https:\/\/github\.com\/t-d-d\/skills\/blob\/[0-9a-f]{40}\/skills\/fetch-ticket\/SKILL\.md/);
    // The example changed here after the first copies were made: those changes come first, or the new pin hides them.
    assert.match(section, /fetch-ticket[^\n]*git diff <commit> [0-9a-f]{40} -- <path>/);
  });

  test('setup.md finds a copy credited to this repo when it updates copies, and leaves one credited to t-d-d/skills to vendor-skills', () => {
    const step = read('examples/setup.md').split('## Update a copy')[1]?.split('\n2. ')[0] ?? '';
    assert.ok(step.includes('github.com/t-d-d/gh-governor/blob/'), 'a copy of an example here');
    assert.ok(!step.includes('github.com/t-d-d/skills/blob/'), 'claims no copy of a skill that repo holds');
    assert.match(step, /any other repo[^.]*`vendor-skills`/, 'sends that copy to vendor-skills');
  });

  test('the ticket workflow\'s README links the fetch-ticket skill', () => {
    const readme = read('examples/loops/ticket-workflow/README.md');
    assert.ok(readme.includes('(../../skills/fetch-ticket/README.md)'), 'links the skill\'s README');
  });

  test('no skill or loop prompt tells a session to read or write a `Blocked by:` line in an issue body', () => {
    // Pickup reads a ticket's blockers from its native blocked-by links alone,
    // so a body line is a second record that can disagree with them.
    const dirs = ['.claude/skills/', 'examples/loops/'];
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

  test('the ticket workflow\'s README says a ticket\'s body carries no `Blocked by:` line', () => {
    assert.match(read('examples/loops/ticket-workflow/README.md'), /body carries no `Blocked by:` line/);
  });

  test('this repo\'s humanOnly list covers the examples\' skills', () => {
    const got = readConfig(read('.github/governor.json'));
    assert.ok(got.ok, JSON.stringify(got));
    const humanOnly = got.config.review?.humanOnly ?? [];
    const hits = humanOnlyHits([{ filename: 'examples/skills/fetch-ticket/README.md', status: 'modified' }], humanOnly);
    assert.equal(hits.length, 1);
    assert.doesNotMatch(JSON.stringify(hits), /pull in/, 'the reason no longer says this repo\'s skills pull the example in');
  });
});

describe('this repo\'s fetch-ticket is a copy of the skill its example links', () => {
  const OWN = '.claude/skills/fetch-ticket/SKILL.md';
  const own = () => read(OWN);

  test('is credited to the commit the example\'s README links', () => {
    const linked = pinOf(read(`${SKILLS}fetch-ticket/README.md`), 'fetch-ticket');
    assert.ok(linked, 'the README links the skill at a commit');
    assert.equal(pinOf(frontOf(own()) ?? '', 'fetch-ticket'), linked);
  });

  test('runs no command when it loads, and allows no tool', () => {
    assert.deepEqual(commandsOf(own()), []);
    assert.doesNotMatch(frontOf(own()) ?? '', /^allowed-tools:/m);
  });

  test('carries its numbered steps, and one "Running it here" with this repo\'s own values', () => {
    const text = own();
    const steps = [...text.matchAll(/^\d+\. .+$/gm)];
    assert.ok(steps.length >= 6, `the skill has its steps: ${steps.length}`);
    assert.equal(text.match(/^## Running it here$/gm)?.length, 1);
    const here = text.split('## Running it here')[1] ?? '';
    for (const value of ['`github-tooling` skill', '`mode: human`', '`Parent PRD: #N`', '`type: prd`', '`constraints` skill', '`docs/constraints/`']) {
      assert.ok(here.includes(value), `"Running it here" names ${value}`);
    }
    assert.doesNotMatch(here, /Replace each line/, 'the section is filled in, not upstream\'s template');
  });

  test('still checks the blockers through the issue\'s dependencies', () => {
    assert.match(own(), /dependencies\/blocked_by/);
  });

  test('counts a blocker the dependencies list hides, by the issue\'s dependency summary', () => {
    // GitHub leaves a blocker the caller cannot see out of the `blocked_by`
    // rows, but the summary on the issue still counts it, as pickup reads it.
    assert.match(own(), /issue_dependencies_summary/);
  });
});
