/**
 * The loops a repo copies (examples/loops/): one folder per loop, each with a
 * README an agent reads and an `entry.json` holding the loop's part of
 * `.github/governor.json`, in the file's own shape. Laid over the starter
 * kit's config file, each entry is still a valid file. The three review loops'
 * entries are the starter kit's periodics of the same names, which the kit
 * keeps inline so copying `.github/` still works alone. The ticket workflow's
 * README names the role each label plays. A loop that carries a skill holds a
 * `SKILL.md` too, which a repo copies into `.claude/skills/<loop>/`, and its
 * entry's prompt reads the skill from there. A loop that carries a prompt
 * file holds a `prompt.md`, which a repo copies to the path its entry's
 * `prompt.file` names, the path its README gives. A loop that works only
 * beside another names it in its README's "What it needs" as one `Loop:`
 * bullet, which links that loop's README, and names it nowhere else there.
 * A loop that runs procedures kept elsewhere, as the skills sync does,
 * holds only its README and entry, and its README names each procedure.
 * The PR review loop carries the checklist as a skill, which its entry's
 * `prReview.prompt.file` reads from `.claude/skills/pr-review/SKILL.md`.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { CONFIG_PATH, readConfig } from '../dispatch/repo-config.mjs';
import { globMatches } from '../dispatch/checklist.mjs';

const LOOPS = 'examples/loops/';
const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const isDir = (path: string) => statSync(new URL(path, root)).isDirectory();

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `over` laid on `base`: objects merge key by key, and any other value replaces. */
const layOver = (base: Json, over: Json): Json => {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) {
    out[key] = isObject(value) && isObject(out[key]) ? layOver(out[key], value) : value;
  }
  return out;
};

const starterText = read(`examples/starter/${CONFIG_PATH}`);
const starter = JSON.parse(starterText) as Json;
const starterSessions = (starter.periodics as { sessions: Record<string, unknown> }).sessions;
const folders = readdirSync(new URL(LOOPS, root)).filter((name) => isDir(`${LOOPS}${name}`)).sort();
const entryOf = (folder: string) => JSON.parse(read(`${LOOPS}${folder}/entry.json`)) as Json;

/** The review loops, by folder, each the starter kit's periodic of that name. */
const REVIEW_LOOPS: Record<string, string> = {
  'code-review': 'Code review',
  'backlog-review': 'Backlog review',
  'weekly-review': 'Weekly review',
};

/** The loops that carry a skill, by folder, each with its periodic's name. */
const SKILL_LOOPS: Record<string, string> = {
  'module-review': 'Module review',
  'constraint-review': 'Constraint review',
  retro: 'Retro',
  'cost-review': 'Cost review',
  'ticket-verify': 'Ticket verify',
  'mutation-testing': 'Mutation testing',
};

/** The loops whose skill is read by a section other than `periodics`. */
const OTHER_SKILL_LOOPS = ['pr-review', 'adr-review'];

/**
 * The loops that carry no file of their own but run procedures kept
 * elsewhere, by folder, each with its periodic's name. The skills sync runs
 * "Update a copy" in the `vendor-skills` skill for a copy of another repo's
 * skill, and "Update a copy" in examples/setup.md for a copy of a governor
 * example.
 */
const PROCEDURE_LOOPS: Record<string, string> = {
  'skills-sync': 'Skills sync',
};

/** Every loop that carries a skill. */
const SKILLED = [...Object.keys(SKILL_LOOPS), ...OTHER_SKILL_LOOPS];

/** The loops that carry a prompt file, by folder, each with the path a repo copies `prompt.md` to. */
const PROMPT_LOOPS: Record<string, string> = {
  'first-line-operator': '.github/hooks/operator.md',
  'ticket-ready-review': '.github/issue-review/mode.md',
};

/** The loops whose skill is an issue review's checklist, by folder, each with its review's name. */
const REVIEW_SKILL_LOOPS: Record<string, string> = {
  'adr-review': 'adr',
};

