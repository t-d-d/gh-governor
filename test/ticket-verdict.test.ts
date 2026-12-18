/**
 * Whether a ticket may start, decided in one place (dispatch/ticket-verdict.mjs):
 * start, hold with why, or refuse with why. The selection, the claim's
 * second read and a blocker's close each take their verdict from it.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { rowVerdict, rulesOf, ticketVerdict, sayVerdict, saysOwn, type Verdict } from '../dispatch/ticket-verdict.mjs';
import { PICKUP_ROUTE_DROPPED } from '../dispatch/pickup.mjs';
import { WAIT_UNREADABLE_MARKER } from '../dispatch/waits.mjs';

const REPO = 'acme/factory';
const NOW = Date.parse('2026-09-25T12:00:00Z');
const LABELS = { ready: ['workflow: ready for development', 'mode: afk'], claim: 'workflow: under development', exclude: ['type: prd'] };
const READY = [...LABELS.ready];
const UNTIL = '2026-09-25T13:00:00.000Z';

const row = (over: Record<string, unknown> = {}) => ({ number: 7, state: 'open', labels: READY, association: 'MEMBER', author: 'alice', openBlockers: 0, ...over });

/** A reader over fixed answers, recording what was asked. */
const readerOf = (answers: { blockers?: Array<{ number: number; state: string }>; adds?: Array<{ label: string; actor: string; bot?: boolean }> } = {}) => {
  const asked: string[] = [];
  return {
    asked,
    reader: {
      blockers: async (n: number) => {
        asked.push(`blockers ${n}`);
        return answers.blockers ?? [];
      },
      labelAdds: async (n: number) => {
        asked.push(`labelAdds ${n}`);
        return answers.adds ?? [];
      },
    },
  };
};

const verdictOf = (ticket: ReturnType<typeof row>, reader = readerOf().reader, rules: Record<string, unknown> = {}) =>
  ticketVerdict({ reader: reader as never, repo: REPO, ticket, rules: { labels: LABELS, ...rules }, now: NOW });

