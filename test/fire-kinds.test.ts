/**
 * Each fire kind's admission and handling sit in one entry of
 * `FIRE_KINDS` (dispatch/turn.mjs), and each entry says what in its result
 * is a fault. `turnFor` looks the kind up and runs it, and `exitCodeFor`
 * (dispatch/cli.mjs) reads the probe, the refusal and the fault count, with
 * no branch per kind. These are the rules `exitCodeFor` used to hold kind by
 * kind, now held by each kind's `faults`.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { nodes, parseJs } from './helpers/ast.ts';
import { FIRE_KINDS } from '../dispatch/turn.mjs';
import { exitCodeFor } from '../dispatch/cli.mjs';

type Result = { kind: keyof typeof FIRE_KINDS; [key: string]: unknown };

/** What the turn's kind makes of `result`: its faults, as `exitCodeFor` reads them. */
const faultsOf = (result: Result) => (FIRE_KINDS[result.kind].faults as (r: unknown) => Array<{ reason: string; quiet?: true }>)(result);

/** The exit code of `result` once its kind has named its faults, as the turn hands it to the entrypoint. */
const codeOf = (result: Result) => {
  const faults = faultsOf(result);
  return exitCodeFor({ ...result, ...(faults.length === 0 ? {} : { faults }) });
};

const dispatched = (...outcomes: string[]) => ({
  kind: 'schedule' as const,
  dispatched: outcomes.map((outcome, i) => ({ issue: i + 1, outcome, sessionUrl: null })),
  heartbeat: outcomes.some((o) => o !== 'failed'),
});

describe('FIRE_KINDS: one entry per fire kind', () => {
  test('every kind a fire can carry but the probe has an entry, and nothing else does', () => {
    assert.deepEqual(Object.keys(FIRE_KINDS).sort(), [
      'branch-run', 'closingPr', 'conflicts', 'dispatch', 'hook', 'issueReview', 'job', 'message', 'offer',
      'periodics', 'prEdit', 'review', 'schedule', 'ticket', 'unblocked', 'workflow',
    ]);
  });

  test('each entry has a handler and its faults', () => {
    for (const [kind, entry] of Object.entries(FIRE_KINDS)) {
      assert.equal(typeof entry.handle, 'function', kind);
      assert.equal(typeof entry.faults, 'function', kind);
    }
  });
});

/** The comparisons in `fn`'s body of a `.kind` to a string, as their text. */
const kindTests = (path: string, name: string) => {
  const file = parseJs(path, readFileSync(path, 'utf8'));
  const fn = nodes(file).map((n) => (ts.isVariableDeclaration(n) && n.name.getText() === name ? n.initializer : undefined)).find((e) => e !== undefined);
  assert.ok(fn && ts.isArrowFunction(fn), `${path} has ${name}`);
  return nodes(fn)
    .filter((n): n is ts.BinaryExpression => ts.isBinaryExpression(n) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(n.operatorToken.kind))
    .filter((n) => /\.kind$/.test(n.left.getText()) || /\.kind$/.test(n.right.getText()))
    .map((n) => n.getText());
};

describe('no branch per kind outside the table', () => {
  test('turnFor compares no fire\'s kind: it looks the kind up', () => {
    assert.deepEqual(kindTests('dispatch/turn.mjs', 'turnFor'), []);
  });

  test('exitCodeFor compares a result\'s kind only to the probe', () => {
    assert.deepEqual(kindTests('dispatch/cli.mjs', 'exitCodeFor'), ['result.kind === \'probe\'']);
  });
});

