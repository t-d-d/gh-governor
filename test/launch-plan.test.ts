/**
 * `launchPlan` (dispatch/launch-plan.mjs) starts what a planner planned: it
 * claims each picked-up ticket, starts its session through the launcher's
 * `start`, moves the launch's record through `started`, and then marks the
 * ticket or releases it. A failed launch that holds its repo skips the
 * repo's later launches, the turn's clock cuts the rest, and the plan's
 * `done` hears what ran and what was left. A claim no marker covers is
 * logged stranded, whatever the loop threw. These tests hand it a plan and
 * fakes, not the turn harness.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CAP_ZERO_REASON, CLAIM_STRANDED, REPO_SKIPPED, ROUTINE_REFUSED, launchPlan } from '../dispatch/launch-plan.mjs';
import { LAUNCH_TIMEOUT_MS, latestStart, turnClock } from '../dispatch/clock.mjs';
import { readConfig } from '../dispatch/repo-config.mjs';
import { PICKUP_FAILED_HOLD_MS, PICKUP_FAILED_UNRECORDED, PICKUP_ROUTE_DROPPED, PICKUP_ROUTE_UNCOUNTED } from '../dispatch/pickup.mjs';
import { repoServed } from '../dispatch/repos.mjs';
import { LAUNCH_FAILED_EVENT, LAUNCH_FAILED_MARKER } from '../dispatch/launch-failed.mjs';
import { SPEC_OWNER } from '../dispatch/deliveries.mjs';
import { relinkSession } from '../dispatch/webhook/subscribe.mjs';
import { HELD_EVENT, HELD_MARKER } from '../dispatch/held.mjs';
import { dispatchMarker } from '../dispatch/webhook/fire.mjs';
import { factoryFile } from './helpers/factory.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const REPO = 'acme/factory';
const OTHER = 'acme/other';
const NOW = Date.parse('2026-09-25T12:00:00Z');

/** A turn's clock, started `ago` ms before NOW, read at NOW. */
const clockFrom = (ago = 0) => {
  let t = NOW - ago;
  const clock = turnClock(() => t);
  t = NOW;
  return clock;
};
const CONFIG = (() => {
  const read = readConfig(factoryFile('.github/governor.json'));
  assert.ok(read.ok);
  return read.config;
})();
const { ready: READY, claim: CLAIM } = CONFIG.labels;
const URL_OF = (n: number) => `https://claude.ai/code/session_${n}`;

type Logged = { event: string } & Record<string, unknown>;
type Write = { repo: string, op: string, issue?: number, labels?: string[], label?: string, text?: string };
type Started = { outcome: string, sessionUrl: string | null, status: number | null, output: string, refused?: boolean, missing?: string[] };

/** A `TurnContext` with fakes, and what `launchPlan` did through it. */
const context = (over: {
  labels?: (repo: string, issue: number) => string[],
  launched?: (asked: Record<string, unknown>) => Started,
  failWrite?: (write: Write) => boolean,
  failRecord?: boolean,
  comments?: (issue: number) => Array<{ id: number, body: string, created_at: string, ours: boolean }>,
  stopped?: (session: string) => Promise<{ archived: boolean, branches: string[] } | null>,
  config?: typeof CONFIG,
  reader?: Record<string, unknown>,
} = {}) => {
  const logged: Logged[] = [];
  /** The failed-launch records put, each with what the ticket's labels had been written by then. */
  const held: Array<{ repo: string, issue: number, until: string, writesBefore: number }> = [];
  const writes: Write[] = [];
  const asked: Array<Record<string, unknown>> = [];
  /** Each session whose record the claim read, with its repo. */
  const looked: Array<{ repo: string, session: string }> = [];
  const write = async (w: Write) => {
    writes.push(w);
    if (over.failWrite?.(w) === true) throw new Error(`${w.op} refused`);
  };
  const ctx = {
    readerFor: async (repo: string) => ({
      ticket: async (issue: number) => ({ number: issue, title: `Issue ${issue}`, body: '', state: 'open', labels: over.labels?.(repo, issue) ?? READY, pull: false, association: 'MEMBER', openBlockers: 0 }),
      blockers: async () => [],
      ensureLabel: (label: string) => write({ repo, op: 'ensure', label }),
      addLabels: (issue: number, labels: string[]) => write({ repo, op: 'add', issue, labels }),
      removeLabel: (issue: number, label: string) => write({ repo, op: 'remove', issue, label }),
      comment: (issue: number, text: string) => write({ repo, op: 'comment', issue, text }),
      allComments: async (issue: number) => over.comments?.(issue) ?? [],
      issue: async (issue: number) => ({ number: issue, body: 'The spec.', pull: false }),
      updateIssue: (issue: number, { body }: { body: string }) => write({ repo, op: 'body', issue, text: body }),
      ...over.reader,
    }),
    configOf: () => over.config ?? CONFIG,
    start: async (a: Record<string, unknown>) => {
      asked.push(a);
      return over.launched?.(a) ?? { outcome: 'dispatched', sessionUrl: URL_OF(Number(a.issue ?? 0)), status: 0, output: '' };
    },
    stopped: (repo: string) => async (session: string) => {
      looked.push({ repo, session });
      return over.stopped === undefined ? { archived: true, branches: [] } : over.stopped(session);
    },
    claims: new Set<string>(),
    now: () => NOW,
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
    state: {
      recordFailedLaunch: async (repo: string, issue: number, until: string) => {
        if (over.failRecord === true) throw new Error('ProvisionedThroughputExceededException');
        held.push({ repo, issue, until, writesBefore: writes.length });
      },
    },
  };
  return { ctx: ctx as unknown as Parameters<typeof launchPlan>[1], logged, writes, asked, held, looked };
};

/** A planned launch of a picked-up ticket. */
const ticket = (issue: number, repo = REPO, extra: Record<string, unknown> = {}) => ({
  repo, issue, claim: true, holdsRepo: true, asked: { prompt: `work on #${issue}`, sessionName: `ticket-${issue}`, issue }, ...extra,
});

type Plan = Parameters<typeof launchPlan>[0];

/** A plan of `launches`, with `done` where given. */
const plan = (launches: unknown[], done?: (ran: { dispatched: unknown[], left: unknown[] }) => Promise<void>) => ({ launches, unread: [], ...(done === undefined ? {} : { done }) }) as unknown as Plan;

