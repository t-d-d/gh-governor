/**
 * A `dispatch` fire carries facts, and the task writes the session's
 * opening prompt (dispatch/dispatch-fire.mjs, dispatch/message-text.mjs),
 * as #893 and #894 made the `message` and `ticket` fires do. The receiver
 * says what summoned a session, or which scheduled run went red, and the
 * task writes the prompt, the repo's instruction and the line that says
 * nobody is at it.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { routeEvent } from '../dispatch/webhook/route.mjs';
import { parseFire } from '../dispatch/webhook/fire.mjs';
import { UNATTENDED } from '../dispatch/session-lines.mjs';
import { summonsText } from '../dispatch/message-text.mjs';
import { dispatchPrompt, ownerText } from '../dispatch/dispatch-fire.mjs';

const OWNERS = ['acme'];
const repository = { full_name: 'acme/factory', html_url: 'https://github.com/acme/factory', default_branch: 'main' };
const member = { login: 't-d-d', type: 'User' };
const ISSUE_URL = 'https://github.com/acme/factory/issues/7';
const PR_URL = 'https://github.com/acme/factory/pull/9';
const issue = { number: 7, title: 'A ticket', html_url: ISSUE_URL, body: '@claude what does the retry budget do?', labels: [{ name: 'type: bug' }], user: member, author_association: 'OWNER', assignees: [], state: 'open' };
const pr = { number: 9, title: 'A change', html_url: PR_URL, body: 'A person\'s change.', user: member, author_association: 'OWNER', head: { ref: 'feature' }, state: 'open' };
const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

const DELIVERIES: Array<[string, string, Record<string, unknown>]> = [
  ['an issue comment', 'issue_comment', { action: 'created', issue: { ...issue, body: 'The spec.' }, comment: { id: 2, body: '@claude please look', html_url: `${ISSUE_URL}#issuecomment-2`, user: member, author_association: 'MEMBER' } }],
  ['a PR comment', 'issue_comment', { action: 'created', issue: { ...pr, pull_request: { url: 'p' } }, comment: { id: 3, body: '@claude please look', html_url: `${PR_URL}#issuecomment-3`, user: member, author_association: 'MEMBER' } }],
  ['a review comment', 'pull_request_review_comment', { action: 'created', pull_request: pr, comment: { id: 4, body: '@claude fix this line', path: 'a.mjs', line: 12, html_url: `${PR_URL}#discussion_r4`, user: member, author_association: 'MEMBER' } }],
  ['a review', 'pull_request_review', { action: 'submitted', pull_request: pr, review: { id: 5, body: '@claude address these', state: 'changes_requested', html_url: `${PR_URL}#pullrequestreview-5`, user: member, author_association: 'MEMBER' } }],
  ['an issue opened', 'issues', { action: 'opened', issue }],
  ['an issue assigned to claude', 'issues', { action: 'assigned', issue, assignee: { login: 'claude' }, sender: member }],
  ['a red scheduled run', 'workflow_run', { action: 'completed', workflow_run: { id: 500, workflow_id: 77, name: 'Nightly', path: '.github/workflows/nightly.yml', head_branch: 'main', head_sha: SHA, status: 'completed', conclusion: 'failure', html_url: 'https://github.com/acme/factory/actions/runs/500', event: 'schedule', run_attempt: 1 } }],
];

/** The dispatch fire a delivery queues, read back as the task parses it. */
const dispatched = (event: string, payload: Record<string, unknown>) => {
  const fires = routeEvent({ event, payload: { repository, ...payload }, owners: OWNERS }).fires.filter((f) => f.fire.kind === 'dispatch');
  assert.equal(fires.length, 1, `${event}: ${JSON.stringify(fires)}`);
  return parseFire({ ...fires[0]!.fire, repo: 'acme/factory' }) as Record<string, unknown>;
};

/** Sentences a session reads that the receiver used to write into the fire. */
const PROSE = [UNATTENDED, /mentioned @claude/, /Do what the comment asks/, /updating an existing PR/, /Analyse the issue/, /Nobody dispatched it/, /Labels:/, /head branch/];

