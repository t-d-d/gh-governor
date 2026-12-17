/**
 * A `Blocked until: blockers carry <label>` line: the ticket waits until
 * every blocker it is linked to carries the label, such as the
 * `deployed: <target>` label a shipping job adds
 * (https://github.com/t-d-d/gh-governor/issues/1195).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ticketStatus, waitOf } from '../scripts/lib/ready-work.mjs';
import { sayVerdict, ticketVerdict, type Verdict } from '../dispatch/ticket-verdict.mjs';
import { WAIT_CARRY_MARKER, WAIT_UNLINKED_MARKER, WAIT_UNREADABLE_MARKER } from '../dispatch/waits.mjs';

const REPO = 'acme/factory';
const NOW = Date.parse('2026-12-17T12:00:00Z');
const LABELS = { ready: ['workflow: ready for development', 'mode: afk'], claim: 'workflow: under development', exclude: ['type: prd'] };
const READY = [...LABELS.ready];
const LINE = 'Blocked until: blockers carry deployed: prod';
const WAIT = { carry: 'deployed: prod' };

describe('waitOf reads a line that waits for a label on the blockers', () => {
  test('the label is the rest of the line, trimmed', () => {
    assert.deepEqual(waitOf(`${LINE}\n\nThe check.`), { wait: WAIT });
    assert.deepEqual(waitOf('blocked UNTIL:  Blockers  Carry   deployed: prod  \r\n'), { wait: WAIT });
    assert.deepEqual(waitOf('Blocked until: blockers carry shipped'), { wait: { carry: 'shipped' } });
  });

  test('a line that ends after `blockers carry` is unreadable', () => {
    assert.deepEqual(waitOf('Blocked until: blockers carry'), { wait: { unreadable: 'blockers carry' } });
    assert.deepEqual(waitOf('Blocked until: blockers carry   '), { wait: { unreadable: 'blockers carry' } });
  });

  test('anything else that is not a date is unreadable, as before', () => {
    for (const value of ['blockers carrying deployed: prod', 'blocker carry deployed: prod', 'deployed: prod']) {
      assert.deepEqual(waitOf(`Blocked until: ${value}`), { wait: { unreadable: value } }, value);
    }
  });
});

/** What holds an open ticket, as `ticketStatus` reads it. */
const holdsOf = (...args: Parameters<typeof ticketStatus>) => {
  const status = ticketStatus(...args);
  return status.open ? status.holds : null;
};

const completed = (number: number, labels: string[] = []) => ({ number, state: 'closed', reason: 'completed', labels });