describe('launchPlan starts every launch a plan holds', () => {
  test('a ticket carrying its ready labels in another case has each removed by the name it carries', async () => {
    const carried = READY.map((label) => label.toUpperCase());
    const { ctx, writes } = context({ labels: () => carried });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    const removed = writes.filter((w) => w.issue === 5 && w.op === 'remove').map((w) => w.label);
    assert.deepEqual(removed, CONFIG.labels.claimRemoves.map((label) => label.toUpperCase()));
  });

  test('a picked-up ticket is claimed, launched on its repo, recorded, and marked', async () => {
    const { ctx, logged, writes, asked } = context();
    const started: Array<{ outcome: Started, firedAt: string }> = [];
    const ran = await launchPlan(plan([ticket(5, REPO, { started: async (outcome: Started, firedAt: string) => { started.push({ outcome, firedAt }); } })]), ctx, clockFrom());
    assert.deepEqual(writes.slice(0, 3), [
      { repo: REPO, op: 'ensure', label: CLAIM },
      { repo: REPO, op: 'add', issue: 5, labels: [CLAIM] },
      ...CONFIG.labels.claimRemoves.map((label) => ({ repo: REPO, op: 'remove', issue: 5, label })),
    ]);
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }]);
    assert.equal(started.length, 1);
    assert.equal(started[0]!.firedAt, new Date(NOW).toISOString());
    const marker = writes.at(-1)!;
    assert.equal(marker.op, 'comment');
    assert.match(marker.text!, new RegExp(URL_OF(5)));
    assert.ok(logged.some((l) => l.event === 'dispatch-launch' && l.issue === 5 && l.sessionUrl === URL_OF(5) && l.sessionName === 'ticket-5'));
    assert.deepEqual(ran.map(({ repo, issue, outcome, sessionUrl }) => ({ repo, issue, outcome, sessionUrl })), [{ repo: REPO, issue: 5, outcome: 'dispatched', sessionUrl: URL_OF(5) }]);
    assert.equal(ctx.claims.size, 0);
    assert.ok(!logged.some((l) => l.event === CLAIM_STRANDED));
  });

  test('a spec session is not claimed and leaves no dispatch comment: its ticket\'s body names it as the owner', async () => {
    const { ctx, writes } = context();
    await launchPlan(plan([ticket(6, REPO, { claim: false, holdsRepo: false })]), ctx, clockFrom());
    assert.deepEqual(writes.map((w) => w.op), ['body']);
    assert.equal(writes[0]!.text, relinkSession('The spec.', URL_OF(6)));
  });

  test('a spec session whose body write is refused is logged at error, and the plan goes on', async () => {
    const { ctx, logged } = context({ failWrite: (w) => w.op === 'body' });
    const ran = await launchPlan(plan([ticket(6, REPO, { claim: false, holdsRepo: false }), ticket(7)]), ctx, clockFrom());
    assert.deepEqual(ran.map((r) => r.issue), [6, 7]);
    const said = logged.find((l) => l.event === SPEC_OWNER);
    assert.equal(said?.level, 'error', JSON.stringify(logged));
    assert.equal(said?.issue, 6);
  });

  test('a ticket no longer ready is skipped untouched: no launch, and nothing in what ran', async () => {
    const { ctx, writes, asked, logged } = context({ labels: () => [CLAIM] });
    const ran = await launchPlan(plan([ticket(7)]), ctx, clockFrom());
    assert.deepEqual(writes, []);
    assert.deepEqual(asked, []);
    assert.deepEqual(ran, []);
    assert.ok(logged.some((l) => l.event === 'dispatch-claim' && l.outcome === 'skipped' && l.issue === 7));
  });

  test('a claim that fails is released, starts nothing, and reaches done as failed', async () => {
    const { ctx, writes, asked } = context({ failWrite: (w) => w.op === 'add' && w.labels?.[0] === CLAIM });
    let heard: { dispatched: unknown[], left: unknown[] } | undefined;
    const ran = await launchPlan(plan([ticket(8)], async (r) => { heard = r; }), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.ok(writes.some((w) => w.op === 'remove' && w.label === CLAIM), JSON.stringify(writes));
    assert.deepEqual(ran.map(({ outcome, issue }) => ({ outcome, issue })), [{ outcome: 'failed', issue: 8 }]);
    assert.equal(heard?.dispatched.length, 1);
  });

  test('a failed launch releases its ticket and skips its repo: its later launches reach done as left', async () => {
    const { ctx, writes, asked, logged } = context({ launched: (a) => (a.issue === 9 ? { outcome: 'failed', sessionUrl: null, status: 1, output: 'no' } : { outcome: 'dispatched', sessionUrl: URL_OF(Number(a.issue)), status: 0, output: '' }) });
    let heard: { dispatched: unknown[], left: Array<{ issue: number }> } | undefined;
    const ran = await launchPlan(plan([ticket(9), ticket(10), ticket(11, OTHER)], async (r) => { heard = r as typeof heard; }), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [9, 11]);
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'remove' && w.label === CLAIM), 'the claim comes off');
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'add' && JSON.stringify(w.labels) === JSON.stringify(CONFIG.labels.claimRemoves)), 'the ready labels go back');
    assert.ok(!writes.some((w) => w.issue === 9 && w.op === 'comment' && w.text!.includes('governor:dispatched')), 'no dispatch marker');
    assert.ok(logged.some((l) => l.event === REPO_SKIPPED && l.repo === REPO && l.issue === 9 && l.level === 'error'));
    assert.deepEqual(ran.map((r) => [r.issue, r.outcome]), [[9, 'failed'], [11, 'dispatched']]);
    assert.deepEqual(heard?.left.map((l) => l.issue), [10]);
  });

  // A ready label put back after a launch that started nothing queues a
  // selection fire like any other. The record keeps that fire from launching
  // the ticket again inside the hour, whoever's label it was, so it is put
  // before the labels go back.
  test('a failed launch puts the ticket\'s failed-launch record, an hour long, before its ready labels go back', async () => {
    const { ctx, writes, held } = context({ launched: () => ({ outcome: 'failed', sessionUrl: null, status: 1, output: 'no' }) });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.deepEqual(held.map(({ repo, issue, until }) => ({ repo, issue, until })), [{ repo: REPO, issue: 9, until: new Date(NOW + PICKUP_FAILED_HOLD_MS).toISOString() }]);
    assert.equal(PICKUP_FAILED_HOLD_MS, 60 * 60 * 1000, 'an hour');
    const putBack = writes.findIndex((w) => w.issue === 9 && w.op === 'add' && JSON.stringify(w.labels) === JSON.stringify(CONFIG.labels.claimRemoves));
    assert.ok(putBack >= held[0]!.writesBefore, 'the record stands before the labels go back');
  });

  test('a launch that started, or a ticket not claimed, puts no failed-launch record', async () => {
    const { ctx, held } = context();
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    const failing = context({ launched: () => ({ outcome: 'failed', sessionUrl: null, status: 1, output: 'no' }) });
    await launchPlan(plan([ticket(6, REPO, { claim: false })]), failing.ctx, clockFrom());
    assert.deepEqual([...held, ...failing.held], []);
  });

  // A claim that fails part way has taken a ready label off, and its release
  // puts it back, which queues a selection fire like any other. Without the
  // record that fire would claim again at once, and fail the same way.
  test('a claim that fails after taking a ready label off puts the failed-launch record before the labels go back', async () => {
    const { ctx, writes, held, asked } = context({ failWrite: (w) => w.op === 'remove' && w.label === CONFIG.labels.claimRemoves[0] });
    await launchPlan(plan([ticket(8)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.deepEqual(held.map(({ repo, issue, until }) => ({ repo, issue, until })), [{ repo: REPO, issue: 8, until: new Date(NOW + PICKUP_FAILED_HOLD_MS).toISOString() }]);
    const putBack = writes.findIndex((w) => w.issue === 8 && w.op === 'add' && JSON.stringify(w.labels) === JSON.stringify(CONFIG.labels.claimRemoves));
    assert.ok(putBack >= held[0]!.writesBefore, 'the record stands before the labels go back');
  });

  test('a failed-launch record that cannot be put is logged at error, and the ticket is still released', async () => {
    const { ctx, writes, logged } = context({ failRecord: true, launched: () => ({ outcome: 'failed', sessionUrl: null, status: 1, output: 'no' }) });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'remove' && w.label === CLAIM), 'released');
    const said = logged.find((l) => l.event === PICKUP_FAILED_UNRECORDED);
    assert.equal(said?.level, 'error', JSON.stringify(logged));
    assert.equal(said?.issue, 9);
  });

  test('with no time left for a launch at its budget, nothing starts and every launch reaches done as left', async () => {
    const { ctx, asked, logged } = context();
    let heard: { dispatched: unknown[], left: unknown[] } | undefined;
    const ran = await launchPlan(plan([ticket(12), ticket(13)], async (r) => { heard = r; }), ctx, clockFrom(latestStart(LAUNCH_TIMEOUT_MS) + 1));
    assert.deepEqual(asked, []);
    assert.deepEqual(ran, []);
    assert.equal(heard?.left.length, 2);
    assert.ok(logged.some((l) => l.event === 'dispatch-launch' && Array.isArray(l.undispatched) && l.undispatched.length === 2));
  });

  test('a routine the routines API refused moves no record and skips nothing', async () => {
    const periodic = { repo: REPO, issue: null, claim: false, holdsRepo: true, periodic: 'triage', asked: { prompt: 'triage', sessionName: 'triage' } };
    const { ctx, logged, asked } = context({ launched: (a) => (a.sessionName === 'triage' ? { outcome: 'failed', sessionUrl: null, status: null, output: 'refused', refused: true } : { outcome: 'dispatched', sessionUrl: URL_OF(14), status: 0, output: '' }) });
    let moved = 0;
    const ran = await launchPlan(plan([{ ...periodic, started: async () => { moved += 1; } }, ticket(14)]), ctx, clockFrom());
    assert.equal(moved, 0);
    assert.ok(logged.some((l) => l.event === ROUTINE_REFUSED && l.periodic === 'triage'));
    assert.deepEqual(asked.map((a) => a.sessionName), ['triage', 'ticket-14']);
    assert.deepEqual(ran.map((r) => r.issue), [14]);
  });

  test('a launch that printed no session leaves its claim stranded, logged once and cleared', async () => {
    const { ctx, logged, writes } = context({ launched: () => ({ outcome: 'unconfirmed', sessionUrl: null, status: 0, output: '' }) });
    await launchPlan(plan([ticket(15)]), ctx, clockFrom());
    assert.ok(writes.some((w) => w.op === 'comment' && w.issue === 15));
    assert.deepEqual(logged.filter((l) => l.event === CLAIM_STRANDED).map((l) => [l.repo, l.issue]), [[REPO, 15]]);
    assert.equal(ctx.claims.size, 0);
  });

  test('a launch that throws still logs the stranded claim, and the throw goes on', async () => {
    const { ctx, logged } = context({ launched: () => { throw new Error('launcher down'); } });
    await assert.rejects(launchPlan(plan([ticket(16)]), ctx, clockFrom()), /launcher down/);
    assert.deepEqual(logged.filter((l) => l.event === CLAIM_STRANDED).map((l) => l.issue), [16]);
    assert.equal(ctx.claims.size, 0);
  });

  // The spec owners' messages go once the loop ends. A send that hangs
  // until the deadline must not hold back the stranded-claim lines.
  test('a spec owner message that never returns still lets the stranded claim be logged', async () => {
    const owner = 'https://claude.ai/code/session_01SPECOWNER';
    const { ctx, logged } = context({ launched: (a) => (a.issue === 18 ? { outcome: 'unconfirmed', sessionUrl: null, status: 0, output: '' } : { outcome: 'dispatched', sessionUrl: URL_OF(Number(a.issue)), status: 0, output: '' }) });
    const reader = ctx.readerFor;
    const sent: string[] = [];
    Object.assign(ctx, {
      readerFor: async (repo: string) => {
        const r = await reader(repo);
        return { ...r, ticket: async (n: number) => ({ ...(await r.ticket(n)), body: `The spec.\n\n${owner}` }) };
      },
      delivery: () => ({ deliver: ({ session }: { session: string }) => { sent.push(session); return new Promise(() => {}); } }),
    });
    void launchPlan(plan([ticket(17), ticket(18)]), ctx, clockFrom());
    for (let i = 0; i < 20 && sent.length === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(sent, [owner]);
    assert.deepEqual(logged.filter((l) => l.event === CLAIM_STRANDED).map((l) => l.issue), [18]);
  });

  test('a launch that throws still sends the messages of the launches before it, and the throw goes on', async () => {
    const owner = 'https://claude.ai/code/session_01SPECOWNER';
    const { ctx } = context({ launched: (a) => { if (a.issue === 20) throw new Error('launcher down'); return { outcome: 'dispatched', sessionUrl: URL_OF(Number(a.issue)), status: 0, output: '' }; } });
    const reader = ctx.readerFor;
    const sent: Array<{ session: string, text: string }> = [];
    Object.assign(ctx, {
      readerFor: async (repo: string) => {
        const r = await reader(repo);
        return { ...r, ticket: async (n: number) => ({ ...(await r.ticket(n)), body: `The spec.\n\n${owner}` }) };
      },
      delivery: () => ({ deliver: async ({ session }: { session: string }, text: string) => { sent.push({ session, text }); return { ok: true, refused: false, error: null }; } }),
    });
    await assert.rejects(launchPlan(plan([ticket(19), ticket(20)]), ctx, clockFrom()), /launcher down/);
    assert.deepEqual(sent.map((s) => s.session), [owner]);
    assert.match(sent[0]!.text, /\[#19 .*\]\(https:\/\/github\.com\/acme\/factory\/issues\/19\) has \[a new builder\]\(https:\/\/claude\.ai\/code\/session_19\)/);
  });
});

describe('a ticket whose launch or claim failed is told so on its thread', () => {
  const FAILED = { outcome: 'failed', sessionUrl: null, status: 1, output: 'Error: Cloud session create failed: env_01SECRETENV account 4242' };
  const UNTIL = new Date(NOW + PICKUP_FAILED_HOLD_MS).toISOString();
  const said = (writes: Write[], issue: number) => writes.filter((w) => w.op === 'comment' && w.issue === issue && w.text!.startsWith(LAUNCH_FAILED_MARKER));

  test('a failed launch whose record was put gets one comment naming the hold\'s end and the launcher\'s log line', async () => {
    const { ctx, writes, held } = context({ launched: () => FAILED });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    const posted = said(writes, 9);
    assert.equal(posted.length, 1, JSON.stringify(writes));
    const text = posted[0]!.text!;
    assert.ok(text.startsWith(`${LAUNCH_FAILED_MARKER}${UNTIL} -->`));
    assert.match(text, /could not start a session/);
    assert.match(text, /no session is working on it/);
    assert.ok(text.includes(UNTIL));
    assert.match(text, /`dispatch-launcher-output`/);
    assert.ok(!text.includes('`dispatch-claim`'));
    assert.equal(held.length, 1);
  });

  test('the comment quotes none of the launcher\'s output', async () => {
    const { ctx, writes } = context({ launched: () => FAILED });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    const text = said(writes, 9)[0]!.text!;
    for (const piece of ['Cloud session create failed', 'env_01SECRETENV', '4242']) assert.ok(!text.includes(piece), piece);
  });

  test('a failed claim whose record was put gets one comment naming the claim\'s log line', async () => {
    const { ctx, writes } = context({ failWrite: (w) => w.op === 'remove' && w.label === CONFIG.labels.claimRemoves[0] });
    await launchPlan(plan([ticket(8)]), ctx, clockFrom());
    const posted = said(writes, 8);
    assert.equal(posted.length, 1, JSON.stringify(writes));
    assert.match(posted[0]!.text!, /`dispatch-claim`/);
    assert.ok(!posted[0]!.text!.includes('`dispatch-launcher-output`'));
  });

  test('a second failure, with no launch since, posts no second comment', async () => {
    const earlier = { id: 1, body: `${LAUNCH_FAILED_MARKER}2026-09-25T11:00:00.000Z -->\nGovernor could not start a session.`, created_at: '2026-09-25T10:00:00Z', ours: true };
    const person = { id: 2, body: 'Why has this not started?', created_at: '2026-09-25T11:30:00Z', ours: false };
    const { ctx, writes, logged } = context({ launched: () => FAILED, comments: () => [earlier, person] });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.deepEqual(said(writes, 9), []);
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'remove' && w.label === CLAIM), 'still released');
    assert.ok(logged.some((l) => l.event === LAUNCH_FAILED_EVENT && l.issue === 9 && l.outcome === 'already said'), JSON.stringify(logged));
  });

  test('a launch that started a session since the last failure ends the run: the next failure is said again', async () => {
    const earlier = { id: 1, body: `${LAUNCH_FAILED_MARKER}2026-09-24T11:00:00.000Z -->\nGovernor could not start a session.`, created_at: '2026-09-24T10:00:00Z', ours: true };
    const dispatched = { id: 2, body: '<!-- governor:dispatched 2026-09-24T12:00:00.000Z -->\nDispatched to https://claude.ai/code/session_01LATER at 2026-09-24T12:00:00.000Z.', created_at: '2026-09-24T12:00:00Z', ours: true };
    const { ctx, writes } = context({ launched: () => FAILED, comments: () => [earlier, dispatched] });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.equal(said(writes, 9).length, 1);
  });

  test('a failed-launch marker in someone else\'s comment is text: the failure is said', async () => {
    const copied = { id: 1, body: `${LAUNCH_FAILED_MARKER}2026-09-25T11:00:00.000Z -->`, created_at: '2026-09-25T10:00:00Z', ours: false };
    const { ctx, writes } = context({ launched: () => FAILED, comments: () => [copied] });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.equal(said(writes, 9).length, 1);
  });

  test('another governor comment since the failure does not end the run: only a dispatch marker does', async () => {
    const earlier = { id: 1, body: `${LAUNCH_FAILED_MARKER}2026-09-25T11:00:00.000Z -->\nGovernor could not start a session.`, created_at: '2026-09-25T10:00:00Z', ours: true };
    const review = { id: 2, body: 'Say what done means.\n<!-- governor:issue-review spec failure k -->', created_at: '2026-09-25T10:30:00Z', ours: true };
    const { ctx, writes, logged } = context({ launched: () => FAILED, comments: () => [earlier, review] });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.deepEqual(said(writes, 9), []);
    assert.ok(logged.some((l) => l.event === LAUNCH_FAILED_EVENT && l.issue === 9 && l.outcome === 'already said'), JSON.stringify(logged));
  });

  test('where the release failed, no comment is posted: the ticket is still claimed, so no fire tries it again', async () => {
    const { ctx, writes } = context({ launched: () => FAILED, failWrite: (w) => w.op === 'remove' && w.label === CLAIM });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.deepEqual(said(writes, 9), []);
  });

  test('where the record could not be put, no comment is posted', async () => {
    const { ctx, writes } = context({ failRecord: true, launched: () => FAILED });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.deepEqual(said(writes, 9), []);
  });

  test('a comment that fails is logged at error, and the release still runs', async () => {
    const { ctx, writes, logged } = context({ launched: () => FAILED, failWrite: (w) => w.op === 'comment' });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'remove' && w.label === CLAIM), 'released');
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'add' && JSON.stringify(w.labels) === JSON.stringify(CONFIG.labels.claimRemoves)), 'ready labels back');
    const line = logged.find((l) => l.event === LAUNCH_FAILED_EVENT && l.issue === 9);
    assert.equal(line?.level, 'error', JSON.stringify(logged));
  });

  test('a thread that cannot be read posts no comment, is logged at error, and the release still runs', async () => {
    // The claim reads the thread first, for a live builder; the failure
    // comment's own read is the second.
    let reads = 0;
    const { ctx, writes, logged } = context({ launched: () => FAILED, comments: () => { reads += 1; if (reads > 1) throw new Error('502'); return []; } });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.deepEqual(said(writes, 9), []);
    assert.ok(writes.some((w) => w.issue === 9 && w.op === 'remove' && w.label === CLAIM), 'released');
    assert.equal(logged.find((l) => l.event === LAUNCH_FAILED_EVENT && l.issue === 9)?.level, 'error');
  });

  test('the ticket\'s spec owner is told the comment', async () => {
    const owner = 'https://claude.ai/code/session_01SPECOWNER';
    const { ctx, writes } = context({ launched: () => FAILED });
    const reader = ctx.readerFor;
    const sent: Array<{ session: string, text: string }> = [];
    Object.assign(ctx, {
      readerFor: async (repo: string) => {
        const r = await reader(repo);
        return { ...r, ticket: async (n: number) => ({ ...(await r.ticket(n)), body: `The spec.\n\n${owner}` }) };
      },
      delivery: () => ({ deliver: async ({ session }: { session: string }, text: string) => { sent.push({ session, text }); return { ok: true, refused: false, error: null }; } }),
    });
    await launchPlan(plan([ticket(9)]), ctx, clockFrom());
    assert.equal(said(writes, 9).length, 1);
    assert.deepEqual(sent.map((s) => s.session), [owner]);
    assert.match(sent[0]!.text, /could not start a session/);
    assert.ok(!sent[0]!.text.includes(LAUNCH_FAILED_MARKER), 'the marker is governor\'s');
  });
});

