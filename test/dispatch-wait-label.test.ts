/**
 * The wait label: with a repo's `waits.label` set, the hourly fire takes the
 * label off each open ticket whose `Blocked until:` date has passed. It
 * leaves it on a ticket whose date is still to come or whose line governor
 * cannot read. A ticket with no line loses it only where governor's App
 * added it last, since a repo may use the same label for waits a routine
 * clears. The same fire adds the label to each ready ticket
 * its sweep read that its line holds and that lacks the label.
 *
 * Where the turn runs the pass, before its sweep, is test/dispatch-turn.test.ts.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WAIT_LABEL, WAIT_PROMPT, addWaitLabels, clearWaitLabels, waitPrompt } from '../dispatch/waits.mjs';
import { waitOf } from '../scripts/lib/ready-work.mjs';
import { planSchedule } from '../scripts/lib/dispatch-router.mjs';

const REPO = 'acme/factory';
const LABEL = 'waiting';
const NOW = Date.parse('2026-09-25T12:00:00Z');

type Row = { number: number; labels: string[]; wait?: ReturnType<typeof waitOf>['wait'] };

/** A ticket carrying the label, whose body is `body`. */
const row = (number: number, body: string): Row => ({ number, labels: [LABEL, 'enhancement'], ...waitOf(body) });

/** A reader listing `rows` for the label, recording each removal. */
const readerOf = (rows: Row[], over: Record<string, unknown> = {}) => {
  const asked: string[][] = [];
  const removed: Array<{ issue: number; label: string }> = [];
  const reader = {
    readyIssues: async (labels: readonly string[]) => { asked.push([...labels]); return rows; },
    removeLabel: async (issue: number, label: string) => { removed.push({ issue, label }); },
    labelAdds: async (_issue: number): Promise<Array<{ label: string; at: string; actor: string; ours?: boolean }>> => [],
    ...over,
  };
  return { reader, asked, removed };
};

const logged: Array<{ event: string; context: Record<string, unknown> | undefined }> = [];
const log = (event: string, context?: Record<string, unknown>) => { logged.push({ event, context }); };