describe('ticketStatus holds a ticket whose line names a label its blockers lack', () => {
  const rules = (blockers?: Array<{ number: number, state: string, reason?: string, labels?: string[] }>) => ({ labels: LABELS, now: NOW, ...(blockers === undefined ? {} : { blockers }) });
  const ticket = (over: Record<string, unknown> = {}) => ({ state: 'open', labels: READY, openBlockers: 0, totalBlockers: 1, wait: WAIT, ...over });

  test('a blocker closed as completed without the label holds it', () => {
    assert.deepEqual(ticketStatus(ticket(), rules([completed(4)])), { open: true, labels: 'ready', holds: ['carry'] });
  });

  test('the label in any case frees it', () => {
    assert.deepEqual(ticketStatus(ticket(), rules([completed(4, ['Deployed: PROD'])])), { open: true, labels: 'ready', holds: [] });
  });

  test('two blockers hold it until both carry the label', () => {
    const two = ticket({ totalBlockers: 2 });
    assert.deepEqual(holdsOf(two, rules([completed(4, ['deployed: prod']), completed(5)])), ['carry']);
    assert.deepEqual(holdsOf(two, rules([completed(4, ['deployed: prod']), completed(5, ['deployed: prod'])])), []);
  });

  test('a blocker closed as not planned needs no label', () => {
    assert.deepEqual(holdsOf(ticket(), rules([{ number: 4, state: 'closed', reason: 'not_planned', labels: [] }])), []);
  });

  test('only a blocker closed as completed needs the label; one closed as a duplicate does not, and one with no close reason does', () => {
    assert.deepEqual(holdsOf(ticket(), rules([{ number: 4, state: 'closed', reason: 'duplicate', labels: [] }])), []);
    assert.deepEqual(holdsOf(ticket(), rules([{ number: 4, state: 'closed', labels: [] }])), ['carry']);
  });

  test('with no dependency summary and no rows, governor cannot tell no blocker from one it cannot see, and holds it', () => {
    assert.deepEqual(holdsOf(ticket({ totalBlockers: undefined }), rules([])), ['carry']);
    assert.deepEqual(holdsOf(ticket({ totalBlockers: undefined }), rules([completed(4, ['deployed: prod'])])), []);
  });

  test('a blocker governor cannot see holds it', () => {
    assert.deepEqual(holdsOf(ticket({ totalBlockers: 2 }), rules([completed(4, ['deployed: prod'])])), ['carry']);
  });

  test('with no blocker, the line holds nothing', () => {
    assert.deepEqual(holdsOf(ticket({ totalBlockers: 0 }), rules([])), []);
  });

  test('blocker rows not read hold it: the line cannot be judged without them', () => {
    assert.deepEqual(holdsOf(ticket(), rules()), ['carry']);
  });

  test('the line holds only a ticket ready or not ready by its labels', () => {
    assert.deepEqual(holdsOf(ticket({ labels: ['mode: afk'] }), rules([completed(4)])), ['carry']);
    assert.deepEqual(holdsOf(ticket({ labels: [...READY, LABELS.claim] }), rules([completed(4)])), []);
  });
});

/** A reader over fixed answers, recording what was asked. */
const readerOf = (blockers: Array<Record<string, unknown>> = []) => {
  const asked: string[] = [];
  return {
    asked,
    reader: {
      blockers: async (n: number) => { asked.push(`blockers ${n}`); return blockers; },
      labelAdds: async () => READY.map((label) => ({ label, actor: 'alice' })),
    },
  };
};

const row = (over: Record<string, unknown> = {}) => ({ number: 7, state: 'open', labels: READY, association: 'MEMBER', author: 'alice', openBlockers: 0, totalBlockers: 1, wait: WAIT, ...over });

const verdictOf = (ticket: ReturnType<typeof row>, reader: unknown) =>
  ticketVerdict({ reader: reader as never, repo: REPO, ticket, rules: { labels: LABELS }, now: NOW });

describe('fitness: one module decides whether a ticket may start (ticket-readiness.md): the line\'s label on the blockers', () => {
  test('a blocker without the label holds the ticket, named in the verdict', async () => {
    const { reader, asked } = readerOf([completed(4)]);
    assert.deepEqual(await verdictOf(row(), reader), { verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [{ number: 4 }], open: 0, hidden: 0 });
    assert.deepEqual(asked, ['blockers 7']);
  });

  test('every blocker carrying it starts the ticket', async () => {
    assert.deepEqual(await verdictOf(row(), readerOf([completed(4, ['deployed: prod'])]).reader), { verdict: 'start' });
  });

  test('a blocker in another repo is named by its repo', async () => {
    const verdict = await verdictOf(row(), readerOf([{ ...completed(4), repo: 'acme/other' }]).reader);
    assert.deepEqual(verdict, { verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [{ number: 4, repo: 'acme/other' }], open: 0, hidden: 0 });
  });

  test('a blocker governor cannot see holds the ticket', async () => {
    assert.deepEqual(await verdictOf(row({ totalBlockers: 2 }), readerOf([completed(4, ['deployed: prod'])]).reader), { verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [], open: 0, hidden: 1 });
  });

  test('a ticket with no dependency summary and no rows is held, and the verdict says its blockers were not counted', async () => {
    assert.deepEqual(await verdictOf(row({ totalBlockers: undefined }), readerOf([]).reader), { verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [], open: 0, hidden: 0, uncounted: true });
  });

  test('a ticket with the line and no blocker starts, and the verdict says the line held nothing', async () => {
    assert.deepEqual(await verdictOf(row({ totalBlockers: 0 }), readerOf([]).reader), { verdict: 'start', unlinked: 'deployed: prod' });
  });

  test('an open blocker by the summary holds it first, and no rows are read', async () => {
    const { reader, asked } = readerOf([completed(4)]);
    assert.deepEqual(await verdictOf(row({ openBlockers: 1 }), reader), { verdict: 'hold', why: 'blocker', open: 1 });
    assert.deepEqual(asked, []);
  });

  test('a ticket without the line reads no rows where it has a summary', async () => {
    const { reader, asked } = readerOf([completed(4)]);
    assert.deepEqual(await verdictOf(row({ wait: undefined }), reader), { verdict: 'start' });
    assert.deepEqual(asked, []);
  });
});