// A claim label anyone can take off is the only thing that says a builder
// holds a ticket. The claim's second read also reads whether the session the
// ticket's newest dispatch comment names is still live, so a ready label put
// back under a running builder starts no second one.
describe('a ticket whose dispatched session is still live is not claimed', () => {
  const LIVE = 'https://claude.ai/code/session_01LIVEBUILDER';
  const dispatched = (sessionUrl: string | null, ours = true, at = '2026-09-25T11:59:48.000Z') =>
    ({ id: 1, body: dispatchMarker({ at, sessionUrl }), created_at: at, ours });
  const heldSaid = (writes: Write[], issue: number) => writes.filter((w) => w.op === 'comment' && w.issue === issue && w.text!.startsWith(HELD_MARKER));
  const live = async () => ({ archived: false, branches: [] });

  test('a ready, unclaimed ticket whose newest dispatch names a live session is not claimed and starts nothing', async () => {
    const { ctx, writes, asked, logged, looked } = context({ comments: () => [dispatched(LIVE)], stopped: live });
    const ran = await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.deepEqual(ran, []);
    assert.ok(!writes.some((w) => w.op === 'add' || w.op === 'remove' || w.op === 'ensure'), JSON.stringify(writes));
    assert.deepEqual(looked, [{ repo: REPO, session: 'session_01LIVEBUILDER' }]);
    const line = logged.find((l) => l.event === HELD_EVENT && l.issue === 12);
    assert.equal(line?.outcome, 'held', JSON.stringify(logged));
    assert.equal(line?.session, 'session_01LIVEBUILDER');
    assert.equal(ctx.claims.size, 0);
    assert.ok(!logged.some((l) => l.event === CLAIM_STRANDED));
  });

  test('it gets one comment naming the session and what starts the ticket again', async () => {
    const { ctx, writes } = context({ comments: () => [dispatched(LIVE)], stopped: live });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    const posted = heldSaid(writes, 12);
    assert.equal(posted.length, 1, JSON.stringify(writes));
    const text = posted[0]!.text!;
    assert.ok(text.startsWith(`${HELD_MARKER}session_01LIVEBUILDER -->`));
    assert.ok(text.includes(`](${LIVE})`), 'the session is a link');
    assert.match(text, /archived or signs off/);
  });

  test('it says what to do when that session will never end on its own', async () => {
    const { ctx, writes } = context({ comments: () => [dispatched(LIVE)], stopped: live });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.match(heldSaid(writes, 12)[0]!.text!, /no longer working on it, archive it/);
  });

  test('a comment that fails is logged as not said, and the ticket stays held', async () => {
    const { ctx, asked, logged } = context({ comments: () => [dispatched(LIVE)], stopped: live, failWrite: (w) => w.op === 'comment' });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    const lines = logged.filter((l) => l.event === HELD_EVENT && l.issue === 12);
    assert.ok(!lines.some((l) => l.said === true), JSON.stringify(lines));
    assert.ok(lines.some((l) => l.level === 'error' && l.outcome === 'not said'), JSON.stringify(lines));
  });

  test('a later fire that finds it held again posts no second comment', async () => {
    const earlier = { id: 2, body: `${HELD_MARKER}session_01LIVEBUILDER -->\nPickup did not start this ticket.`, created_at: '2026-09-25T12:00:00Z', ours: true };
    const { ctx, writes, asked, logged } = context({ comments: () => [dispatched(LIVE), earlier], stopped: live });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.deepEqual(heldSaid(writes, 12), []);
    assert.ok(logged.some((l) => l.event === HELD_EVENT && l.issue === 12 && l.outcome === 'held'));
  });

  test('a held marker in someone else\'s comment is text: the comment is still posted', async () => {
    const copied = { id: 2, body: `${HELD_MARKER}session_01LIVEBUILDER -->`, created_at: '2026-09-25T12:00:00Z', ours: false };
    const { ctx, writes } = context({ comments: () => [dispatched(LIVE), copied], stopped: live });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.equal(heldSaid(writes, 12).length, 1);
  });

  test('the ticket\'s spec owner is told the comment', async () => {
    const owner = 'https://claude.ai/code/session_01SPECOWNER';
    const { ctx } = context({ comments: () => [dispatched(LIVE)], stopped: live });
    const reader = ctx.readerFor;
    const sent: Array<{ session: string, text: string }> = [];
    Object.assign(ctx, {
      readerFor: async (repo: string) => {
        const r = await reader(repo);
        return { ...r, ticket: async (n: number) => ({ ...(await r.ticket(n)), body: `The spec.\n\n${owner}` }) };
      },
      delivery: () => ({ deliver: async ({ session }: { session: string }, text: string) => { sent.push({ session, text }); return { ok: true, refused: false, error: null }; } }),
    });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(sent.map((s) => s.session), [owner]);
    assert.ok(sent[0]!.text.includes(LIVE));
    assert.ok(!sent[0]!.text.includes(HELD_MARKER), 'the marker is governor\'s');
  });

  test('once that session is archived, the ticket is claimed and launched', async () => {
    const { ctx, asked, writes } = context({ comments: () => [dispatched(LIVE)], stopped: async () => ({ archived: true, branches: [] }) });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [12]);
    assert.ok(writes.some((w) => w.op === 'add' && w.labels?.[0] === CLAIM));
    assert.deepEqual(heldSaid(writes, 12), []);
  });

  test('once the sessions API no longer has that session, the ticket is claimed and launched', async () => {
    const { ctx, asked } = context({ comments: () => [dispatched(LIVE)], stopped: async () => null });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [12]);
  });

  test('a session read that fails starts nothing, is logged at error, and never reads as ended', async () => {
    const { ctx, asked, writes, logged } = context({ comments: (n) => (n === 12 ? [dispatched(LIVE)] : []), stopped: async () => { throw new Error('sessions API 503'); } });
    const ran = await launchPlan(plan([ticket(12), ticket(13, OTHER)]), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [13], 'the other repo\'s ticket still starts');
    assert.ok(!writes.some((w) => w.issue === 12), JSON.stringify(writes));
    const line = logged.find((l) => l.event === 'dispatch-claim' && l.issue === 12);
    assert.equal(line?.level, 'error', JSON.stringify(logged));
    assert.equal(line?.outcome, 'not claimed');
    assert.match(String(line?.error), /sessions API 503/);
    // Reported as failed, so the sweep is not recorded and the next fire reads again.
    assert.deepEqual(ran.map((r) => [r.issue, r.outcome]), [[12, 'failed'], [13, 'dispatched']]);
  });

  test('a later fire reads the session again', async () => {
    let calls = 0;
    const { ctx, asked } = context({ comments: () => [dispatched(LIVE)], stopped: async () => { calls += 1; if (calls === 1) throw new Error('503'); return { archived: true, branches: [] }; } });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.equal(asked.length, 0);
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [12]);
  });

  test('a dispatch comment that names no session holds nothing, and reads no session', async () => {
    const { ctx, asked, looked } = context({ comments: () => [dispatched(null)], stopped: live });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [12]);
    assert.deepEqual(looked, []);
  });

  test('a dispatch comment governor\'s App did not post holds nothing, and reads no session', async () => {
    const { ctx, asked, looked } = context({ comments: () => [dispatched(LIVE, false)], stopped: live });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked.map((a) => a.issue), [12]);
    assert.deepEqual(looked, []);
  });

  test('only the newest dispatch counts: an older live session under a newer archived one holds nothing', async () => {
    const older = dispatched(LIVE, true, '2026-09-24T10:00:00.000Z');
    const newer = { ...dispatched('https://claude.ai/code/session_01NEWER', true, '2026-09-25T10:00:00.000Z'), id: 2 };
    const { ctx, asked, looked } = context({ comments: () => [older, newer], stopped: async (s) => ({ archived: s !== 'session_01LIVEBUILDER', branches: [] }) });
    await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(looked.map((l) => l.session), ['session_01NEWER']);
    assert.deepEqual(asked.map((a) => a.issue), [12]);
  });

  test('a thread that cannot be read starts nothing and is logged', async () => {
    const { ctx, asked, logged } = context({ comments: () => { throw new Error('502'); } });
    const ran = await launchPlan(plan([ticket(12)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.deepEqual(ran.map((r) => [r.issue, r.outcome]), [[12, 'failed']]);
    assert.ok(logged.some((l) => l.event === 'dispatch-claim' && l.issue === 12 && l.outcome === 'not claimed'), JSON.stringify(logged));
  });
});

describe('the reason a cap of 0 gives', () => {
  test('is written once, in dispatch/launch-plan.mjs, and no other code spells it out', () => {
    const root = join(import.meta.dirname, '..');
    const files = ['dispatch', 'scripts'].flatMap((dir) => (readdirSync(join(root, dir), { recursive: true }) as string[]).filter((f) => f.endsWith('.mjs')).map((f) => join(dir, f)));
    const holding = files.filter((f) => readFileSync(join(root, f), 'utf8').includes(CAP_ZERO_REASON));
    assert.deepEqual(holding, [join('dispatch', 'launch-plan.mjs')]);
    assert.match(CAP_ZERO_REASON, /^DispatchCap is 0/);
  });
});

describe('the claim gives a ready ticket the run its byLabel entries choose', () => {
  /** The factory's file with pickup's byLabel and, where given, a narrowed trust.start. */
  const routed = (start?: string[]) => {
    const file = JSON.parse(factoryFile('.github/governor.json'));
    file.pickup.byLabel = [
      { labels: ['size: hard'], runsOn: { model: 'claude-fable-5-2', effort: 'high' } },
      { labels: ['needs: mac'], runsOn: { environment: 'env_01MAC' } },
    ];
    if (start !== undefined) file.trust = { ...file.trust, start };
    const read = readConfig(JSON.stringify(file));
    assert.ok(read.ok, JSON.stringify(read));
    return read.config;
  };
  const ROUTE_LABELS = ['size: hard', 'needs: mac'];
  const addsBy = (actor: string) => [...READY, ...ROUTE_LABELS].map((label) => ({ label, actor, bot: false, ours: false }));

  test('a ticket carrying an entry\'s label starts on that entry\'s model, effort and environment', async () => {
    const { ctx, asked } = context({ config: routed(), labels: () => [...READY, ...ROUTE_LABELS] });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.model, 'claude-fable-5-2');
    assert.equal(asked[0]!.effort, 'high');
    assert.equal(asked[0]!.environment, 'env_01MAC');
  });

  test('a ticket carrying no entry\'s label starts on what its plan asked', async () => {
    const { ctx, asked } = context({ config: routed() });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }]);
  });

  test('an entry\'s label last added by someone outside trust.start matches no entry: the default run, and one warn line', async () => {
    const { ctx, asked, logged } = context({
      config: routed(['OWNER']),
      labels: () => [...READY, 'size: hard'],
      reader: { labelAdds: async () => [...READY.map((label) => ({ label, actor: 'acme', bot: false, ours: false })), { label: 'size: hard', actor: 'pat', bot: false, ours: false }], repoOwnerType: async () => 'User', outsideCollaborators: async () => [] },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }]);
    const warned = logged.filter((l) => l.level === 'warn');
    assert.equal(warned.length, 1, JSON.stringify(logged));
    assert.equal(warned[0]!.event, PICKUP_ROUTE_UNCOUNTED);
    assert.deepEqual(warned[0]!.labels, ['size: hard']);
  });

  test('a failed lookup of who added an entry\'s label leaves the ticket unclaimed, and nothing starts', async () => {
    for (const reader of [
      { labelAdds: async () => { throw new Error('HTTP 502'); } },
      { labelAdds: async () => addsBy('pat'), repoOwnerType: async () => { throw new Error('HTTP 502'); }, outsideCollaborators: async () => [] },
    ]) {
      const { ctx, asked, writes, held } = context({ config: routed(['OWNER', 'COLLABORATOR']), labels: () => [...READY, 'size: hard'], reader });
      await launchPlan(plan([ticket(5)]), ctx, clockFrom());
      assert.deepEqual(asked, []);
      assert.deepEqual(writes, [], 'no claim label, and no ready label taken off');
      assert.deepEqual(held, [], 'no failed-launch record: the next fire tries again');
    }
  });

  // On a ticket whose author has a say, a label no labeled event names yet
  // is most likely one whose event lags the label, as judgeReady reads a
  // ready label. Starting on pickup's own settings would send the session
  // to the wrong environment for good, since the claim holds the ticket.
  test('an entry\'s label no labeled event names yet leaves the ticket unclaimed, and nothing starts', async () => {
    const { ctx, asked, writes, held } = context({
      config: routed(['OWNER', 'MEMBER']),
      labels: () => [...READY, 'needs: mac'],
      reader: { labelAdds: async () => READY.map((label) => ({ label, actor: 'acme', bot: false, ours: false })), repoOwnerType: async () => 'User', outsideCollaborators: async () => [] },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.deepEqual(writes, [], 'no claim label, and no ready label taken off');
    assert.deepEqual(held, [], 'no failed-launch record: the next fire reads again');
  });

  // A dropped entry's ticket is meant for an environment governor cannot
  // name this turn. Starting it on the file's own environment would put a
  // machine's ticket in the cloud, and claiming it would stop the sweep
  // from trying again once the entry resolves.
  describe('a ready ticket carrying a dropped entry\'s label', () => {
    const PROVIDERS = JSON.parse(readFileSync('test/fixtures/environment-providers.json', 'utf8'));
    /** The factory's file with a `needs: mac` entry naming `my-mac`, served against `listed`. */
    const servedWith = async (listed: unknown) => {
      const file = JSON.parse(factoryFile('.github/governor.json'));
      file.pickup.byLabel = [{ labels: ['needs: mac'], runsOn: { environment: 'my-mac' } }];
      const served = await repoServed({
        owners: ['acme'],
        repo: REPO,
        log: () => {},
        token: async () => 'ghs_x',
        config: async (_repo: string, _token: string, path = '.github/governor.json') => (path === '.github/governor.json' ? JSON.stringify(file) : factoryFile(path)),
        environments: async () => listed,
        environmentAliases: async () => '',
      });
      assert.ok(served);
      return served.config;
    };
    const adminAdds = async () => [...READY, 'needs: mac'].map((label) => ({ label, actor: 'acme', bot: false, ours: false }));
    const reader = { labelAdds: adminAdds, repoOwnerType: async () => 'User', outsideCollaborators: async () => [] };

    test('starts nothing, stays unclaimed with no failed-launch record, counts as no failed launch, and logs at warn', async () => {
      const gone = { environments: PROVIDERS.environments.filter((e: { name: string }) => e.name !== 'my-mac') };
      const { ctx, asked, writes, held, logged } = context({ config: await servedWith(gone), labels: () => [...READY, 'needs: mac'], reader });
      const ran = await launchPlan(plan([ticket(5)]), ctx, clockFrom());
      assert.deepEqual(asked, []);
      assert.deepEqual(writes, [], 'no claim label, and no ready label taken off');
      assert.deepEqual(held, [], 'no failed-launch record: the next sweep tries again');
      assert.deepEqual(ran, [], 'not a failed launch, so the turn raises no launch fault');
      const warned = logged.filter((l) => l.event === PICKUP_ROUTE_DROPPED);
      assert.equal(warned.length, 1, JSON.stringify(logged));
      assert.equal(warned[0]!.level, 'warn');
      assert.equal(warned[0]!.issue, 5);
      assert.deepEqual(warned[0]!.labels, ['needs: mac']);
    });

    test('starts on its entry\'s environment at the first sweep after the entry resolves', async () => {
      const { ctx, asked } = context({ config: await servedWith(PROVIDERS), labels: () => [...READY, 'needs: mac'], reader });
      await launchPlan(plan([ticket(5)]), ctx, clockFrom());
      assert.equal(asked.length, 1);
      assert.equal(asked[0]!.environment, 'env_01MAC');
    });
  });

});

