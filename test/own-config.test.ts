/**
 * This repo's own config file: governor picks up its `mode: afk` tickets,
 * acts on a ticket when its blocker closes, tells a PR's session when a
 * merge into main leaves the PR conflicted, tells the sessions of the merges
 * a Deploy run shipped or failed to ship, labels the tickets they close
 * `deployed: governor`, gives every session the session rules, and reviews
 * its pull requests with merge on. Governor merges only a `success`, which
 * this repo's checklist gives a change that simplifies the code and keeps
 * its behaviour, or one that corrects a behaviour nobody chose and gives
 * nothing up, and the owner merges the rest. A change to governor's own
 * rules waits for the owner on the human-only list. A pull request cannot
 * review itself either: the review runs the image deployed from main and
 * reads its checklist from main (CLAUDE.md, Branches and pull requests).
 * Its `mode` issue review readies a new ticket that is obvious, and labels
 * the rest as waiting for an edit or for a person
 * (.github/issue-review/mode.md). A ready ticket a repo admin labels
 * `needs: mac` starts on the Remote Control machine the operator maps the
 * `~mac` alias to for this repo (docs/serving-from-a-machine.md). The mode
 * review skips such a ticket, so a person readies each one. A weekly
 * periodic, the skills sync loop with its example's prompt, keeps this
 * repo's copied skills current each Wednesday (examples/loops/skills-sync/).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanOnlyHits } from '../dispatch/checklist.mjs';
import { readFileSync } from 'node:fs';
import { CONFIG_PATH, readConfig, resolveFiles, turnsOn } from '../dispatch/repo-config.mjs';
import { shippingLabelsOf, ticketLabelOf } from '../dispatch/labels.mjs';
import { blockIn, rulesFile } from '../dispatch/session-rules.mjs';

const own = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('this repo\'s config file is valid and turns pickup, unblocked, the conflicts check, sign-off, the session rules, deploy messages, deployed labels and the PR review on', () => {
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  // A hold label keeps a ticket out of pickup.
  assert.deepEqual(read.config.labels, { ready: ['mode: afk'], claim: 'claimed', claimRemoves: [], exclude: ['type: prd', 'mode: human'] });
  assert.equal(read.config.features.pickup, true);
  assert.equal(read.config.features.unblocked, true);
  assert.equal(read.config.features.conflicts, true);
  assert.equal(read.config.features.signOff, true);
  // Every session posts as the operator's login, so only a signed post or
  // body edit tells governor which session made it.
  assert.equal(read.config.features.sessionRules, true);
  assert.equal(read.config.features.prReview, true);
  // A green Deploy run tells each merge's session it shipped; with the
  // labels on, it also labels the tickets those merges close and tells
  // their spec owners and builders.
  assert.equal(read.config.features.deployMessages, true);
  assert.equal(read.config.features.deployedLabels, true);
});

test('this repo\'s CLAUDE.md carries the current session rules block, so the config check does not warn', () => {
  // Sessions a person starts read the rules only there.
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(rulesFile(read.config), 'CLAUDE.md');
  assert.equal(blockIn(own(rulesFile(read.config))), 'current');
});

test('this repo\'s deploy workflow carries the two marks its deploy messages and labels read', async () => {
  // Without them the switches above are on and nothing is ever heard: the
  // shipping job's name must end `· deployed: governor`, and the workflow
  // must declare a top-level TICKET_LABEL_PATHS, as a push-started deploy.
  const text = own('.github/workflows/deploy.yml');
  assert.deepEqual(ticketLabelOf(text), { paths: 'all', merge: true });
  assert.deepEqual(await shippingLabelsOf(text, async (file) => own(`.github/workflows/${file}`)), ['deployed: governor']);
});

test('this repo\'s review merges only what governor\'s checklist concludes success for, holds its own rules for the owner, forbids closing a PRD, and reads its checklist from a file here', async () => {
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  const review = read.config.review;
  assert.ok(review !== undefined);
  assert.equal(review.merge, true);
  // A merge nobody saw must not change these: each path waits for the owner.
  for (const path of ['CLAUDE.md', 'README.md', '.claude/skills/pr-review/SKILL.md', '.claude/settings.json', '.github/governor.json', '.github/workflows/gate.yml', '.github/actions/alarm-hook/action.yml', 'infra/governor.cfn.yml', 'docs/constraints/pr-review.md']) {
    assert.ok(humanOnlyHits([{ filename: path, status: 'modified' }], review.humanOnly).length === 1, `${path} is on the human-only list`);
  }
  for (const path of ['dispatch/review.mjs', 'docs/serving-a-repo.md', 'test/CLAUDE.md', 'examples/loops/retro/README.md']) {
    assert.deepEqual(humanOnlyHits([{ filename: path, status: 'modified' }], review.humanOnly), [], `${path} is not`);
  }
  assert.ok(review.humanOnly.every((e) => e.unless.length === 0), 'no label waives a path');
  assert.deepEqual(review.tickets.forbid, [{ labels: ['type: prd'], unless: [] }]);
  assert.deepEqual(review.checklist, { file: '.claude/skills/pr-review/SKILL.md' });
  const resolved = await resolveFiles(read.config, async (path) => own(path));
  assert.ok(resolved.ok, JSON.stringify(resolved));
  const checklist = resolved.config.review?.checklist ?? '';
  // Only two kinds of change merge with nobody looking: one that simplifies
  // the code and keeps its behaviour, and one that corrects a behaviour nobody chose.
  assert.match(checklist, /\*\*`success`\*\* is only for a pull request that meets every test and is one\s+of these two/);
  assert.match(checklist, /\*\*A simplification\.\*\* The description shows it simplifies the code and\s+changes no behaviour/);
  assert.match(checklist, /\*\*A correction\.\*\* All of these hold:/);
  // A correction is held to five conditions, and each one is in the checklist.
  for (const condition of [
    /The old behaviour was not a decision\./,
    /The new behaviour gives nothing up\./,
    /Nothing outside this repo is named as reading the old behaviour\./,
    /It changes nothing else: no new option, setting or feature\./,
    /The Verification table names a test that failed on the old behaviour\s+and passes now\./,
  ]) assert.match(checklist, condition);
  assert.match(checklist, /\*\*`neutral`\*\* is for a pull request that meets every test and is neither/);
  assert.doesNotMatch(checklist, /`pass`|`fail`|editable/);
  // Tests 1, 7 and 8 are decided in code, and a fail comment names them too.
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) assert.match(checklist, new RegExp(`^${n}\\. `, 'm'), `the checklist numbers test ${n}`);
});

test('this repo\'s checklist and the pr-review loop\'s README say how the review reads a second Verification table and a body with no table', () => {
  const checklist = own('.claude/skills/pr-review/SKILL.md');
  const five = /^5\. [\s\S]*?(?=^6\. )/m.exec(checklist)?.[0] ?? '';
  // The pr-description skill gives a second table, labelled "Beyond the issue", and no table to a PR that closes no issue.
  assert.match(five, /"Beyond the issue"/);
  assert.match(five, /answers no\s+criterion/);
  assert.match(five, /not\s+work the tickets did not ask for/);
  assert.match(five, /`Green at`[\s\S]*open\s+issue\s+that\s+will\s+run/);
  assert.match(five, /closes no\s+issue has no table/);
  assert.match(five, /says\s+`merge`, and passes/);
  const readme = own('examples/loops/pr-review/README.md');
  assert.match(readme, /"Beyond the issue"/);
  assert.match(readme, /closes no issue has no table/);
});

test('this repo\'s mode issue review readies a ticket only on a success, skips a ticket a person holds, and reads its checklist from a file here', async () => {
  // A success readies a ticket with no person reading it, so the review's
  // labels are held to pickup's.
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  assert.ok(turnsOn(read.config, 'issueReviews'));
  const reviews = read.config.issueReviews?.reviews ?? [];
  assert.deepEqual(reviews.map((r) => r.name), ['mode']);
  const [review] = reviews;
  assert.ok(review !== undefined);
  const { ready, claim, exclude } = read.config.labels;
  const lower = (labels: string[]) => labels.map((label) => label.toLowerCase()).sort();
  assert.deepEqual(lower(review.conclusions.success), lower(ready));
  // A ticket that waits says for whom, and neither label readies it.
  assert.deepEqual(review.conclusions.failure, ['mode: needs edit']);
  assert.deepEqual(review.conclusions.neutral, ['mode: needs a person']);
  // A claimed ticket is being built, and a hold label is a person's.
  for (const label of [claim, ...exclude]) assert.ok(lower(review.when.exclude ?? []).includes(label.toLowerCase()), `the review skips a ticket labelled ${label}`);
  // Only authors governor sets going by itself: the review's default.
  assert.equal(review.when.by, undefined);
  assert.equal(review.byLabel, undefined);
  assert.deepEqual(review.prompt, { file: '.github/issue-review/mode.md' });
  const resolved = await resolveFiles(read.config, async (path) => own(path));
  assert.ok(resolved.ok, JSON.stringify(resolved));
  const checklist = resolved.config.issueReviews?.reviews[0]?.prompt ?? '';
  assert.match(checklist, /pass only a ticket that is obvious/);
  assert.match(checklist, /From round 3 on, conclude `neutral`/);
});

test('this repo\'s pickup sends a needs: mac ticket to the machine its ~mac alias names, and nothing else', () => {
  // An alias keeps the machine's name out of this public repo's file.
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  assert.deepEqual(read.config.pickup?.byLabel, [{ labels: ['needs: mac'], environment: '~mac' }]);
});

test('this repo\'s mode review never readies a needs: mac ticket, so a person reads each one before it runs on the machine', () => {
  // Sessions post as the operator's login, an admin, so the admin rule alone
  // would let a session's ticket reach the machine with nobody reading it.
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  const review = (read.config.issueReviews?.reviews ?? []).find((r) => r.name === 'mode');
  assert.ok(review !== undefined);
  assert.ok((review.when.exclude ?? []).some((label) => label.toLowerCase() === 'needs: mac'));
});

test('this repo runs the skills sync loop with its example\'s prompt each Wednesday at 06:00 UTC, so governor\'s own copies are kept current', () => {
  const read = readConfig(own(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(read.config.features.periodics, true);
  type Sessions = Record<string, { prompt: unknown; when: unknown } | undefined>;
  const file = JSON.parse(own(CONFIG_PATH)) as { periodics?: { sessions: Sessions } };
  const example = JSON.parse(own('examples/loops/skills-sync/entry.json')) as { periodics: { sessions: Sessions } };
  const periodic = file.periodics?.sessions['Skills sync'];
  assert.deepEqual(Object.keys(periodic ?? {}).sort(), ['prompt', 'when']);
  assert.equal(periodic?.prompt, example.periodics.sessions['Skills sync']?.prompt);
  // The served repos' syncs copy from one another, so each takes its own
  // day: the skills repo runs on Monday, and this one two days later, after
  // the owner has had time to merge the skills repo's pull request.
  assert.deepEqual(periodic?.when, { weekDay: 3, dayHour: 6 });
});