describe('a dispatch fire carries facts, and the task writes the session\'s prompt', () => {
  test('no dispatch fire the receiver queues carries a prompt or a sentence a session reads, but the excerpt of the post', () => {
    for (const [what, event, payload] of DELIVERIES) {
      const fire = dispatched(event, payload);
      assert.equal(fire.prompt, undefined, what);
      const { excerpt: _, ...facts } = (fire.summons ?? {}) as Record<string, unknown>;
      const json = JSON.stringify({ ...fire, summons: facts });
      for (const prose of PROSE) assert.doesNotMatch(json, typeof prose === 'string' ? new RegExp(prose.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')) : prose, `${what}: ${json}`);
    }
  });

  test('the prompt the task writes for a fresh session ends in the line that says nobody is at it', () => {
    for (const [what, event, payload] of DELIVERIES) {
      const prompt = dispatchPrompt(dispatched(event, payload) as never);
      assert.ok(prompt.endsWith(`\n${UNATTENDED}`), `${what}: ${prompt}`);
    }
  });

  test('a summons reads as it did when the receiver wrote it', () => {
    const fire = dispatched('issue_comment', DELIVERIES[0]![2]);
    assert.equal(dispatchPrompt(fire as never), [
      'An issue comment mentioned @claude.',
      '',
      `[#7 A ticket](${ISSUE_URL})`,
      `[Comment](${ISSUE_URL}#issuecomment-2) by t-d-d (MEMBER):`,
      '> @claude please look',
      '',
      'Do what the comment asks. If it needs code changes, create a branch, implement them, and open a PR linking issue #7. If it is a question, answer it as a comment on issue #7.',
      UNATTENDED,
    ].join('\n'));
    const opened = dispatched('issues', DELIVERIES[4]![2]);
    assert.equal(dispatchPrompt(opened as never), [
      'An issue was opened or assigned that mentions @claude.',
      '',
      `[#7 A ticket](${ISSUE_URL})`,
      'Labels: type: bug',
      'Body, by t-d-d (OWNER):',
      '> @claude what does the retry budget do?',
      '',
      'Analyse the issue. If you can address it, create a branch, implement the fix or feature, and open a PR linking issue #7. Otherwise comment on the issue with your analysis.',
      UNATTENDED,
    ].join('\n'));
  });

  test('a live owner reads the summons without the line meant for a fresh session', () => {
    const fire = dispatched('issue_comment', DELIVERIES[1]![2]) as { summons: Parameters<typeof summonsText>[0] };
    const text = ownerText(summonsText(fire.summons));
    assert.ok(!text.includes(UNATTENDED), text);
    assert.match(text, /^An @claude remark asked for a session on this PR, and it comes to you because you own the PR\.\n\nA comment on a pull request mentioned @claude\./);
  });

  test('a red scheduled run reads as it did when the receiver wrote its facts', () => {
    const fire = dispatched('workflow_run', DELIVERIES[6]![2]);
    const prompt = dispatchPrompt(fire as never, { redScheduledRun: 'Look into it.' });
    assert.equal(prompt, [
      'A scheduled run of Nightly on main ended failure. Nobody dispatched it, so no session is watching it: it is yours.',
      '',
      `[Run](https://github.com/acme/factory/actions/runs/500) at commit ${SHA.slice(0, 12)}`,
      'Workflow: .github/workflows/nightly.yml',
      '',
      'Look into it.',
      UNATTENDED,
    ].join('\n'));
  });

  test('a fire sent by hand keeps its own prompt', () => {
    const fire = parseFire({ kind: 'dispatch', repo: 'acme/factory', prompt: 'Look at the flaky test.' });
    assert.equal(dispatchPrompt(fire as never), 'Look at the flaky test.');
  });

  test('the old shape, a prompt with a summons\'s or a run\'s facts beside it, is refused', () => {
    const ticket = { state: 'open', labels: [] };
    const run = { workflowId: 77, runId: 500, branch: 'main' };
    for (const old of [
      { prompt: 'An issue comment mentioned @claude.', on: 7, writer: 'OWNER', ticket },
      { prompt: 'A PR comment mentioned @claude.', on: 9, writer: 'OWNER' },
      { prompt: 'An issue was opened.', on: 7, assigner: 'pat', ticket },
      { prompt: 'A scheduled run of Nightly on main ended failure.', scheduled: run },
    ]) assert.throws(() => parseFire({ kind: 'dispatch', repo: 'acme/factory', ...old }), JSON.stringify(old));
    assert.throws(() => parseFire({ kind: 'dispatch', repo: 'acme/factory', scheduled: run }), /scheduled/, 'a run with no facts');
    assert.throws(() => parseFire({ kind: 'dispatch', repo: 'acme/factory', summons: { what: 'push', ref: {}, compare: 'x' } }), /summons/, 'no push summons');
  });

  test('no task module tests a prompt for how it ends', () => {
    for (const dir of [new URL('../dispatch/', import.meta.url), new URL('../dispatch/webhook/', import.meta.url)]) {
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
        const source = readFileSync(new URL(file, dir), 'utf8');
        assert.doesNotMatch(source, /\battended\b/, file);
        assert.doesNotMatch(source, /\.endsWith\([^)]*UNATTENDED/, file);
      }
    }
  });
});
