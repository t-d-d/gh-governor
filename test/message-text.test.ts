/**
 * A `message` fire the receiver queues carries facts, and the task writes
 * the message once from them (dispatch/message-text.mjs): the deploys to
 * come on a merge, and who made a body edit, are branches where the message
 * is written, not text patched onto the receiver's.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { routeEvent } from '../dispatch/webhook/route.mjs';
import { parseFire } from '../dispatch/webhook/fire.mjs';
import { EDIT_SPEC_OWNER, HANDOFF, UNATTENDED, UNSIGNED } from '../dispatch/session-lines.mjs';
import type { About } from '../dispatch/webhook/fire.mjs';
import { messageText, takeoverPrompt } from '../dispatch/message-text.mjs';

const OWNERS = ['acme'];
const OWNER = 'https://claude.ai/code/session_01OWNERAAA';
const footer = `\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n${OWNER}`;
const member = { login: 't-d-d', type: 'User' };
const repository = { full_name: 'acme/factory', html_url: 'https://github.com/acme/factory', default_branch: 'main' };
const pr = { number: 724, title: 'Grant the public InvokeFunction', html_url: 'https://github.com/acme/factory/pull/724', body: `The change.${footer}`, user: member, author_association: 'OWNER', head: { ref: 'claude/x', sha: '2'.repeat(40) }, base: { ref: 'main' } };
const issue = { number: 717, title: 'An issue', html_url: 'https://github.com/acme/factory/issues/717', body: `Filed.${footer}`, labels: [], user: member, author_association: 'OWNER', assignees: [], state: 'open', updated_at: '2026-12-05T10:00:00Z' };

/** The message fires a delivery queues, each read back as the task parses it. */
const messages = (event: string, payload: Record<string, unknown>) => routeEvent({ event, payload: { repository, ...payload }, owners: OWNERS })
  .fires.filter((f) => f.fire.kind === 'message')
  .map((f) => parseFire({ ...f.fire, repo: 'acme/factory' }) as Record<string, unknown>);

const DELIVERIES: Array<[string, string, Record<string, unknown>]> = [
  ['a comment on a PR', 'issue_comment', { action: 'created', issue: { ...pr, pull_request: {} }, comment: { id: 1, body: 'The budget reads inverted.', html_url: `${pr.html_url}#issuecomment-1`, user: member, author_association: 'MEMBER' } }],
  ['a comment on an issue', 'issue_comment', { action: 'created', issue, comment: { id: 2, body: 'Still wanted.', html_url: `${issue.html_url}#issuecomment-2`, user: member, author_association: 'MEMBER' } }],
  ['a review comment', 'pull_request_review_comment', { action: 'created', pull_request: pr, comment: { id: 3, body: 'Inverted.', html_url: `${pr.html_url}#discussion_r3`, path: 'a.yml', line: 4, user: member, author_association: 'OWNER' } }],
  ['a review', 'pull_request_review', { action: 'submitted', pull_request: pr, review: { id: 4, body: 'Nits.', state: 'commented', html_url: `${pr.html_url}#pullrequestreview-4`, user: member, author_association: 'OWNER' } }],
  ['a push', 'pull_request', { action: 'synchronize', pull_request: pr, before: '1'.repeat(40), after: '2'.repeat(40), sender: member }],
  ['a merge', 'pull_request', { action: 'closed', pull_request: { ...pr, merged: true, merge_commit_sha: 'c'.repeat(40) }, sender: member }],
  ['a close', 'pull_request', { action: 'closed', pull_request: { ...pr, merged: false }, sender: member }],
  ['an issue closed', 'issues', { action: 'closed', issue: { ...issue, state: 'closed', state_reason: 'not_planned' }, sender: member }],
  ['an issue body edited', 'issues', { action: 'edited', issue, changes: { body: { from: `Filed before.${footer}` } }, sender: member }],
];

/** Sentences a session reads that the receiver used to write into the fire. */
const PROSE = [/your pull request/i, /A comment on/, /Nothing (else )?on it/, /spec owner/i, /governor/i, /left to do/, EDIT_SPEC_OWNER, HANDOFF, UNATTENDED];