// An entry whose environment is a Remote Control bridge sends the session to
// a person's own machine, where it runs as the machine's user with nobody
// approving its commands. So its label counts only where someone with admin
// on the repo added it last, and trust.start also counts them; governor's App
// never does. On a personal repo only the owner holds admin, and governor
// reads nothing for the owner; on an organization's repo it reads the adder's
// permission.
describe('fitness: trust.md, a byLabel entry naming a bridge counts only where a repo admin added its label', () => {
  /** The factory's file with a cloud entry and a bridge entry, the bridge marked as repos.mjs marks it from the environment list. */
  const bridged = (trust?: Record<string, unknown>) => {
    const file = JSON.parse(factoryFile('.github/governor.json'));
    if (trust !== undefined) file.trust = trust;
    file.pickup.byLabel = [
      { labels: ['size: hard'], runsOn: { model: 'claude-fable-5-2', environment: 'env_01CLOUD' } },
      { labels: ['needs: mac'], runsOn: { environment: 'env_01MAC' } },
    ];
    const read = readConfig(JSON.stringify(file));
    assert.ok(read.ok, JSON.stringify(read));
    const byLabel = read.config.pickup!.byLabel!;
    byLabel[1] = { ...byLabel[1]!, bridge: true };
    return read.config;
  };
  const readyAdds = READY.map((label) => ({ label, actor: 'acme', bot: false, ours: false }));
  /** Each login whose permission a reader was asked for. */
  const permissions = (by: Record<string, string | Error>) => {
    const read: string[] = [];
    const permissionOf = async (login: string) => {
      read.push(login);
      const got = by[login] ?? 'none';
      if (got instanceof Error) throw got;
      return got;
    };
    return { read, permissionOf };
  };
  const macBy = (add: Record<string, unknown>, by: Record<string, string | Error> = {}) => {
    const { read, permissionOf } = permissions(by);
    return { read, reader: { labelAdds: async () => [...readyAdds, { label: 'needs: mac', bot: false, ours: false, ...add }], permissionOf } };
  };

  test('a bridge entry\'s label a repo admin in trust.start added last matches, on an organization\'s repo', async () => {
    const { read, reader } = macBy({ actor: 'pat' }, { pat: 'admin' });
    const { ctx, asked, logged } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.equal(asked.length, 1, JSON.stringify(logged));
    assert.equal(asked[0]!.environment, 'env_01MAC');
    assert.deepEqual(read, ['pat']);
    assert.deepEqual(logged.filter((l) => l.event === PICKUP_ROUTE_UNCOUNTED), []);
  });

  test('a bridge entry\'s label last added by someone in trust.start without admin matches no entry, with one warn line', async () => {
    for (const permission of ['write', 'maintain', 'read', 'none']) {
      const { reader } = macBy({ actor: 'pat' }, { pat: permission });
      const { ctx, asked, logged } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
      await launchPlan(plan([ticket(5)]), ctx, clockFrom());
      assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }], permission);
      const warned = logged.filter((l) => l.level === 'warn');
      assert.equal(warned.length, 1, JSON.stringify(logged));
      assert.equal(warned[0]!.event, PICKUP_ROUTE_UNCOUNTED);
      assert.deepEqual(warned[0]!.labels, ['needs: mac']);
      assert.deepEqual(warned[0]!.addedBy, ['pat']);
    }
  });

  test('a bridge entry\'s label a repo admin outside trust.start added last matches no entry', async () => {
    const { reader } = macBy({ actor: 'pat' }, { pat: 'admin' });
    const { ctx, asked, logged } = context({
      config: bridged({ start: ['OWNER', 'MEMBER'] }),
      labels: () => [...READY, 'needs: mac'],
      reader: { ...reader, repoOwnerType: async () => 'Organization', outsideCollaborators: async () => ['pat'] },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }], JSON.stringify(logged));
    assert.ok(logged.some((l) => l.event === PICKUP_ROUTE_UNCOUNTED && l.level === 'warn'), JSON.stringify(logged));
  });

  test('on a personal repo, a bridge entry\'s label the owner added last matches, in any case, with no permission read', async () => {
    const { read, reader } = macBy({ actor: 'Acme' });
    const { ctx, asked } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.environment, 'env_01MAC');
    assert.deepEqual(read, []);
  });

  test('a bridge entry\'s label the owner added last matches no entry where trust.start leaves the owner out', async () => {
    const { reader } = macBy({ actor: 'acme' });
    const { ctx, asked, logged } = context({
      config: bridged({ start: ['MEMBER', 'COLLABORATOR'] }),
      labels: () => [...READY, 'needs: mac'],
      reader: {
        ...reader,
        repoOwnerType: async () => 'User',
        outsideCollaborators: async () => [],
        labelAdds: async () => [...READY.map((label) => ({ label, actor: 'pat', bot: false, ours: false })), { label: 'needs: mac', actor: 'acme', bot: false, ours: false }],
      },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }], JSON.stringify(logged));
    assert.ok(logged.some((l) => l.event === PICKUP_ROUTE_UNCOUNTED && l.level === 'warn'), JSON.stringify(logged));
  });

  test('a bridge entry\'s label governor\'s own App added last matches no entry, and reads no permission', async () => {
    const { read, reader } = macBy({ actor: 'governor-app[bot]', bot: true, ours: true }, { 'governor-app[bot]': 'admin' });
    const { ctx, asked, logged } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }]);
    assert.ok(logged.some((l) => l.event === PICKUP_ROUTE_UNCOUNTED && l.level === 'warn'), JSON.stringify(logged));
    assert.deepEqual(read, []);
  });

  test('a failed read of a bridge entry\'s adder\'s permission leaves the ticket unclaimed, and nothing starts', async () => {
    const { reader } = macBy({ actor: 'pat' }, { pat: new Error('HTTP 502') });
    const { ctx, asked, writes, held } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    assert.deepEqual(writes, [], 'no claim label, and no ready label taken off');
    assert.deepEqual(held, [], 'no failed-launch record: the next fire reads again');
  });

  test('a bridge entry\'s label a bot login added last matches no entry, and reads no permission, where its row says nothing of its type', async () => {
    const { read, reader } = macBy({ actor: 'labeler[bot]', bot: undefined }, { 'labeler[bot]': 'admin' });
    const { ctx, asked, logged } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, [{ prompt: 'work on #5', sessionName: 'ticket-5', issue: 5, repo: REPO }], JSON.stringify(logged));
    assert.deepEqual(read, []);
  });

  test('a failed read of the label events behind a bridge entry says the events failed, not a permission', async () => {
    const { reader } = macBy({ actor: 'pat' }, { pat: 'admin' });
    const { ctx, asked, logged } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader: { ...reader, labelAdds: async () => { throw new Error('HTTP 502'); } } });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.deepEqual(asked, []);
    const claim = logged.find((l) => l.event === 'dispatch-claim' && l.outcome === 'not claimed');
    assert.match(String(claim?.error), /^who added needs: mac could not be read: HTTP 502/, JSON.stringify(logged));
  });

  test('a ticket whose matched entries name no bridge reads no permission', async () => {
    const { read, permissionOf } = permissions({ pat: 'admin' });
    const { ctx, asked } = context({
      config: bridged(),
      labels: () => [...READY, 'size: hard'],
      reader: { labelAdds: async () => [...readyAdds, { label: 'size: hard', actor: 'pat', bot: false, ours: false }], permissionOf },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.environment, 'env_01CLOUD');
    assert.deepEqual(read, []);
  });

  test('a cloud entry\'s label counts by trust.start as before, beside a bridge entry', async () => {
    const { ctx, asked } = context({
      config: bridged(),
      labels: () => [...READY, 'size: hard', 'needs: mac'],
      reader: { labelAdds: async () => [...readyAdds, { label: 'size: hard', actor: 'pat', bot: false, ours: false }, { label: 'needs: mac', actor: 'pat', bot: false, ours: false }], permissionOf: async () => 'write' },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.model, 'claude-fable-5-2');
    assert.equal(asked[0]!.environment, 'env_01CLOUD', 'the cloud entry\'s environment, since the bridge entry\'s label does not count');
  });

  test('a label a cloud entry and a bridge entry share, added by someone in trust.start, matches the cloud entry with no warn line', async () => {
    const config = bridged();
    const byLabel = config.pickup!.byLabel!;
    byLabel[1] = { ...byLabel[1]!, labels: ['needs: mac', 'size: hard'] };
    const { ctx, asked, logged } = context({
      config,
      labels: () => [...READY, 'size: hard'],
      reader: { labelAdds: async () => [...readyAdds, { label: 'size: hard', actor: 'pat', bot: false, ours: false }], permissionOf: async () => 'write' },
    });
    await launchPlan(plan([ticket(5)]), ctx, clockFrom());
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.environment, 'env_01CLOUD');
    assert.deepEqual(logged.filter((l) => l.event === PICKUP_ROUTE_UNCOUNTED), []);
  });

  test('a failed read of who added a bridge entry\'s label, or no event naming it yet, leaves the ticket unclaimed', async () => {
    for (const reader of [
      { labelAdds: async () => { throw new Error('HTTP 502'); } },
      { labelAdds: async () => readyAdds },
    ]) {
      const { ctx, asked, writes, held } = context({ config: bridged(), labels: () => [...READY, 'needs: mac'], reader });
      await launchPlan(plan([ticket(5)]), ctx, clockFrom());
      assert.deepEqual(asked, []);
      assert.deepEqual(writes, [], 'no claim label, and no ready label taken off');
      assert.deepEqual(held, [], 'no failed-launch record: the next fire reads again');
    }
  });
});