describe('clearWaitLabels: the hourly fire\'s pass over a repo\'s wait label', () => {
  test('takes the label off a ticket whose date has passed, and lists the tickets by the label alone', async () => {
    const { reader, asked, removed } = readerOf([row(7, 'Blocked until: 2026-09-20\n\nThe rest.')]);
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(asked, [[LABEL]]);
    assert.deepEqual(removed, [{ issue: 7, label: LABEL }]);
    assert.deepEqual(result, { cleared: [7], unread: [] });
  });

  test('a time of day that has passed today frees it; one still to come today does not', async () => {
    const { reader, removed } = readerOf([row(7, 'Blocked until: 2026-09-25 11:00'), row(8, 'Blocked until: 2026-09-25 13:00')]);
    await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(removed.map((r) => r.issue), [7]);
  });

  test('leaves the label on a date still to come, an unreadable line, a relative line and no line', async () => {
    const { reader, removed } = readerOf([
      row(7, 'Blocked until: 2026-10-01'),
      row(8, 'Blocked until: next week'),
      row(9, 'Blocked until: 3 days after #12 closes'),
      row(10, 'Waits on the vendor.'),
    ]);
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(removed, []);
    assert.deepEqual(result, { cleared: [], unread: [] });
  });

  test('takes the label off a ticket with no line where governor\'s App added it last, and reads no events for a ticket with a line', async () => {
    logged.length = 0;
    const read: number[] = [];
    const { reader, removed } = readerOf([row(7, 'The line was deleted.'), row(8, 'Blocked until: next week')], {
      labelAdds: async (issue: number) => { read.push(issue); return [{ label: LABEL.toUpperCase(), at: '2026-09-20T00:00:00Z', actor: 'governor-app[bot]', ours: true }]; },
    });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(read, [7]);
    assert.deepEqual(removed, [{ issue: 7, label: LABEL }]);
    assert.deepEqual(result, { cleared: [7], unread: [] });
    assert.match(String(logged.find((l) => l.context?.issue === 7)?.context?.outcome), /governor added it/);
  });

  test('leaves the label on a ticket with no line where a person added it last, or where no add of it is on record', async () => {
    const adds: Record<number, Array<{ label: string; at: string; actor: string; ours: boolean }>> = {
      7: [{ label: LABEL, at: '2026-09-20T00:00:00Z', actor: 'octocat', ours: false }],
      8: [
        { label: LABEL, at: '2026-09-18T00:00:00Z', actor: 'governor-app[bot]', ours: true },
        { label: LABEL, at: '2026-09-20T00:00:00Z', actor: 'octocat', ours: false },
      ],
      9: [{ label: 'enhancement', at: '2026-09-20T00:00:00Z', actor: 'governor-app[bot]', ours: true }],
    };
    const { reader, removed } = readerOf([row(7, 'No line.'), row(8, 'No line.'), row(9, 'No line.')], {
      labelAdds: async (issue: number) => adds[issue] ?? [],
    });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(removed, []);
    assert.deepEqual(result, { cleared: [], unread: [] });
  });

  test('reads no events for a row that does not show the label', async () => {
    const read: number[] = [];
    const { reader, removed } = readerOf([{ number: 7, labels: ['enhancement'] }], {
      labelAdds: async (issue: number) => { read.push(issue); return [{ label: LABEL, at: '2026-09-20T00:00:00Z', actor: 'governor-app[bot]', ours: true }]; },
    });
    await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(read, []);
    assert.deepEqual(removed, []);
  });

  test('a ticket whose label events cannot be read keeps the label, logged at error and returned as unread, and the others still go', async () => {
    logged.length = 0;
    const { reader, removed } = readerOf([row(7, 'No line.'), row(8, 'Blocked until: 2026-09-20')], {
      labelAdds: async () => { throw new Error('HTTP 502'); },
    });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(removed, [{ issue: 8, label: LABEL }]);
    assert.deepEqual(result.cleared, [8]);
    assert.equal(result.unread.length, 1);
    assert.match(result.unread[0]!.error, /wait label #7: HTTP 502/);
    assert.equal(logged.find((l) => l.context?.issue === 7)?.context?.level, 'error');
  });

  test('a list that cannot be read is logged at error and returned as unread; nothing is removed', async () => {
    logged.length = 0;
    const { reader, removed } = readerOf([], { readyIssues: async () => { throw new Error('HTTP 502'); } });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(removed, []);
    assert.equal(result.unread.length, 1);
    assert.match(result.unread[0]!.error, /HTTP 502/);
    assert.equal(logged.at(-1)?.context?.level, 'error');
  });

  test('a removal that fails is logged and returned as unread, and the others still go', async () => {
    const removed: number[] = [];
    const { reader } = readerOf([row(7, 'Blocked until: 2026-09-20'), row(8, 'Blocked until: 2026-09-21')], {
      removeLabel: async (issue: number) => { if (issue === 7) throw new Error('HTTP 500'); removed.push(issue); },
    });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(removed, [8]);
    assert.deepEqual(result.cleared, [8]);
    assert.equal(result.unread.length, 1);
    assert.match(result.unread[0]!.error, /#7/);
  });

  test('a removal that fails on a ticket with no line that governor labelled is logged at error and returned as unread', async () => {
    logged.length = 0;
    const { reader } = readerOf([row(7, 'The line was deleted.')], {
      labelAdds: async () => [{ label: LABEL, at: '2026-09-20T00:00:00Z', actor: 'governor-app[bot]', ours: true }],
      removeLabel: async () => { throw new Error('HTTP 500'); },
    });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(result.cleared, []);
    assert.equal(result.unread.length, 1);
    assert.match(result.unread[0]!.error, /wait label #7: HTTP 500/);
    const line = logged.find((l) => l.context?.issue === 7)?.context;
    assert.equal(line?.level, 'error');
    assert.match(String(line?.reason), /governor added the label/);
  });

  test('a label already gone (404) counts as cleared', async () => {
    const { reader } = readerOf([row(7, 'Blocked until: 2026-09-20')], {
      removeLabel: async () => { throw Object.assign(new Error('Label does not exist'), { status: 404 }); },
    });
    const result = await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(result, { cleared: [7], unread: [] });
  });

  test('each outcome is logged under one event', async () => {
    logged.length = 0;
    const { reader } = readerOf([row(7, 'Blocked until: 2026-09-20')]);
    await clearWaitLabels({ reader, repo: REPO, label: LABEL, now: NOW, log });
    assert.deepEqual(logged.map((l) => l.event), [WAIT_LABEL]);
    assert.equal(logged[0]?.context?.issue, 7);
  });
});

describe('addWaitLabels: the hourly fire adds the label to a ready ticket its line holds', () => {
  /** A reader recording each add. */
  const adder = (fail: number[] = []) => {
    const added: Array<{ issue: number; labels: string[] }> = [];
    const reader = {
      addLabels: async (issue: number, labels: string[]) => {
        if (fail.includes(issue)) throw new Error('HTTP 500');
        added.push({ issue, labels });
      },
    };
    return { reader, added };
  };

  test('adds the label to each held ticket that lacks it, and writes nothing to one that carries it in any case', async () => {
    logged.length = 0;
    const { reader, added } = adder();
    const result = await addWaitLabels({ reader, repo: REPO, label: LABEL, held: [
      { issue: 7, labels: ['mode: afk'] },
      { issue: 8, labels: ['mode: afk', LABEL] },
      { issue: 9, labels: ['mode: afk', LABEL.toUpperCase()] },
    ], log });
    assert.deepEqual(added, [{ issue: 7, labels: [LABEL] }]);
    assert.deepEqual(result, { added: [7], unread: [] });
    assert.deepEqual(logged.map((l) => [l.event, l.context?.issue]), [[WAIT_LABEL, 7]]);
  });

  test('an add that fails is logged at error and returned as unread, and the others still go', async () => {
    logged.length = 0;
    const { reader, added } = adder([7]);
    const result = await addWaitLabels({ reader, repo: REPO, label: LABEL, held: [{ issue: 7, labels: [] }, { issue: 8, labels: [] }], log });
    assert.deepEqual(added.map((a) => a.issue), [8]);
    assert.deepEqual(result.added, [8]);
    assert.equal(result.unread.length, 1);
    assert.match(result.unread[0]!.error, /wait label #7: HTTP 500/);
    assert.equal(logged.find((l) => l.context?.issue === 7)?.context?.level, 'error');
  });

  test('a ticket GitHub says is gone (404 or 410) is no failure: logged at info, neither added nor unread', async () => {
    for (const status of [404, 410]) {
      logged.length = 0;
      const reader = { addLabels: async () => { throw Object.assign(new Error(`HTTP ${status}`), { status }); } };
      const result = await addWaitLabels({ reader, repo: REPO, label: LABEL, held: [{ issue: 7, labels: [] }], log });
      assert.deepEqual(result, { added: [], unread: [] });
      const line = logged.find((l) => l.context?.issue === 7);
      assert.ok(line !== undefined && line.context?.level === 'info', JSON.stringify(logged));
    }
  });

  test('the adds go side by side, so a slow one holds up no other', async () => {
    let inFlight = 0;
    let most = 0;
    const reader = { addLabels: async () => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
    } };
    const result = await addWaitLabels({ reader, repo: REPO, label: LABEL, held: [{ issue: 7, labels: [] }, { issue: 8, labels: [] }, { issue: 9, labels: [] }], log });
    assert.deepEqual(result.added, [7, 8, 9]);
    assert.equal(most, 3);
  });

  test('nothing held, nothing written', async () => {
    const { reader, added } = adder();
    assert.deepEqual(await addWaitLabels({ reader, repo: REPO, label: LABEL, held: [], log }), { added: [], unread: [] });
    assert.deepEqual(added, []);
  });
});

describe('planSchedule: the ready tickets the sweep read that their line holds', () => {
  const LABELS = { ready: ['mode: afk'], claim: 'claimed', claimRemoves: ['mode: afk'], exclude: ['type: prd'] };
  const ticket = (number: number, body: string, labels = ['mode: afk']) => ({ number, title: `Issue ${number}`, body, state: 'open', labels, created_at: `2026-09-${10 + number}T00:00:00Z`, openBlockers: 0, pull: false, association: 'MEMBER', ...waitOf(body) });
  const rows = [
    ticket(1, 'Blocked until: 2026-10-01'),
    ticket(2, 'Blocked until: next week'),
    ticket(3, 'Blocked until: 2026-09-20'),
    ticket(4, 'No line.'),
    ticket(5, 'Blocked until: 2026-10-01', ['enhancement']),
    ticket(6, 'Blocked until: 2026-10-01', ['mode: afk', 'claimed']),
    ticket(7, 'Blocked until: 2026-10-01', ['mode: afk', 'type: prd']),
    ticket(8, 'Blocked until: 2026-09-25 13:00', ['mode: afk', LABEL]),
  ];
  const reader = { readyIssues: async () => rows, ticket: async (n: number) => rows.find((r) => r.number === n)!, blockers: async () => [], labelAdds: async () => [] };

  test('lists each ready ticket held by a date still to come or a line it cannot read, with its labels', async () => {
    const refused: Array<{ repo: string; issue: number; labels: readonly string[]; verdict: { verdict: string; why?: string } }> = [];
    await planSchedule({ sources: [{ repo: REPO, reader: reader as never, labels: LABELS }], cap: 0, now: NOW, refused: refused as never });
    const waiting = refused.filter(({ verdict }) => verdict.why === 'line' || verdict.why === 'unreadable').map(({ repo, issue, labels }) => ({ repo, issue, labels }));
    assert.deepEqual(waiting, [
      { repo: REPO, issue: 1, labels: ['mode: afk'] },
      { repo: REPO, issue: 2, labels: ['mode: afk'] },
      { repo: REPO, issue: 8, labels: ['mode: afk', LABEL] },
    ]);
  });
});

describe('waitPrompt: the line every session is told about making a ticket wait', () => {
  test('without a label it is the plain line', () => {
    assert.equal(waitPrompt(undefined), WAIT_PROMPT);
  });

  test('with a label it names it, and says governor takes it off at the date', () => {
    const said = waitPrompt(LABEL);
    assert.ok(said.startsWith(WAIT_PROMPT), said);
    assert.ok(said.includes(`\`${LABEL}\``), said);
  });
});