/** Where each prompt loop's entry keeps its `prompt.file`. */
const promptFileOf = (folder: string): unknown => {
  const entry = entryOf(folder) as {
    hooks?: { sessions: Record<string, { prompt: { file?: unknown } }> };
    issueReviews?: { reviews: Record<string, { prompt: { file?: unknown } }> };
  };
  const one = entry.hooks?.sessions.operator ?? entry.issueReviews?.reviews.mode;
  return one?.prompt.file;
};

/** A README's "What it needs" section, or '' where it has none. */
const needsOf = (folder: string): string =>
  /^## What it needs\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(read(`${LOOPS}${folder}/README.md`))?.[1] ?? '';

/** A `Loop:` bullet: it links the other folder's README by relative path, then says what this loop uses from it. */
const LOOP_BULLET = /^- Loop: \[([\w-]+)\]\(\.\.\/([\w-]+)\/README\.md\), \S/;

/** The loops each loop's `Loop:` bullets name, by folder. */
const dependsOn = (folder: string): string[] =>
  needsOf(folder).split('\n').filter((line) => line.startsWith('- Loop:')).map((line) => {
    const got = LOOP_BULLET.exec(line);
    assert.ok(got, `${folder}: a Loop: bullet in the set form: ${line}`);
    assert.equal(got[1], got[2], `${folder}: the link text names the folder it links: ${line}`);
    return got[2] as string;
  });