describe('sayVerdict says a held line once', () => {
  const said = async (verdict: Verdict, thread: Array<{ body: string }> = []) => {
    const lines: Array<[string, Record<string, unknown> | undefined]> = [];
    const posted: string[] = [];
    const told: string[] = [];
    const reader = {
      allComments: async () => thread,
      comment: async (_n: number, body: string) => { posted.push(body); },
    };
    await sayVerdict({ verdict, reader: reader as never, repo: REPO, issue: 7, rules: { labels: LABELS }, event: 'dispatch-pickup', log: (event, context) => { lines.push([event, context]); }, tell: async (_n: number, text: string) => { told.push(text); } });
    return { lines, posted, told };
  };

  test('with every blocker closed, one comment names the label and each blocker that lacks it or cannot be seen, and the spec owner hears it', async () => {
    const { posted, told } = await said({ verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [{ number: 4 }, { number: 9, repo: 'acme/other' }], open: 0, hidden: 1 });
    assert.equal(posted.length, 1);
    const [text = ''] = posted;
    assert.ok(text.includes(WAIT_CARRY_MARKER));
    assert.match(text, /`deployed: prod`/);
    assert.match(text, /#4/);
    assert.match(text, /acme\/other#9/);
    assert.match(text, /cannot see/);
    assert.match(text, /delet/i);
    assert.deepEqual(told, posted);
  });

  test('a ticket whose blockers GitHub did not count says so', async () => {
    const { posted } = await said({ verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [], open: 0, hidden: 0, uncounted: true });
    assert.match(String(posted[0]), /did not count/);
  });

  test('no second comment where the thread carries the marker', async () => {
    const { posted } = await said({ verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [{ number: 4 }], open: 0, hidden: 0 }, [{ body: `earlier\n${WAIT_CARRY_MARKER}` }]);
    assert.deepEqual(posted, []);
  });

  test('a blocker still open says nothing: its close comes first', async () => {
    assert.deepEqual((await said({ verdict: 'hold', why: 'carry', label: 'deployed: prod', lacking: [], open: 1, hidden: 0 })).posted, []);
  });

  test('a start whose line held nothing gets one comment saying the line needs a blocked by link', async () => {
    const { posted, told } = await said({ verdict: 'start', unlinked: 'deployed: prod' });
    assert.equal(posted.length, 1);
    assert.ok(posted[0]?.includes(WAIT_UNLINKED_MARKER));
    assert.match(String(posted[0]), /blocked by/);
    assert.deepEqual(told, posted);
    assert.deepEqual((await said({ verdict: 'start', unlinked: 'deployed: prod' }, [{ body: WAIT_UNLINKED_MARKER }])).posted, []);
  });

  test('`blockers carry` with no label is unreadable, and gets the unreadable comment', async () => {
    const { wait } = waitOf('Blocked until: blockers carry');
    const verdict = await verdictOf(row({ wait }), readerOf([completed(4)]).reader);
    assert.deepEqual(verdict, { verdict: 'hold', why: 'unreadable', value: 'blockers carry' });
    assert.ok((await said(verdict)).posted[0]?.includes(WAIT_UNREADABLE_MARKER));
  });
});