describe('fitness: one module decides whether a ticket may start (ticket-readiness.md)', () => {
  test('an open ready ticket nothing holds starts', async () => {
    assert.deepEqual(await verdictOf(row()), { verdict: 'start' });
  });

  test('a closed ticket, or one whose labels do not read ready, is refused', async () => {
    assert.deepEqual(await verdictOf(row({ state: 'closed' })), { verdict: 'refuse', why: 'closed' });
    assert.deepEqual(await verdictOf(row({ labels: ['mode: afk'] })), { verdict: 'refuse', why: 'labels', labels: 'not-ready' });
    assert.deepEqual(await verdictOf(row({ labels: [...READY, 'workflow: under development'] })), { verdict: 'refuse', why: 'labels', labels: 'claimed' });
    assert.deepEqual(await verdictOf(row({ labels: [...READY, 'Type: PRD'] })), { verdict: 'refuse', why: 'labels', labels: 'excluded' });
  });

  test('its own Blocked until: line holds it, whoever wrote it and whatever the switches say', async () => {
    assert.deepEqual(await verdictOf(row({ wait: { until: '2026-09-26' } })), { verdict: 'hold', why: 'line', until: '2026-09-26' });
    assert.deepEqual(await verdictOf(row({ wait: { until: '2026-09-20' } })), { verdict: 'start' });
  });

  test('a line governor cannot read holds it too, ahead of any other hold', async () => {
    assert.deepEqual(await verdictOf(row({ wait: { unreadable: 'soon' }, openBlockers: 2, association: 'NONE' }), readerOf().reader, { failed: new Map([[7, UNTIL]]) }), { verdict: 'hold', why: 'unreadable', value: 'soon' });
  });

  test('an open blocker holds it, by its summary or, with none, by its rows', async () => {
    assert.deepEqual(await verdictOf(row({ openBlockers: 1 })), { verdict: 'hold', why: 'blocker', open: 1 });
    const { reader, asked } = readerOf({ blockers: [{ number: 3, state: 'open' }, { number: 4, state: 'closed' }] });
    assert.deepEqual(await verdictOf(row({ openBlockers: undefined }), reader), { verdict: 'hold', why: 'blocker', open: 1 });
    assert.deepEqual(asked, ['blockers 7']);
  });

  test('a ticket with a summary reads no rows', async () => {
    const { reader, asked } = readerOf();
    await verdictOf(row(), reader);
    assert.deepEqual(asked, []);
  });

  test('a failed launch holds it until its record ends', async () => {
    assert.deepEqual(await verdictOf(row(), readerOf().reader, { failed: new Map([[7, UNTIL]]) }), { verdict: 'hold', why: 'failed', until: UNTIL });
  });

  test('a label of a dropped byLabel entry holds it, in any case, whoever added it, and nothing more is read', async () => {
    const { reader, asked } = readerOf();
    assert.deepEqual(await verdictOf(row({ labels: [...READY, 'Needs: Mac'], openBlockers: undefined }), reader, { dropped: ['needs: mac'] }), { verdict: 'hold', why: 'dropped', labels: ['Needs: Mac'] });
    assert.deepEqual(asked, []);
    assert.deepEqual(await verdictOf(row(), readerOf().reader, { dropped: ['needs: mac'] }), { verdict: 'start' });
  });

  test('rulesOf gives the labels of the file\'s dropped entries', () => {
    const rules = rulesOf({ labels: LABELS, pickup: { dropped: [{ labels: ['needs: mac', 'needs: gpu'] }] } });
    assert.deepEqual(rules.dropped, ['needs: mac', 'needs: gpu']);
    assert.equal(rulesOf({ labels: LABELS }).dropped, undefined);
  });

  test('an author trust.task leaves out is refused, and nothing more is read', async () => {
    const { reader, asked } = readerOf();
    assert.deepEqual(await verdictOf(row({ association: 'NONE', author: 'someone', openBlockers: undefined }), reader), { verdict: 'refuse', why: 'stranger', stranger: { repo: REPO, issue: 7, association: 'NONE', author: 'someone' } });
    assert.deepEqual(await verdictOf(row({ association: 'COLLABORATOR', author: 'helper[bot]', openBlockers: undefined }), reader), { verdict: 'refuse', why: 'stranger', stranger: { repo: REPO, issue: 7, association: 'helper[bot]', author: 'helper[bot]' } }, 'a bot is refused as itself, never by its association');
    assert.deepEqual(asked, []);
  });

  test('ready labels only a template or a bot added are refused', async () => {
    const adds = READY.map((label) => ({ label, actor: 'labeller[bot]', bot: true }));
    const verdict = await verdictOf(row({ association: 'CONTRIBUTOR', author: 'someone' }), readerOf({ adds }).reader, { by: ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR'] });
    assert.equal(verdict.verdict, 'refuse');
    assert.equal('why' in verdict && verdict.why, 'outsider');
  });

  test('a ready label a person outside trust.start added last is refused', async () => {
    const adds = READY.map((label) => ({ label, actor: 'alice' }));
    const verdict = await verdictOf(row({ association: 'COLLABORATOR' }), readerOf({ adds }).reader, { start: ['OWNER', 'MEMBER'] });
    assert.equal('why' in verdict && verdict.why, 'unstarted');
  });

  test('a read that fails throws, and never reads as a verdict', async () => {
    const reader = { blockers: async () => { throw new Error('GitHub said 502'); }, labelAdds: async () => [] };
    await assert.rejects(verdictOf(row({ openBlockers: undefined }), reader as never), /502/);
  });

  test('rowVerdict answers from the row alone, and leaves the reads to the rest', () => {
    assert.equal(rowVerdict(row({ openBlockers: undefined }), { labels: LABELS }, NOW), null);
    assert.deepEqual(rowVerdict(row({ openBlockers: 2 }), { labels: LABELS }, NOW), { verdict: 'hold', why: 'blocker', open: 2 });
  });
});

describe('sayVerdict posts the one refusal comment and logs', () => {
  test('a dropped entry\'s hold is logged at warn on its own event, with no comment', async () => {
    const logged: Array<Record<string, unknown>> = [];
    const verdict: Verdict = { verdict: 'hold', why: 'dropped', labels: ['needs: mac'] };
    assert.ok(saysOwn(verdict));
    await sayVerdict({ verdict, reader: {} as never, repo: REPO, issue: 7, rules: { labels: LABELS }, event: 'dispatch-pickup', log: (event, context = {}) => { logged.push({ event, ...context }); } });
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.event, PICKUP_ROUTE_DROPPED);
    assert.equal(logged[0]!.level, 'warn');
    assert.deepEqual(logged[0]!.labels, ['needs: mac']);
  });

  const said = async (verdict: Verdict) => {
    const lines: Array<[string, Record<string, unknown> | undefined]> = [];
    const posted: string[] = [];
    const reader = {
      allComments: async () => [],
      comment: async (_n: number, body: string) => { posted.push(body); },
      labelAdds: async () => READY.map((label) => ({ label, actor: 'alice' })),
    };
    await sayVerdict({ verdict, reader: reader as never, repo: REPO, issue: 7, rules: { labels: LABELS }, event: 'dispatch-pickup', log: (event, context) => { lines.push([event, context]); } });
    return { lines, posted };
  };

  test('a start, a blocker and a date still to come say nothing', async () => {
    for (const verdict of [{ verdict: 'start' }, { verdict: 'hold', why: 'blocker', open: 1 }, { verdict: 'hold', why: 'line', until: '2026-09-26' }, { verdict: 'refuse', why: 'closed' }] as Verdict[]) {
      assert.deepEqual(await said(verdict), { lines: [], posted: [] });
    }
  });

  test('a failed launch is logged at info, with no comment', async () => {
    const { lines, posted } = await said({ verdict: 'hold', why: 'failed', until: UNTIL });
    assert.equal(posted.length, 0);
    assert.equal(lines[0]?.[0], 'dispatch-pickup');
    assert.equal(lines[0]?.[1]?.level, 'info');
    assert.match(String(lines[0]?.[1]?.reason), /last launch started nothing/);
  });

  test('an unreadable line gets its one comment', async () => {
    const { posted } = await said({ verdict: 'hold', why: 'unreadable', value: 'soon' });
    assert.equal(posted.length, 1);
    assert.ok(posted[0]?.includes(WAIT_UNREADABLE_MARKER));
  });

  test('ready labels no one with a say added are said on the path\'s own event too, not only on pickup\'s', async () => {
    const outsider = { repo: REPO, issue: 7, labels: READY, author: 'someone', association: 'NONE', addedBy: READY.map((label) => ({ label, actor: 'someone', bot: false })) };
    const lines: Array<[string, Record<string, unknown> | undefined]> = [];
    const reader = { allComments: async () => [], comment: async () => {} };
    await sayVerdict({ verdict: { verdict: 'refuse', why: 'outsider', outsider }, reader: reader as never, repo: REPO, issue: 7, rules: { labels: LABELS }, event: 'dispatch-claim', log: (event, context) => { lines.push([event, context]); } });
    const claim = lines.find(([event]) => event === 'dispatch-claim');
    assert.equal(claim?.[1]?.outcome, 'skipped', JSON.stringify(lines));
    assert.match(String(claim?.[1]?.reason), /ready label/);
  });

  test('on pickup\'s own event, ready labels no one with a say added are said once', async () => {
    const outsider = { repo: REPO, issue: 7, labels: READY, author: 'someone', association: 'NONE', addedBy: READY.map((label) => ({ label, actor: 'someone', bot: false })) };
    const { lines } = await said({ verdict: 'refuse', why: 'outsider', outsider });
    assert.equal(lines.filter(([event, context]) => event === 'dispatch-pickup' && context?.outcome === 'skipped').length, 1);
  });

  test('a stranger\'s ticket a person readied is logged at info and gets the refusal comment', async () => {
    const { lines, posted } = await said({ verdict: 'refuse', why: 'stranger', stranger: { repo: REPO, issue: 7, association: 'NONE', author: 'someone' } });
    assert.equal(lines[0]?.[1]?.level, 'info');
    assert.match(String(lines[0]?.[1]?.reason), /trust\.task/);
    assert.equal(posted.length, 1);
  });
});