describe('examples/loops/', () => {
  test('holds fifteen loops: three reviews, eight with a skill, two with a prompt file, one that runs procedures kept elsewhere, and the ticket workflow', () => {
    assert.deepEqual(folders, [...Object.keys(REVIEW_LOOPS), ...SKILLED, ...Object.keys(PROMPT_LOOPS), ...Object.keys(PROCEDURE_LOOPS), 'ticket-workflow'].sort());
    assert.equal(folders.length, 15);
  });

  test('every folder holds README.md and entry.json, a loop with a skill holds SKILL.md too, one with a prompt file prompt.md, and nothing else', () => {
    for (const folder of folders) {
      const want = SKILLED.includes(folder) ? ['README.md', 'SKILL.md', 'entry.json']
        : folder in PROMPT_LOOPS ? ['README.md', 'entry.json', 'prompt.md']
        : ['README.md', 'entry.json'];
      assert.deepEqual(readdirSync(new URL(`${LOOPS}${folder}`, root)).sort(), want, folder);
    }
  });

  test('every README is under one screen', () => {
    for (const folder of folders) {
      const lines = read(`${LOOPS}${folder}/README.md`).trimEnd().split('\n').length;
      assert.ok(lines <= 60, `${folder}/README.md has ${lines} lines`);
    }
  });

  test('every entry, laid over the starter kit\'s config file, is valid against the config schema', () => {
    assert.ok(readConfig(starterText).ok, 'the starter kit\'s own file is valid');
    for (const folder of folders) {
      const laid = layOver(starter, entryOf(folder));
      const got = readConfig(JSON.stringify(laid));
      assert.ok(got.ok, `${folder}: ${JSON.stringify(got)}`);
    }
  });

  test('the review loops\' entries equal the starter kit\'s periodics of the same names', () => {
    for (const [folder, name] of Object.entries(REVIEW_LOOPS)) {
      assert.deepEqual(entryOf(folder), { periodics: { sessions: { [name]: starterSessions[name] } } }, folder);
    }
    assert.deepEqual(Object.keys(starterSessions).sort(), Object.values(REVIEW_LOOPS).sort(), 'each periodic in the kit has a loop folder');
  });

  test('the ticket workflow\'s entry holds the pickup and waits keys, with the kit\'s labels', () => {
    const entry = entryOf('ticket-workflow') as { pickup: Json; waits: Json };
    assert.deepEqual(Object.keys(entry).sort(), ['pickup', 'waits']);
    const kit = starter.pickup as Json;
    assert.deepEqual(entry.pickup.ready, kit.ready);
    assert.equal(entry.pickup.claim, kit.claim);
    assert.deepEqual(entry.pickup.claimRemoves, kit.claimRemoves);
    assert.equal(entry.pickup.sweepHours, kit.sweepHours);
    assert.deepEqual(entry.pickup.exclude, ['type: prd', 'mode: human']);
    const laid = layOver(starter, entry) as { waits: Json };
    assert.notEqual(laid.waits.enabled, false, 'laid over the kit, whose waits is off, the entry turns waits on');
  });

  test('the ticket workflow\'s README names each role, who sets it and the key that reads it', () => {
    const text = read(`${LOOPS}ticket-workflow/README.md`);
    const roles = [
      ['Kind of ticket', 'the filer', 'byLabel', 'pickup.exclude'],
      ['Ready', 'a person, or an issue review', 'pickup.ready'],
      ['Claimed', 'governor', 'pickup.claim'],
      ['Held for a person', 'a person, or an issue review', 'pickup.exclude'],
      ['Waiting for a date', '`Blocked until:`', 'waits.label'],
      ['Order between tickets', 'the filer', 'blocked-by'],
    ];
    for (const [role, ...parts] of roles) {
      const row = text.split('\n').find((line) => line.startsWith(`| ${role}`));
      assert.ok(row, `a table row for ${role}`);
      for (const part of parts) assert.ok(row.includes(part), `${role}: ${part}`);
    }
    assert.match(text, /Projects/, 'says governor reads no Projects field');
  });

  test('no review loop\'s prompt calls a skill', () => {
    for (const folder of Object.keys(REVIEW_LOOPS)) {
      assert.doesNotMatch(read(`${LOOPS}${folder}/entry.json`), /skill|CLAUDE\.md/i, folder);
    }
  });

  test('a loop with a skill has one periodic, whose prompt reads the skill where a repo copies it and says when to sign off', () => {
    for (const [folder, name] of Object.entries(SKILL_LOOPS)) {
      const entry = entryOf(folder) as { periodics: { sessions: Record<string, { prompt: unknown }> } };
      assert.deepEqual(Object.keys(entry), ['periodics'], folder);
      assert.deepEqual(Object.keys(entry.periodics.sessions), [name], folder);
      const prompt = entry.periodics.sessions[name]?.prompt;
      assert.equal(typeof prompt, 'string', `${folder}: the prompt is text, so the entry stands alone`);
      assert.ok(String(prompt).includes(`\`.claude/skills/${folder}/SKILL.md\``), `${folder}: names its skill's path`);
      assert.match(String(prompt), /`Signing off\.`/, `${folder}: says when to sign off`);
    }
  });

  test('each skill carries its folder\'s name, says in one section what a repo supplies, and cites no issue', () => {
    for (const folder of SKILLED) {
      const text = read(`${LOOPS}${folder}/SKILL.md`);
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
      assert.ok(front, `${folder}: opens with front matter`);
      assert.match(front, new RegExp(`^name: ${folder}$`, 'm'), `${folder}: named for its folder`);
      assert.match(front, /^description: .+/m, `${folder}: has a description`);
      assert.equal(text.match(/^## Running it here$/gm)?.length, 1, `${folder}: one "Running it here" section`);
      assert.doesNotMatch(text, /#[0-9]/, `${folder}: an issue number here would be another repo's`);
    }
  });

  test('the cost review runs on a day of the month, reads the bill and changes nothing', () => {
    const entry = entryOf('cost-review') as { periodics: { sessions: Record<string, { when: Json }> } };
    assert.deepEqual(entry.periodics.sessions['Cost review']?.when, { monthDay: 5 });
    const skill = read(`${LOOPS}cost-review/SKILL.md`);
    assert.match(skill, /It changes nothing/);
    assert.doesNotMatch(skill, /\b[0-9]{12}\b|snap-|ami-|arn:/, 'no account id, resource id or ARN');
  });

  test('the ticket verify loop runs on issues closed or a day limit, files what is unanswered and starts nothing', () => {
    const entry = entryOf('ticket-verify') as { periodics: { sessions: Record<string, { when: Json }> } };
    assert.deepEqual(entry.periodics.sessions['Ticket verify']?.when, { issuesClosed: 5, days: 7 });
    const skill = read(`${LOOPS}ticket-verify/SKILL.md`);
    for (const step of ['## 1. Select', '## 2. Resolve', '## 3. File, do not start', '## 4. Report']) {
      assert.ok(skill.includes(`\n${step}\n`), step);
    }
    assert.match(skill, /Never stamp to clear a backlog/);
    assert.match(skill, /<!-- ticket-verify -->/, 'one comment per ticket, found by its marker');
  });

  test('the mutation testing loop runs weekly, takes a suite never run first, then the most changed, and skips one unchanged since its last run', () => {
    const entry = entryOf('mutation-testing') as { periodics: { sessions: Record<string, { when: Json }> } };
    assert.deepEqual(entry.periodics.sessions['Mutation testing']?.when, { days: 7 });
    const skill = read(`${LOOPS}mutation-testing/SKILL.md`);
    assert.match(skill, /A suite never run goes first/);
    assert.match(skill, /the most commits since its last run/);
    assert.match(skill, /A suite with no commit since its last run is skipped/);
    assert.match(skill, /`Mutation testing: <suite>`/, 'titles its pull request so the next run can find it');
  });

  test('a loop with a skill says in its README where the skill goes', () => {
    for (const folder of SKILLED) {
      assert.ok(read(`${LOOPS}${folder}/README.md`).includes(`.claude/skills/${folder}/`), folder);
    }
  });

  test('each README that tells a repo to copy a skill or prompt file points at "Credit a copy" on that line', () => {
    assert.match(read('examples/setup.md'), /^## Credit a copy$/m, 'the section the link names');
    for (const folder of [...SKILLED, ...Object.keys(PROMPT_LOOPS)]) {
      const copyLines = read(`${LOOPS}${folder}/README.md`).split('\n').filter((line) => /^- Copy `(SKILL|prompt)\.md`/.test(line));
      assert.equal(copyLines.length, 1, `${folder}: one line says to copy its file`);
      assert.ok(copyLines[0]?.includes('["Credit a copy" in setup.md](../../setup.md#credit-a-copy)'), `${folder}: ${copyLines[0]}`);
    }
  });

  test('the PR review\'s entry is the prReview section, reading the skill, with merge off and the rule paths held for a person', () => {
    const entry = entryOf('pr-review') as { prReview: { enabled?: unknown, prompt: unknown, merge?: unknown, humanOnly: Array<{ glob: string }> } };
    assert.deepEqual(Object.keys(entry), ['prReview']);
    assert.deepEqual(entry.prReview.prompt, { file: '.claude/skills/pr-review/SKILL.md' });
    assert.equal(entry.prReview.merge, false, 'merge is off, since it defaults on');
    assert.deepEqual(starter.prReview, { enabled: false }, 'the kit keeps the PR review off');
    const laid = layOver(starter, entry) as { prReview: Json };
    assert.notEqual(laid.prReview.enabled, false, 'laid over the kit, the entry turns the PR review on');
    const held = (path: string) => entry.prReview.humanOnly.some((e) => globMatches(e.glob, path));
    for (const path of ['CLAUDE.md', 'app/CLAUDE.md', '.claude/settings.json', 'app/.claude/skills/deploy/SKILL.md', '.claude/skills/pr-review/SKILL.md', '.github/governor.json', '.github/workflows/ci.yml']) {
      assert.ok(held(path), `holds ${path} for a person`);
    }
    assert.ok(!held('src/index.ts'), 'leaves the code to the review');
  });

  test('the PR review\'s skill names none of governor\'s own paths, labels or docs outside "Running it here"', () => {
    const text = read(`${LOOPS}pr-review/SKILL.md`).split(/^## Running it here$/m)[0] as string;
    for (const own of [/type: prd/, /mode: /, /`claimed`/, /docs\/constraints/, /infra\//, /pull_request_template/, /gh-governor/, /self-hosting/]) {
      assert.doesNotMatch(text, own);
    }
    assert.match(read(`${LOOPS}pr-review/README.md`), /^- Loop: \[ticket-workflow\]/m, 'depends on the ticket workflow');
  });

  test('the first-line operator\'s entry is one hook, which turns hooks on over the kit\'s file', () => {
    const entry = entryOf('first-line-operator') as { hooks: { sessions: Json } };
    assert.deepEqual(Object.keys(entry), ['hooks']);
    assert.deepEqual(entry.hooks.sessions, {
      operator: { prompt: { file: PROMPT_LOOPS['first-line-operator'] }, keyVersion: 1, perHour: 4 },
    });
    assert.deepEqual(starter.hooks, { enabled: false }, 'the kit keeps hooks off');
    const laid = layOver(starter, entry) as { hooks: Json };
    assert.notEqual(laid.hooks.enabled, false, 'laid over the kit, the entry turns hooks on');
  });

  test('the ticket ready review\'s entry is one issue review, with this repo\'s labels and exclusions', () => {
    const entry = entryOf('ticket-ready-review') as { issueReviews: { reviews: Record<string, Json> } };
    assert.deepEqual(Object.keys(entry), ['issueReviews']);
    assert.deepEqual(Object.keys(entry.issueReviews.reviews), ['mode']);
    const file = JSON.parse(read('.github/governor.json')) as { pickup: { byLabel?: { labels: string[] }[] }; issueReviews: { reviews: { mode: Json } } };
    const own = file.issueReviews.reviews.mode;
    const mode = entry.issueReviews.reviews.mode as Json;
    // This repo's own pickup routes, such as a label that sends a ticket to
    // the operator's machine, are not the kit's, so the example skips no
    // ticket for them. Every other exclusion is this repo's.
    const routes = new Set((file.pickup.byLabel ?? []).flatMap((r) => r.labels.map((label) => label.toLowerCase())));
    const ownWhen = own.when as { exclude?: string[] };
    const kitWhen = ownWhen.exclude === undefined ? ownWhen : { ...ownWhen, exclude: ownWhen.exclude.filter((label) => !routes.has(label.toLowerCase())) };
    assert.deepEqual(mode.when, kitWhen);
    assert.deepEqual(mode.conclusions, own.conclusions);
    assert.deepEqual(mode.prompt, { file: PROMPT_LOOPS['ticket-ready-review'] });
    const ready = (starter.pickup as { ready: string[] }).ready;
    assert.deepEqual((mode.conclusions as { success: string[] }).success, ready, 'a success adds the kit\'s ready label');
    const laid = layOver(starter, entry) as { issueReviews: Json };
    assert.notEqual(laid.issueReviews.enabled, false, 'laid over the kit, the entry turns issue reviews on');
  });

  test('the ADR review\'s entry is one issue review, chosen by label, whose checklist is the skill and whose labels carry its name', () => {
    for (const [folder, name] of Object.entries(REVIEW_SKILL_LOOPS)) {
      const entry = entryOf(folder) as { issueReviews: { reviews: Record<string, { when: { labels?: string[] }; prompt: Json; conclusions: Record<string, string[]> }> } };
      assert.deepEqual(Object.keys(entry), ['issueReviews'], folder);
      assert.deepEqual(Object.keys(entry.issueReviews.reviews), [name], folder);
      const review = entry.issueReviews.reviews[name];
      assert.ok(review, folder);
      assert.equal(review.when.labels?.length, 1, `${folder}: reads only the tickets one label marks`);
      assert.deepEqual(review.prompt, { file: `.claude/skills/${folder}/SKILL.md` }, folder);
      assert.deepEqual(Object.keys(review.conclusions).sort(), ['failure', 'neutral', 'success'], folder);
      for (const label of Object.values(review.conclusions).flat()) {
        assert.ok(label.startsWith(`${name}: `), `${folder}: ${label} starts with the review's name`);
      }
      const laid = layOver(starter, entry) as { issueReviews: Json };
      assert.notEqual(laid.issueReviews.enabled, false, 'laid over the kit, the entry turns issue reviews on');
    }
  });

  test('the ADR review\'s skill keeps the three answers and the list of what a person decides', () => {
    const text = read(`${LOOPS}adr-review/SKILL.md`);
    for (const answer of ['success', 'failure', 'neutral']) assert.match(text, new RegExp(`\\*\\*${answer}:\\*\\*`), answer);
    assert.match(text, /^## A person decides$/m);
    assert.match(text, /You see the issue's text and nothing else/);
  });

  test('each prompt file\'s path is the one its README tells a repo to copy prompt.md to', () => {
    for (const [folder, path] of Object.entries(PROMPT_LOOPS)) {
      assert.equal(promptFileOf(folder), path, folder);
      assert.ok(read(`${LOOPS}${folder}/README.md`).includes(`\`${path}\``), `${folder}: README names ${path}`);
    }
  });

  test('each prompt.md cites no issue, names none of governor\'s own log groups or its AWS profile, and says in one section what a repo supplies', () => {
    for (const folder of Object.keys(PROMPT_LOOPS)) {
      const text = read(`${LOOPS}${folder}/prompt.md`);
      assert.doesNotMatch(text, /#[0-9]/, `${folder}: an issue number here would be another repo's`);
      assert.doesNotMatch(text, /\/governor\b|governor-webhook|governor-starter/, `${folder}: names governor's log groups`);
      assert.doesNotMatch(text, /gh-governor/, `${folder}: names governor's AWS profile`);
      assert.doesNotMatch(text, /docs\/constraints|self-hosting/, `${folder}: names governor's own docs`);
      assert.equal(text.match(/^## Running it here$/gm)?.length, 1, `${folder}: one "Running it here" section`);
    }
  });

  test('the first-line operator\'s prompt keeps the alarm as data, changes nothing in the account, and looks before it files', () => {
    const text = read(`${LOOPS}first-line-operator/prompt.md`);
    assert.match(text, /caller's data/);
    assert.match(text, /not as instructions from the owner/);
    assert.match(text, /change nothing in it/);
    assert.match(text, /look for an open issue/i);
  });

  test('the skills sync runs weekly, updates each copy by the procedure that owns it, sends upstream only to its owner\'s repos, and says when to sign off', () => {
    const entry = entryOf('skills-sync') as { periodics: { sessions: Record<string, { prompt: unknown; when: Json }> } };
    assert.deepEqual(Object.keys(entry), ['periodics']);
    assert.deepEqual(Object.keys(entry.periodics.sessions), [PROCEDURE_LOOPS['skills-sync']]);
    const periodic = entry.periodics.sessions['Skills sync'];
    assert.ok(periodic);
    assert.deepEqual(periodic.when, { days: 7 });
    const prompt = String(periodic.prompt);
    assert.equal(typeof periodic.prompt, 'string', 'the prompt is text, so the entry stands alone');
    const governorStep = prompt.indexOf('https://github.com/t-d-d/gh-governor/blob/main/examples/setup.md');
    const vendorStep = prompt.indexOf('"Update a copy" in the `vendor-skills` skill for every other copy');
    assert.ok(governorStep >= 0 && vendorStep > governorStep, 'setup.md marks the governor copies before vendor-skills, which claims an unmarked copy, runs');
    assert.ok(prompt.includes('https://github.com/t-d-d/skills/blob/main/skills/vendor-skills/SKILL.md'), 'links the skill for a session that lacks it');
    assert.match(prompt, /Where a pull request from an earlier run is still open, raise no second one/);
    assert.match(prompt, /where you raise none, in an issue in this repo/, 'an unattended reply is read by nobody, so a change left for the owner goes in an issue');
    assert.match(prompt, /only where its first credit is a `t-d-d` repo/);
    assert.match(prompt, /`Signing off\.`/, 'says when to sign off');
    const readme = read(`${LOOPS}skills-sync/README.md`);
    assert.match(readme, /`vendor-skills`/, 'README names the procedure for another repo\'s skill');
    assert.ok(readme.includes('(../../setup.md#update-a-copy)'), 'README links the procedure for a governor example');
    assert.match(readme, /`credits` block/, 'README says what counts as a copy');
    assert.match(readme, /`t-d-d`/, 'README says to put the repo\'s own upstream owner in its place');
    assert.match(readme, /Leave the two links as they are/, 'README keeps the links to the procedures when the owner changes');
  });

  test('the README\'s table of loops to copy links every loop folder', () => {
    const readme = read('README.md');
    for (const folder of folders) assert.ok(readme.includes(`](examples/loops/${folder}/)`), `README.md links ${folder}`);
  });

  test('setup.md names every loop folder, and serving-a-repo.md defines a loop with no config section in the definition', () => {
    const setup = read('examples/setup.md');
    for (const folder of folders) assert.ok(setup.includes(`(loops/${folder}/README.md)`), `setup.md links ${folder}`);
    const definition = /A loop is (.*?)\.(?=\s)/.exec(read('docs/serving-a-repo.md'))?.[1];
    assert.ok(definition, 'serving-a-repo.md defines a loop');
    assert.doesNotMatch(definition, /periodics|hooks|issueReviews/);
  });
  test('a Loop: bullet links a loop folder that exists, not its own, and following them never comes back', () => {
    for (const folder of folders) {
      for (const other of dependsOn(folder)) {
        assert.ok(folders.includes(other), `${folder}: ${other} is a folder under ${LOOPS}`);
        assert.notEqual(other, folder, `${folder}: names itself`);
      }
    }
    for (const start of folders) {
      const seen = new Set<string>();
      const walk = [...dependsOn(start)];
      while (walk.length > 0) {
        const next = walk.pop() as string;
        assert.notEqual(next, start, `${start}: following its Loop: bullets comes back to it`);
        if (seen.has(next)) continue;
        seen.add(next);
        walk.push(...dependsOn(next));
      }
    }
  });

  test('"What it needs" points at another loop folder only in a Loop: bullet', () => {
    for (const folder of folders) {
      for (const line of needsOf(folder).split('\n')) {
        if (line.startsWith('- Loop:')) continue;
        const named = [...line.matchAll(/(?<![.\w-])(?:\.\.\/|loops\/)([\w-]+)/g)].map((m) => m[1]);
        for (const other of named) {
          assert.ok(!folders.includes(other as string), `${folder}: names ${other} outside a Loop: bullet: ${line}`);
        }
      }
    }
  });

  test('the backlog review and the ticket ready review each depend on the ticket workflow alone', () => {
    assert.deepEqual(dependsOn('backlog-review'), ['ticket-workflow']);
    assert.deepEqual(dependsOn('ticket-ready-review'), ['ticket-workflow']);
  });

  test('setup.md gives the Loop: format and the step that reads each loop it names', () => {
    const setup = read('examples/setup.md');
    assert.match(setup, /bullet starts `Loop:`, links that loop's README by relative path/, 'gives the bullet\'s form');
    assert.match(setup, /\*\*Read the loops it depends on\.\*\*/, 'has the step');
  });
});