describe('a message fire carries facts, and the task writes its text', () => {
  test('no message fire the receiver queues carries text, a fallback prompt or a sentence a session reads, but the excerpt of the post', () => {
    for (const [what, event, payload] of DELIVERIES) {
      const sent = messages(event, payload);
      assert.equal(sent.length, 1, what);
      const fire = sent[0]!;
      assert.equal(fire.text, undefined, what);
      assert.equal(fire.fallback, undefined, `${what}: a takeover's prompt is the task's to write`);
      for (const old of ['mergedAt', 'mergedInto']) assert.equal(fire[old], undefined, `${what}: ${old}`);
      const { excerpt: _, ...facts } = fire.about as Record<string, unknown>;
      const json = JSON.stringify({ ...fire, about: facts });
      for (const prose of PROSE) assert.doesNotMatch(json, typeof prose === 'string' ? new RegExp(prose.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : prose, `${what}: ${json}`);
    }
  });

  test('a merge carries the commit it landed at and its base, and a remark carries a takeover naming the fresh session', () => {
    const [merged] = messages('pull_request', DELIVERIES[5]![2]);
    assert.deepEqual((merged!.about as { merge?: unknown }).merge, { at: 'c'.repeat(40), into: 'main' });
    const [remark] = messages('issue_comment', DELIVERIES[0]![2]);
    assert.match(String((remark!.takeover as { sessionName?: string }).sessionName), /#724/);
  });

  test('no task module patches a message by how its text ends', () => {
    const dir = new URL('../dispatch/', import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      assert.doesNotMatch(source, /\beditedText\b/, file);
      assert.doesNotMatch(source, /\btext\.endsWith\(/, file);
    }
  });
});

describe('the task writes each message from its facts', () => {
  const OWN_PR = 'This is your pull request. Decide what it needs: a code change (commit and push to its branch), an edit to its description, a reply on the thread, or nothing. Where your answer is a fact about the change that the description does not hold, add it to the description and say so in a reply on the thread. The description is the record of the change, and a comment is not. Do not open a new branch or PR.';
  const ref = { number: 724, title: 'Grant the public InvokeFunction', url: pr.html_url };
  const link = `[#724 Grant the public InvokeFunction](${pr.html_url})`;
  const remark: About = { what: 'comment', ref, pr: true, open: true, url: `${pr.html_url}#issuecomment-1`, author: { login: 't-d-d', kind: 'MEMBER' }, excerpt: 'Inverted.\nTwice.' };

  test('a remark on a PR, quoted, then what its owner decides', () => {
    assert.equal(messageText(remark), [
      'A comment on your pull request.',
      '',
      link,
      `[Comment](${pr.html_url}#issuecomment-1) by t-d-d (MEMBER):`,
      '> Inverted.\n> Twice.',
      '',
      OWN_PR,
    ].join('\n'));
  });

  test('a comment, a review comment and a review on a PR each end by offering its owner an edit to the description', () => {
    const post = { ref, head: 'claude/grant', url: `${pr.html_url}#r1`, author: { login: 't-d-d', kind: 'MEMBER' }, excerpt: 'Is it worth merging?' };
    const abouts: About[] = [remark, { what: 'review comment', ...post, path: 'infra/stack.yml', line: 12 }, { what: 'review', ...post, state: 'commented' }];
    for (const about of abouts) {
      const text = messageText(about);
      assert.ok(text.endsWith(`\n\n${OWN_PR}`), `${about.what}: ${text}`);
      assert.match(text, /an edit to its description, a reply on the thread, or nothing\./, about.what);
      assert.match(text, /a fact about the change that the description does not hold, add it to the description and say so in a reply on the thread\./, about.what);
    }
  });

  test('a session\'s unsigned post ends with what tells the reader it may be its own', () => {
    assert.equal(messageText({ ...remark, unsigned: true }), `${messageText(remark)}\n\n${UNSIGNED}`);
  });

  test('a takeover\'s prompt is the message, the hand-over and the unattended line', () => {
    assert.equal(takeoverPrompt(remark), `${messageText(remark)}\n${HANDOFF}\n${UNATTENDED}`);
  });

  test('a merge names the deploys to come where they come, and nothing of them where none will', () => {
    const merged: About = { what: 'close', ref, merged: true, by: 'bob', merge: { at: 'c'.repeat(40), into: 'main' } };
    const plain = `Your pull request was merged.\n\n${link}, merged by bob\n\nNothing else on it is left to do unless its thread says so.`;
    assert.equal(messageText(merged), plain);
    assert.equal(messageText(merged, { deploys: null }), plain);
    assert.equal(messageText(merged, { deploys: { deployedLabels: false, targets: ['dev', 'prod'] } }), `${plain}\n\nIts change deploys to dev and prod, and governor tells you as each deploy finishes.`);
  });

  test('a body edit ends with what the editor search found, or the line that it may be the owner\'s own', () => {
    const edit: About = { what: 'edit', ref: { number: 717, title: 'An issue', url: issue.html_url }, by: 't-d-d' };
    const text = messageText(edit);
    assert.ok(text.startsWith(`The body of [#717 An issue](${issue.html_url}) was edited by t-d-d.\n\n`), text);
    assert.ok(text.endsWith(`\n\n${EDIT_SPEC_OWNER}`), text);
    const other = messageText(edit, { edited: { by: 'other', found: { searched: true, editor: OWNER, maybe: [], candidates: 1, unread: 0 } } });
    assert.ok(other.endsWith('\n\nAnother session made the edit, not this one. A session should comment on an issue it does not own, and governor tells it so. Read the body again before you next edit it, so you do not write over that change from an old copy.'), other);
    assert.ok(!other.includes(EDIT_SPEC_OWNER));
  });
});