describe('each kind\'s faults', () => {
  // A send held at the ceiling pages once through governor-session-loop;
  // a failed turn would page again for every held send.
  test('a send held at the ceiling is no fault, of any kind of turn', () => {
    const held = { ok: false, refused: false, capped: true as const, skipped: null, fallback: null };
    assert.equal(codeOf({ kind: 'message', ...held, error: 'held', sessionUrl: null, relinked: null }), 0);
    assert.equal(codeOf({ kind: 'hook', messaged: held, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'unblocked', messaged: held, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'ticket', messaged: held, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'dispatch', messaged: held, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'workflow', deliveries: [held], triage: null, labels: null, cursor: { held: 1 } }), 0);
    assert.equal(codeOf({ kind: 'branch-run', deliveries: [held] }), 0);
    // A held send beside one that faulted still fails the turn.
    assert.equal(codeOf({ kind: 'workflow', deliveries: [held, { ok: false, refused: false, fallback: null }], triage: null, labels: null, cursor: { held: 2 } }), 1);
  });

  // An unblocked fire for a claimed ticket: the message to its session is the turn.
  test('an unblocked message that failed is a fault; one a gone session refused, or a close that queued its fires, is not', () => {
    assert.equal(codeOf({ kind: 'unblocked', messaged: { ok: true, refused: false }, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'unblocked', messaged: { ok: false, refused: true }, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'unblocked', messaged: { ok: false, refused: false }, dispatched: [] }), 1);
    assert.equal(codeOf({ kind: 'schedule', queued: ['acme/factory#7'], passedOver: [] }), 0);
  });

  // A periodics fire is one repo's due periodics: a launch that started
  // nothing holds the rest, so it fails the turn even after one started.
  test('a periodics fire with any launch that started nothing is a fault', () => {
    const ok = { outcome: 'dispatched' };
    const failed = { outcome: 'failed' };
    assert.equal(codeOf({ kind: 'periodics', dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'periodics', dispatched: [ok] }), 0);
    assert.equal(codeOf({ kind: 'periodics', dispatched: [ok, failed] }), 1);
    assert.equal(codeOf({ kind: 'periodics', dispatched: [failed] }), 1);
  });

  // A ticket fire's messages to a claimed ticket's spec owner and builders:
  // the send the planner hands back is the turn, as an unblocked fire's is.
  test('a ticket message that failed is a fault; one a gone session refused, or a fire nobody heard, is not', () => {
    assert.equal(codeOf({ kind: 'ticket', messaged: { ok: true, refused: false }, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'ticket', messaged: { ok: false, refused: true }, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'ticket', messaged: { ok: false, refused: false }, dispatched: [] }), 1);
    assert.equal(codeOf({ kind: 'ticket', messaged: null, dispatched: [] }), 0);
  });

  // A summons trust.task refused, sent on to the live session on its PR's
  // head branch: a send that faulted is the operator's to read, as a
  // message's is; no session on the branch, or a gone one, is not.
  test('a refused summons whose send to the head branch\'s session faulted is a fault; one nobody held or a gone session refused is not', () => {
    const dispatch = (messaged: { ok: boolean, refused: boolean, skipped: string | null }) => ({ kind: 'dispatch' as const, dispatched: [], messaged });
    assert.equal(codeOf(dispatch({ ok: true, refused: false, skipped: null })), 0);
    assert.equal(codeOf(dispatch({ ok: false, refused: false, skipped: 'no live session holds PR #42\'s head branch' })), 0);
    assert.equal(codeOf(dispatch({ ok: false, refused: true, skipped: null })), 0);
    assert.equal(codeOf(dispatch({ ok: false, refused: false, skipped: null })), 1);
  });

  // A hook fire sent into its open session: the send is the turn, and a
  // refusal is a fault, as a send that did not land.
  test('a hook\'s send into its open session that did not land is a fault; with no send, its launches decide', () => {
    assert.equal(codeOf({ kind: 'hook', messaged: { ok: true, refused: false }, dispatched: [] }), 0);
    assert.equal(codeOf({ kind: 'hook', messaged: { ok: false, refused: true }, dispatched: [] }), 1);
    assert.equal(codeOf({ kind: 'hook', messaged: null, dispatched: [{ outcome: 'failed' }] }), 1);
    assert.equal(codeOf({ kind: 'hook', messaged: null, dispatched: [{ outcome: 'dispatched' }] }), 0);
  });

  test('an offer or a PR body edit fails only on a send that faulted', () => {
    for (const kind of ['offer', 'prEdit'] as const) {
      assert.equal(codeOf({ kind, messaged: null, dispatched: [{ outcome: 'failed' }] }), 0, kind);
      assert.equal(codeOf({ kind, messaged: { ok: false, refused: true, fallback: null }, dispatched: [] }), 0, kind);
      assert.equal(codeOf({ kind, messaged: { ok: false, refused: false, fallback: null }, dispatched: [] }), 1, kind);
    }
  });

  test('a message is the CLI\'s answer: 0 delivered, 1 refused', () => {
    assert.equal(codeOf({ kind: 'message', ok: true, sessionUrl: 'https://claude.ai/code/session_01ABC', error: null }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived' }), 1);
  });
  test('a refused message whose fallback session started is a success; one whose fallback failed too is not', () => {
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'dispatched', sessionUrl: 'https://claude.ai/code/session_01NEW' } }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'unconfirmed', sessionUrl: null } }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'failed', sessionUrl: null } }), 1);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'forwarded', sessionUrl: 'https://claude.ai/code/session_01NEW' } }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'skipped', sessionUrl: null } }), 0);
  });
  // A takeover's session started but the PR body still names the archived
  // owner: the operator is told, and the next remark takes the PR over again.
  test('a takeover whose relink GitHub refused exits 1, though its session started', () => {
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'dispatched', sessionUrl: 'https://claude.ai/code/session_01NEW' }, relinked: false }), 1);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'dispatched', sessionUrl: 'https://claude.ai/code/session_01NEW' }, relinked: true }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, sessionUrl: null, error: 'archived', fallback: { outcome: 'dispatched', sessionUrl: 'https://claude.ai/code/session_01NEW' }, relinked: null }), 0);
  });
  test('a message whose offer, take or nudge faulted fails, though the message landed', () => {
    const faulted = { ok: false, refused: false, fallback: null };
    const landed = { ok: true, sessionUrl: 'https://claude.ai/code/session_01ABC', error: null };
    assert.equal(codeOf({ kind: 'message', ...landed, offered: faulted }), 1);
    assert.equal(codeOf({ kind: 'message', ...landed, took: faulted }), 1);
    assert.equal(codeOf({ kind: 'message', ...landed, nudged: [{ ok: true, refused: false, fallback: null }, faulted] }), 1);
    assert.equal(codeOf({ kind: 'message', ...landed, offered: { ok: false, refused: true, fallback: null } }), 0);
  });
  /**
   * A message the receiver queued for an event: a refusal with no fallback
   * is a gone session, owed nothing, and no failure; a session's own push,
   * not sent, is none either. A by-hand message, with no event, still exits
   * 1 for its caller. A send the CLI never answered still fails.
   */
  test('a refused message about an event and a skipped own push exit 0; a by-hand refusal and an unanswered send exit 1', () => {
    assert.equal(codeOf({ kind: 'message', ok: false, answered: true, sessionUrl: null, error: 'archived', fallback: null, archived: true, event: 'comments' }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, answered: true, sessionUrl: null, error: 'archived', fallback: null, archived: true }), 1);
    assert.equal(codeOf({ kind: 'message', ok: false, answered: null, sessionUrl: null, error: null, fallback: null, skipped: 'its own push, bbbbbbbbbbbb' }), 0);
    assert.equal(codeOf({ kind: 'message', ok: false, answered: false, sessionUrl: null, error: 'network', fallback: null, event: 'comments' }), 1);
  });
  // The by-hand caller hears 1, and the alarm hears nothing: the dispatcher reached the session.
  test('a by-hand message into an archived session is a quiet fault; any other message fault is not', () => {
    assert.deepEqual(faultsOf({ kind: 'message', ok: false, answered: true, sessionUrl: null, error: 'archived', fallback: null, archived: true }).map((f) => f.quiet), [true]);
    assert.deepEqual(faultsOf({ kind: 'message', ok: false, answered: false, sessionUrl: null, error: 'network', fallback: null, archived: false }).map((f) => f.quiet), [undefined]);
    assert.deepEqual(faultsOf({ kind: 'message', ok: false, answered: true, sessionUrl: null, error: 'archived', fallback: null, archived: true, relinked: false }).map((f) => f.quiet), [undefined, true]);
  });
  /**
   * A workflow turn fails only on a fault: a send the CLI never
   * answered or answered with anything but the session gone, or a
   * breaker's fallback that started nothing. A refusal with no fallback is
   * a gone session, which owes nothing.
   */
  test('a workflow turn fails on a send nobody answered, a send failing on a live session, or a fallback that started nothing, not on a gone session', () => {
    const delivery = (over: Record<string, unknown>) => ({ prs: [1], session: 's', ok: true, answered: true, refused: false, error: null, fallback: null, ...over });
    const wf = (...deliveries: Array<Record<string, unknown>>) => ({ kind: 'workflow' as const, reason: null, deliveries: deliveries.map(delivery) });
    assert.equal(codeOf(wf()), 0, 'nobody to tell');
    assert.equal(codeOf(wf({})), 0);
    assert.equal(codeOf(wf({ ok: false, refused: true, error: 'archived' })), 0, 'a deploy note to a gone session');
    assert.equal(codeOf(wf({ ok: false, refused: true, error: 'archived', fallback: { outcome: 'dispatched', sessionUrl: 'u' } })), 0);
    assert.equal(codeOf(wf({ ok: false, refused: true, error: 'archived', fallback: { outcome: 'failed', sessionUrl: null } })), 1);
    assert.equal(codeOf(wf({}, { ok: false, answered: false, error: 'ECONNRESET' })), 1);
    assert.equal(codeOf(wf({ ok: false, error: 'Unable to get organization UUID' })), 1, 'the session may be live: the dispatcher failed');
  });

  test('a workflow or job turn fails on a triage session that started nothing, a label not added, or a cursor not written', () => {
    for (const kind of ['workflow', 'job'] as const) {
      assert.equal(codeOf({ kind, deliveries: [], triage: { outcome: 'failed', sessionUrl: null }, labels: null, cursor: null }), 1, kind);
      assert.equal(codeOf({ kind, deliveries: [], triage: null, labels: { failed: [{ ticket: 7, error: 'x' }] }, cursor: null }), 1, kind);
      assert.equal(codeOf({ kind, deliveries: [], triage: null, labels: null, cursor: { error: 'throttled' } }), 1, kind);
      assert.equal(codeOf({ kind, deliveries: [], triage: { outcome: 'dispatched', sessionUrl: 'u' }, labels: { failed: [] }, cursor: { moved: true } }), 0, kind);
    }
  });

  test('a branch-run turn fails on a send nobody answered or one failing on a live session, not on a gone session or nobody to tell', () => {
    const delivery = (over: Record<string, unknown>) => ({ prs: [], session: 's', ok: true, answered: true, refused: false, error: null, fallback: null, ...over });
    const br = (...deliveries: Array<Record<string, unknown>>) => ({ kind: 'branch-run' as const, reason: 'r', deliveries: deliveries.map(delivery) });
    assert.equal(codeOf(br()), 0, 'nobody signed the commit or holds the branch');
    assert.equal(codeOf(br({})), 0);
    assert.equal(codeOf(br({ ok: false, refused: true, error: 'archived' })), 0, 'a gone session waits on nothing');
    assert.equal(codeOf(br({ ok: false, answered: false, error: 'ECONNRESET' })), 1);
    assert.equal(codeOf(br({ ok: false, error: 'Unable to get organization UUID' })), 1, 'the session may be live and waiting');
  });

  test('a review or an issue review fails on a failed outcome, a loop guard that did not post, or an owner left untold', () => {
    for (const kind of ['review', 'issueReview'] as const) {
      assert.equal(codeOf({ kind, reviews: [] }), 0, kind);
      assert.equal(codeOf({ kind, reviews: [{ outcome: 'commented' }] }), 0, kind);
      assert.equal(codeOf({ kind, reviews: [{ outcome: 'failed' }] }), 1, kind);
      assert.equal(codeOf({ kind, reviews: [{ outcome: 'commented', loop: { error: 'x' } }] }), 1, kind);
      assert.equal(codeOf({ kind, reviews: [{ outcome: 'commented', untold: 'x' }] }), 1, kind);
    }
  });

  test('a conflicts check fails on a PR it could not check', () => {
    assert.equal(codeOf({ kind: 'conflicts', checks: [{ outcome: 'told' }] }), 0);
    assert.equal(codeOf({ kind: 'conflicts', checks: [{ outcome: 'failed' }] }), 1);
  });

  test('a fire that started something, or had nothing to start, is a success', () => {
    assert.equal(codeOf(dispatched('dispatched', 'failed')), 0);
    assert.equal(codeOf(dispatched('unconfirmed')), 0);
    assert.equal(codeOf(dispatched()), 0);
    assert.equal(codeOf({ kind: 'closingPr', dispatched: [{ outcome: 'dispatched' }] }), 0);
  });

  test('a fire whose every launch failed is a dispatcher that cannot dispatch', () => {
    assert.equal(codeOf(dispatched('failed', 'failed')), 1);
    assert.equal(codeOf({ kind: 'closingPr', dispatched: [{ outcome: 'failed' }] }), 1);
  });
});
