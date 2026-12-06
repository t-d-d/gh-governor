/**
 * A blocker's close, handled in each blocked ticket's own repo
 * (dispatch/unblocked.mjs): the closing turn's fires, and the row of the
 * ticket's turn's table a ticket falls under.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ROW_SWITCH, closingFires, readyPrompt, specPrompt, ticketRow, unblockedFacts, unblockedMessage, unblockedNotice, notPlannedComment, readyToTakeOff, unreadiedSince, mayBeUnreadied } from '../dispatch/unblocked.mjs';
import { UNREADIED_MARKER, heldUnreadied } from '../scripts/lib/ready-work.mjs';
import { parseFire, fireWeight, FIRE_BUDGET } from '../dispatch/webhook/fire.mjs';

const FACTORY = 'acme/factory';
const closed = { repo: FACTORY, number: 41, title: 'The parser', reason: 'completed' };
const pr = { number: 52, title: 'Parse it', url: 'https://github.com/acme/factory/pull/52' };
const row = (repo: string, number: number, state = 'open') => ({ repo, number, state, title: `Ticket ${number}` });

describe('closingFires', () => {
  test('one fire per open blocked ticket in a listed owner\'s repo, its own repo\'s included', () => {
    const { queue, skipped } = closingFires({ closed, pr, rows: [row(FACTORY, 7), row('acme/tools', 7), row('t-d-d/askme', 9), row(FACTORY, 8, 'closed'), row('stranger/repo', 3)], owners: ['acme', 'T-D-D'] });
    assert.deepEqual(queue.map((q) => q.fire), [
      { kind: 'unblocked', repo: FACTORY, issue: 7, blocker: closed, pr },
      { kind: 'unblocked', repo: 'acme/tools', issue: 7, blocker: closed, pr },
      { kind: 'unblocked', repo: 't-d-d/askme', issue: 9, blocker: closed, pr },
    ]);
    assert.deepEqual(skipped.map((s) => [s.repo, s.issue]), [[FACTORY, 8], ['stranger/repo', 3]]);
    for (const { fire } of queue) {
      assert.deepEqual(parseFire(fire), fire);
      assert.ok(fireWeight(fire) <= FIRE_BUDGET);
    }
  });

  // A retried close queues the same ids, which the lane drops.
  test('each fire\'s deduplication id is the closed issue\'s and the ticket\'s, the same on a retry', () => {
    const once = closingFires({ closed, pr, rows: [row(FACTORY, 7), row('acme/tools', 7)], owners: ['acme'] });
    const again = closingFires({ closed: { ...closed, title: 'Renamed' }, pr: null, rows: [row('Acme/Tools', 7), row(FACTORY, 7)], owners: ['acme'] });
    const ids = once.queue.map((q) => q.dedupId);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(again.queue.map((q) => q.dedupId).sort(), [...ids].sort());
    for (const id of ids) assert.match(id, /^[0-9a-f]{64}$/);
    const other = closingFires({ closed: { ...closed, number: 42 }, pr, rows: [row(FACTORY, 7)], owners: ['acme'] });
    assert.ok(!ids.includes(other.queue[0]!.dedupId));
  });

  // Each fire starts at most one session and queues nothing: the
  // dependency graph bounds a close, not DispatchCap.
  test('no cap: a close that blocked many tickets queues one fire each', () => {
    const rows = Array.from({ length: 30 }, (_, i) => row(FACTORY, i + 1));
    assert.equal(closingFires({ closed, pr, rows, owners: ['acme'] }).queue.length, 30);
  });

  test('a fire for its own repo is skipped where the closing turn knows its switches are off', () => {
    const { queue, skipped } = closingFires({ closed, pr: null, rows: [row(FACTORY, 7), row('acme/tools', 8)], owners: ['acme'], ownOff: true });
    assert.deepEqual(queue.map((q) => q.fire.repo), ['acme/tools']);
    assert.deepEqual(skipped.map((s) => [s.repo, s.issue]), [[FACTORY, 7]]);
    assert.match(skipped[0]!.reason, /pickup|unblocked/);
  });
});

describe('ticketRow', () => {
  const labels = { ready: ['mode: afk'], claim: 'claimed', exclude: ['type: prd', 'mode: human'] };
  const ticket = (on: string[], state = 'open') => ({ number: 7, title: 'T', body: '', state, labels: on, pull: false, association: 'MEMBER' });
  const done = { kind: 'unblocked' as const, repo: FACTORY, issue: 7, blocker: { repo: 'acme/tools', number: 41, title: 'The parser', reason: 'completed' } };
  const dropped = { ...done, blocker: { ...done.blocker, reason: 'not_planned' } };
  const unsaid = { kind: 'unblocked' as const, repo: FACTORY, issue: 7, blocker: { repo: 'acme/tools', number: 41, title: 'The parser' } };
  const closedBlocker = [{ number: 41, state: 'closed', title: 'The parser' }];
  const stillBlocked = [...closedBlocker, { number: 43, state: 'open', title: 'Another' }];

  // The table in dispatch/unblocked.mjs, one row each, in its order: the first row that fits.
  const cases: Array<[string, ReturnType<typeof ticket>, typeof closedBlocker, typeof unsaid, string]> = [
    ['closed', ticket(['mode: afk'], 'closed'), closedBlocker, done, 'closed'],
    ['still blocked by another open issue', ticket(['mode: afk']), stillBlocked, done, 'blocked'],
    ['lost its blocker to a not-planned close, still blocked by another', ticket(['mode: afk']), stillBlocked, dropped, 'not-planned'],
    ['claimed, its blocker dropped, still blocked by another', ticket(['claimed']), stillBlocked, dropped, 'not-planned'],
    ['closed, its blocker dropped, still blocked by another', ticket(['mode: afk'], 'closed'), stillBlocked, dropped, 'closed'],
    ['lost its blocker to a not-planned close', ticket(['mode: afk']), closedBlocker, dropped, 'not-planned'],
    ['not planned, excluded too', ticket(['mode: human']), closedBlocker, dropped, 'not-planned'],
    ['carries an exclude label', ticket(['mode: human']), closedBlocker, done, 'excluded'],
    ['excluded and ready', ticket(['mode: afk', 'type: prd']), closedBlocker, done, 'excluded'],
    ['claimed', ticket(['claimed']), closedBlocker, done, 'claimed'],
    ['claimed, the ready label left on', ticket(['mode: afk', 'claimed']), closedBlocker, done, 'claimed'],
    ['ready', ticket(['mode: afk']), closedBlocker, done, 'ready'],
    ['not ready', ticket(['enhancement']), closedBlocker, done, 'not-ready'],
    ['not ready, closed by hand with no reason', ticket([]), closedBlocker, unsaid, 'not-ready'],
  ];
  for (const [name, t, blockers, fire, want] of cases) {
    test(`${name}: ${want}`, () => assert.equal(ticketRow({ ticket: t, blockers, fire, labels }), want));
  }

  // The summary counts a blocker the rows leave out, one in a repo the App
  // cannot see; where the ticket carries it, it decides.
  test('a summary counting an open blocker the rows leave out: blocked', () => {
    assert.equal(ticketRow({ ticket: { ...ticket(['mode: afk']), openBlockers: 1 }, blockers: closedBlocker, fire: done, labels }), 'blocked');
  });

  test('a summary counting an open blocker, its blocker dropped: not-planned', () => {
    assert.equal(ticketRow({ ticket: { ...ticket(['mode: afk']), openBlockers: 1 }, blockers: undefined, fire: dropped, labels }), 'not-planned');
  });

  test('a summary counting no open blocker: not blocked, whatever the rows say', () => {
    assert.equal(ticketRow({ ticket: { ...ticket(['mode: afk']), openBlockers: 0 }, blockers: stillBlocked, fire: done, labels }), 'ready');
  });

  // A ticket its own `Blocked until:` line holds reads as still blocked,
  // so a blocker's close starts nothing for it. The hold applies only where
  // the labels read ready or not ready.
  test('a ticket its line holds, with a date still to come or one unreadable: blocked', () => {
    const now = Date.parse('2026-11-01T12:00:00Z');
    for (const wait of [{ until: '2026-11-05' }, { unreadable: 'next week' }]) {
      for (const on of [['mode: afk'], ['enhancement']]) {
        assert.equal(ticketRow({ ticket: { ...ticket(on), wait }, blockers: closedBlocker, fire: done, labels, now }), 'blocked', JSON.stringify([wait, on]));
      }
    }
  });

  test('a claimed or excluded ticket with a line still to come or one unreadable: read by its labels', () => {
    const now = Date.parse('2026-11-01T12:00:00Z');
    for (const wait of [{ until: '2026-11-05' }, { unreadable: 'next week' }]) {
      for (const [on, want] of [[['claimed'], 'claimed'], [['mode: afk', 'claimed'], 'claimed'], [['mode: human'], 'excluded'], [['mode: afk', 'type: prd'], 'excluded']] as const) {
        assert.equal(ticketRow({ ticket: { ...ticket([...on]), wait }, blockers: closedBlocker, fire: done, labels, now }), want, JSON.stringify([wait, on]));
      }
    }
  });

  test('a claimed ticket with a line still to come and another open blocker: blocked', () => {
    const now = Date.parse('2026-11-01T12:00:00Z');
    assert.equal(ticketRow({ ticket: { ...ticket(['claimed']), wait: { until: '2026-11-05' } }, blockers: stillBlocked, fire: done, labels, now }), 'blocked');
  });

  test('a ticket whose date has come: judged as if it had no line', () => {
    const now = Date.parse('2026-11-05T00:00:00Z');
    assert.equal(ticketRow({ ticket: { ...ticket(['mode: afk']), wait: { until: '2026-11-05' } }, blockers: closedBlocker, fire: done, labels, now }), 'ready');
  });

  test('a held ticket whose blocker closed as not planned is still told', () => {
    const now = Date.parse('2026-11-01T12:00:00Z');
    assert.equal(ticketRow({ ticket: { ...ticket(['mode: afk']), wait: { until: '2026-11-05' } }, blockers: closedBlocker, fire: dropped, labels, now }), 'not-planned');
  });

  test('pickup governs the ready row, unblocked the not-planned, claimed and not-ready rows', () => {
    assert.deepEqual(ROW_SWITCH, { 'not-planned': 'unblocked', claimed: 'unblocked', ready: 'pickup', 'not-ready': 'unblocked' });
  });
});

describe('the texts', () => {
  const fire = { kind: 'unblocked' as const, repo: FACTORY, issue: 7, blocker: closed, pr };
  const across = { kind: 'unblocked' as const, repo: 't-d-d/askme', issue: 7, blocker: { repo: FACTORY, number: 41, title: 'The parser' } };

  test('the facts name the blocker, how it closed and the PR, by its repo where that is not the ticket\'s', () => {
    assert.equal(unblockedFacts(fire, { title: 'The step' }), '[#41 The parser](https://github.com/acme/factory/issues/41) closed as completed, by [PR #52 Parse it](https://github.com/acme/factory/pull/52). It blocked [#7 The step](https://github.com/acme/factory/issues/7).');
    assert.equal(unblockedFacts(across, { title: 'The step' }), '[acme/factory#41 The parser](https://github.com/acme/factory/issues/41) closed, with no PR. It blocked [#7 The step](https://github.com/t-d-d/askme/issues/7).');
    assert.equal(unblockedFacts({ ...across, pr }, { title: 'The step' }), '[acme/factory#41 The parser](https://github.com/acme/factory/issues/41) closed, by [PR acme/factory#52 Parse it](https://github.com/acme/factory/pull/52). It blocked [#7 The step](https://github.com/t-d-d/askme/issues/7).');
  });

  test('the facts for a comment GitHub renders name the blocked ticket bare, which GitHub links itself', () => {
    assert.equal(unblockedFacts(fire, { quote: true }), '#41 (`The parser`) closed as completed, by PR [#52](https://github.com/acme/factory/pull/52) (`Parse it`). It blocked #7.');
  });

  test('a ready ticket\'s prompt is pickup\'s, then the facts and the ask to check the spec first', () => {
    const text = readyPrompt('Pickup #7\n\nImplement it.', fire, {}, 'The step');
    assert.ok(text.startsWith('Pickup #7\n\nImplement it.\n\n[#41 The parser](https://github.com/acme/factory/issues/41) closed'), text);
    assert.match(text, /before you build/i);
  });

  // The builder never writes the ticket's body: the body is what the PR is
  // reviewed against, and any body a session writes ends with its own link,
  // which would take the owner link from the spec owner.
  test('a ready ticket\'s default ask never has the builder edit the body, whoever owns it', () => {
    const text = readyPrompt('Pickup #7\n\nImplement it.', fire, {}, 'The step');
    assert.match(text, /comment on the ticket/);
    assert.match(text, /PR description/);
    assert.match(text, /Never edit the ticket's body/);
    assert.doesNotMatch(text, /[Ff]ix the body/);
    assert.doesNotMatch(text, /no session link/);
  });

  test('a repo\'s own ready ask is sent unchanged', () => {
    const text = readyPrompt('Pickup #7\n\nImplement it.', fire, { unblockedReady: 'Fix the body as you see fit.' }, 'The step');
    assert.ok(text.endsWith('It blocked [#7 The step](https://github.com/acme/factory/issues/7).\nFix the body as you see fit.'), text);
  });

  test('a spec session is told to add the claim label itself before it builds', () => {
    const text = specPrompt({ fire, title: 'The step', labels: { ready: ['mode: afk'], claim: 'claimed' }, prompts: {} });
    assert.match(text, /^Spec #7 'The step'/);
    assert.ok(text.includes('It blocked [#7 The step](https://github.com/acme/factory/issues/7).'), text);
    assert.match(text, /add `claimed`/);
    assert.match(text, /`mode: afk`/);
    assert.match(text, /question/);
    assert.match(text, /Unattended session/);
  });

  test('a claimed session hears the blocker closed and by which PR', () => {
    assert.match(unblockedMessage(fire, {}, 'The step'), /#41.*\[PR #52 Parse it\]\(https:\/\/github\.com\/acme\/factory\/pull\/52\)[\s\S]*against what merged/);
  });

  test('a spec owner\'s notice says it asks nothing, and names who was asked', () => {
    const started = unblockedNotice(fire, { started: 'https://claude.ai/code/session_01NEW' }, 'The step');
    assert.match(started, /#41.*\[PR #52 Parse it\]\(https:\/\/github\.com\/acme\/factory\/pull\/52\)\. It blocked \[#7 The step\]\(https:\/\/github\.com\/acme\/factory\/issues\/7\)\./);
    assert.match(started, /This is a notice: it asks nothing of you\. You are the ticket's spec owner, and may still edit its body/);
    assert.match(started, /started \[a builder\]\(https:\/\/claude\.ai\/code\/session_01NEW\) for the ticket and asked it to check the spec against what merged/);
    assert.match(unblockedNotice(fire, { started: null }, 'The step'), /started a builder for the ticket and asked it/);
    const { pr: _pr, ...handClosed } = fire;
    assert.match(unblockedNotice(handClosed, { started: null }, 'The step'), /with no PR[\s\S]*check the spec against this close before it builds/);
    const two = unblockedNotice(fire, { asked: ['A', 'B'], archived: [], unreached: [], what: 'what merged' }, 'The step');
    assert.match(two, /Its builders, \[builder 1\]\(A\) and \[builder 2\]\(B\), were asked to check its work against what merged\./);
    const mixed = unblockedNotice(fire, { asked: ['A'], archived: ['B'], unreached: [], what: 'what merged' }, 'The step');
    assert.match(mixed, /\[Its builder\]\(A\) was asked[\s\S]*\[Its builder\]\(B\) is archived\.$/);
    assert.match(unblockedNotice(fire, { asked: [], archived: ['B'], unreached: [], what: 'this close' }, 'The step'), /\[Its builder\]\(B\) is archived, so nobody was asked\.$/);
    assert.match(unblockedNotice(fire, { asked: [], archived: [], unreached: ['C'], what: 'this close' }, 'The step'), /could not reach \[its builder\]\(C\), so nobody was asked\.$/);
    const kept = unblockedNotice(fire, { asked: [], archived: [], kept: ['K'], unreached: [], what: 'this close' }, 'The step');
    assert.match(kept, /\[Its builder\]\(K\) is kept for trusted devices, so nobody was asked\.$/);
    assert.doesNotMatch(kept, /archived/);
    const both = unblockedNotice(fire, { asked: [], archived: ['B'], kept: ['K'], unreached: ['C'], what: 'this close' }, 'The step');
    assert.match(both, /\[Its builder\]\(B\) is archived\. \[Its builder\]\(K\) is kept for trusted devices\. Governor could not reach \[its builder\]\(C\), so nobody was asked\.$/);
  });

  test('a spec owner\'s notice numbers its builders once across every group', () => {
    const groups = unblockedNotice(fire, { asked: ['A', 'B'], archived: ['C', 'D'], unreached: ['E', 'F'], what: 'what merged' }, 'The step');
    assert.match(groups, /Its builders, \[builder 1\]\(A\) and \[builder 2\]\(B\), were asked/);
    assert.match(groups, /Its builders, \[builder 3\]\(C\) and \[builder 4\]\(D\), are archived\./);
    assert.match(groups, /could not reach its builders, \[builder 5\]\(E\) and \[builder 6\]\(F\)\.$/);
  });

  test('a spec owner\'s notice numbers a lone builder where another group holds several', () => {
    const lone = unblockedNotice(fire, { asked: ['A'], archived: ['B', 'C'], unreached: [], what: 'what merged' }, 'The step');
    assert.match(lone, /One builder, \[builder 1\]\(A\), was asked to check its work against what merged\. Its builders, \[builder 2\]\(B\) and \[builder 3\]\(C\), are archived\.$/);
    assert.doesNotMatch(lone, /Its builder\]/);
    const unreached = unblockedNotice(fire, { asked: ['A', 'B'], archived: [], unreached: ['C'], what: 'what merged' }, 'The step');
    assert.match(unreached, /Its builders, \[builder 1\]\(A\) and \[builder 2\]\(B\), were asked[\s\S]*Governor could not reach one builder, \[builder 3\]\(C\)\.$/);
    const all = unblockedNotice(fire, { asked: [], archived: ['A', 'B'], unreached: ['C'], what: 'this close' }, 'The step');
    assert.match(all, /Its builders, \[builder 1\]\(A\) and \[builder 2\]\(B\), are archived\. Governor could not reach one builder, \[builder 3\]\(C\), so nobody was asked\.$/);
    // Builders kept for trusted devices share the count and the rule.
    const kept = unblockedNotice(fire, { asked: [], archived: ['A', 'B'], kept: ['C', 'D'], unreached: [], what: 'this close' }, 'The step');
    assert.match(kept, /Its builders, \[builder 1\]\(A\) and \[builder 2\]\(B\), are archived\. Its builders, \[builder 3\]\(C\) and \[builder 4\]\(D\), are kept for trusted devices, so nobody was asked\.$/);
    const loneKept = unblockedNotice(fire, { asked: ['A', 'B'], archived: [], kept: ['C'], unreached: [], what: 'what merged' }, 'The step');
    assert.match(loneKept, /One builder, \[builder 3\]\(C\), is kept for trusted devices\.$/);
  });

  test('a spec owner\'s notice with at most one builder in each group numbers none', () => {
    const each = unblockedNotice(fire, { asked: ['A'], archived: ['B'], unreached: ['C'], what: 'what merged' }, 'The step');
    assert.match(each, /\[Its builder\]\(A\) was asked to check its work against what merged\. \[Its builder\]\(B\) is archived\. Governor could not reach \[its builder\]\(C\)\.$/);
    assert.doesNotMatch(each, /builder \d/);
  });

  test('a not-planned close leaves a comment naming the blocker', () => {
    const text = notPlannedComment({ kind: 'unblocked', repo: FACTORY, issue: 7, blocker: { ...closed, reason: 'not_planned' } }, {});
    assert.match(text, /#41 \(`The parser`\) closed as not planned/);
    assert.doesNotMatch(text, /still blocked/);
  });

  test('a not-planned close on a ticket still blocked says so, so nobody reads it as free', () => {
    const text = notPlannedComment({ kind: 'unblocked', repo: FACTORY, issue: 7, blocker: { ...closed, reason: 'not_planned' } }, {}, { blocked: true });
    assert.match(text, /#41 \(`The parser`\) closed as not planned/);
    assert.match(text, /#7 is still blocked by another open issue/);
    // The ask's "Its work" means the blocker's, so it follows the blocker's facts, not the ticket's.
    assert.match(text, /It blocked #7\.\n\nIts work will not land/);
  });

  const dropped = { kind: 'unblocked' as const, repo: FACTORY, issue: 7, blocker: { ...closed, reason: 'not_planned' } };

  test('ready labels taken off: the comment says so, and how to ready the ticket again, whatever the repo\'s ask', () => {
    const text = notPlannedComment(dropped, { unblockedNotPlanned: 'Ask the owner.' }, { unreadied: { removed: ['ready', 'mode: afk'], failed: [] } });
    assert.match(text, /Ask the owner\./);
    assert.match(text, /took its ready labels, `ready` and `mode: afk`, off #7/);
    assert.match(text, /Put them back once you decide #7 still stands/);
    assert.doesNotMatch(text, /could not/);
  });

  // Pickup needs every ready label, so one that came off holds the ticket.
  test('a ready label that would not come off is named, and the ticket reads as held by the one that did', () => {
    const text = notPlannedComment(dropped, {}, { unreadied: { removed: ['ready'], failed: ['mode: afk'] } });
    assert.match(text, /took `ready` off #7, so it is not picked up/);
    assert.match(text, /could not take `mode: afk` off/);
    assert.doesNotMatch(text, /can still be picked up/);
    assert.match(text, /Put `ready` back once you decide #7 still stands/);
  });

  test('a comment saying a ready label came off carries the unreadied marker; one saying none did, or naming no labels, carries none', () => {
    assert.equal(UNREADIED_MARKER, '<!-- governor:unreadied -->');
    assert.ok(notPlannedComment(dropped, {}, { unreadied: { removed: ['ready', 'mode: afk'], failed: [] } }).includes(UNREADIED_MARKER));
    assert.ok(notPlannedComment(dropped, {}, { unreadied: { removed: ['ready'], failed: ['mode: afk'] } }).includes(UNREADIED_MARKER));
    assert.ok(!notPlannedComment(dropped, {}, { unreadied: { removed: [], failed: ['ready'] } }).includes('governor:'));
    assert.ok(!notPlannedComment(dropped, {}).includes('governor:'));
  });

  test('no ready label would come off: each is named, so nobody reads the ticket as held', () => {
    const text = notPlannedComment(dropped, {}, { unreadied: { removed: [], failed: ['ready', 'mode: afk'] } });
    assert.match(text, /could not take `ready` and `mode: afk` off #7, so it can still be picked up/);
    assert.match(text, /Take them off by hand/);
    assert.doesNotMatch(text, /Put .* back/);
  });

  test('the label sentence comes after the still-blocked one', () => {
    const text = notPlannedComment(dropped, {}, { blocked: true, unreadied: { removed: ['ready'], failed: [] } });
    assert.match(text, /still blocked by another open issue[\s\S]*took its ready label, `ready`, off #7/);
  });

  // A comment GitHub renders: a title's @handle or #N must not notify or link.
  test('the comment quotes each title as code, so a mention in it notifies nobody', () => {
    const text = notPlannedComment({ kind: 'unblocked', repo: FACTORY, issue: 7, blocker: { ...closed, title: 'Ask @alice about `#9`', reason: 'not_planned' }, pr: { ...pr, title: 'Ping @team' } }, {});
    assert.match(text, /\(`Ask @alice about '#9'`\)/);
    assert.match(text, /\[#52\]\(https:\/\/github\.com\/acme\/factory\/pull\/52\) \(`Ping @team`\)/);
    assert.doesNotMatch(text.replace(/`[^`]*`/g, ''), /@/);
  });
});

describe('readyToTakeOff', () => {
  const labels = { ready: ['ready', 'mode: afk'], claim: 'claimed', exclude: ['type: prd'] };
  test('a ticket carrying every ready label and no claim: every ready label', () => {
    assert.deepEqual(readyToTakeOff(['ready', 'mode: afk', 'bug'], labels), ['ready', 'mode: afk']);
  });
  test('a claimed ticket keeps its labels', () => {
    assert.deepEqual(readyToTakeOff(['ready', 'mode: afk', 'claimed'], labels), []);
  });
  test('a ticket missing a ready label is not ready: nothing to take off', () => {
    assert.deepEqual(readyToTakeOff(['ready'], labels), []);
  });
  test('an excluded ticket is never picked up: its labels stay', () => {
    assert.deepEqual(readyToTakeOff(['ready', 'mode: afk', 'type: prd'], labels), []);
  });
  // GitHub matches labels in any case, and removes one by the name it carries.
  test('labels in another case: each ready label taken off by the name the ticket carries, and a claim in another case keeps them', () => {
    assert.deepEqual(readyToTakeOff(['Ready', 'MODE: AFK', 'bug'], labels), ['Ready', 'MODE: AFK']);
    assert.deepEqual(readyToTakeOff(['ready', 'mode: afk', 'Claimed'], labels), []);
  });
});

describe('unreadiedSince', () => {
  const labels = { ready: ['ready', 'mode: afk'], claim: 'claimed', exclude: ['type: prd'] };
  const since = '2026-11-02T10:00:00Z';
  const ours = (label: string, at = '2026-11-02T10:00:05Z') => ({ label, at, ours: true });
  test('ready labels the App took off since the close, and still off: those came off', () => {
    assert.deepEqual(unreadiedSince(['bug'], [ours('ready'), ours('mode: afk')], labels, since), { removed: ['ready', 'mode: afk'], failed: [] });
  });
  test('one the App took off and one still on: the one on would not come off', () => {
    assert.deepEqual(unreadiedSince(['mode: afk'], [ours('ready')], labels, since), { removed: ['ready'], failed: ['mode: afk'] });
  });
  test('a removal at the close\'s own second counts; one before it does not', () => {
    assert.deepEqual(unreadiedSince([], [ours('ready', since), ours('mode: afk', since)], labels, since)?.removed, ['ready', 'mode: afk']);
    assert.equal(unreadiedSince([], [ours('ready', '2026-11-02T09:59:59Z')], labels, since), undefined);
  });
  test('a person\'s removal, a label put back, or a ticket claimed since: none', () => {
    assert.equal(unreadiedSince([], [{ label: 'ready', at: '2026-11-02T10:00:05Z', ours: false }], labels, since), undefined);
    assert.equal(unreadiedSince(['ready', 'mode: afk'], [ours('ready')], labels, since), undefined);
    assert.equal(unreadiedSince(['claimed'], [ours('ready'), ours('mode: afk')], labels, since), undefined);
  });
  test('a label the App took off, a person put back and then took off again: the person\'s, not this close\'s', () => {
    const person = { label: 'ready', at: '2026-11-02T10:05:00Z', ours: false };
    assert.equal(unreadiedSince(['mode: afk'], [ours('ready'), person], labels, since), undefined);
    assert.deepEqual(unreadiedSince([], [person, ours('ready', '2026-11-02T10:06:00Z'), ours('mode: afk')], labels, since), { removed: ['ready', 'mode: afk'], failed: [] });
  });
  test('mayBeUnreadied: some ready label off, and ready with them back', () => {
    assert.equal(mayBeUnreadied(['bug'], labels), true);
    assert.equal(mayBeUnreadied(['ready', 'mode: afk'], labels), false);
    assert.equal(mayBeUnreadied(['type: prd'], labels), false);
    assert.equal(mayBeUnreadied(['claimed'], labels), false);
  });
  test('labels in another case: a ready label the ticket carries in another case is on, and a removal in another case is ours', () => {
    assert.equal(mayBeUnreadied(['Ready', 'MODE: AFK'], labels), false);
    assert.equal(mayBeUnreadied(['Claimed'], labels), false);
    assert.deepEqual(unreadiedSince(['MODE: AFK'], [ours('Ready')], labels, since), { removed: ['Ready'], failed: ['MODE: AFK'] });
    assert.equal(unreadiedSince(['Ready', 'MODE: AFK'], [ours('ready')], labels, since), undefined);
  });
});

describe('heldUnreadied', () => {
  const held = `Governor took its ready label off #7.\n\n${UNREADIED_MARKER}`;
  const ours = (body: string) => ({ body, ours: true });
  const theirs = (body: string) => ({ body, ours: false });

  test('governor\'s unreadied comment with nothing after it but governor\'s own holds the ticket', () => {
    assert.equal(heldUnreadied([theirs('Filed.'), ours(held)]), true);
    assert.equal(heldUnreadied([ours(held), ours('<!-- governor:dispatched x -->')]), true);
  });

  test('a person\'s comment after it is an answer', () => {
    assert.equal(heldUnreadied([ours(held), theirs('Still stands, rewrite the spec.')]), false);
  });

  test('only the newest unreadied comment counts: an answer to an earlier one does not free a later hold', () => {
    assert.equal(heldUnreadied([ours(held), theirs('Still stands.'), ours(held)]), true);
  });

  test('no marker, or the marker in a comment governor did not post, holds nothing', () => {
    assert.equal(heldUnreadied([]), false);
    assert.equal(heldUnreadied([ours('Its work will not land as planned.')]), false);
    assert.equal(heldUnreadied([theirs(held)]), false);
  });
});
