/**
 * A `workflow` or `job` fire's handler. A red run on the default branch, or
 * a shipping job that succeeded there: the PR(s) it is about hear it in the
 * session that wrote them (dispatch/workflow.mjs), and a job's tickets get
 * its label. Whom nobody hears of, and why, is a `dispatch-workflow` line,
 * or `dispatch-stale-runs` when the runs list was stale. Its faults, and why
 * each counts, are `workflowFaults`. The turn (dispatch/turn.mjs) admits the
 * fire and runs this from its entry in `FIRE_KINDS`.
 */

import { coverageOf } from './coverage.mjs';
import { DELIVER_BUDGET_MS, GITHUB_SOURCE, fromDispatcher } from './deliveries.mjs';
import { runOf, switchOf, turnsOn } from './repo-config.mjs';
import { relayOf } from './trust.mjs';
import { WORKFLOW_SEND_TRIES, labelTickets, planWorkflow, shippedRolesOf, withTickets } from './workflow.mjs';
import { sessionId } from './webhook/subscribe.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';
import { faultedSend } from './faults.mjs';

/**
 * The run's or job's news, its labels, and its cursor.
 *
 * @param {(import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire) & { repo?: string }} invocation
 * @param {import('./turn.mjs').KindContext} ctx
 */
export const handleWorkflow = async (invocation, ctx) => {
  /** @type {Array<{ prs: number[], session: string } & Omit<import('./deliveries.mjs').Delivery, 'sessionUrl' | 'dropped' | 'skipped' | 'relinked'>>} */
  const deliveries = [];
  /** @type {string | null} */
  let reason = null;
  /** `paused`: the login's pause held it, and it started nothing. @type {{ outcome: import('./turn.mjs').Dispatched['outcome'] | 'paused', sessionUrl: string | null } | null} */
  let triage = null;
  /** @type {Omit<NonNullable<Awaited<ReturnType<typeof labelTickets>>>, 'commented'> | null} */
  let labels = null;
  /** What became of the label's cursor, when the plan moved it. @type {{ moved: boolean } | { held: number } | { error: string } | null} */
  let cursor = null;
  const about = invocation.kind === 'job'
    ? { name: invocation.workflow, job: invocation.name, runId: invocation.runId, jobId: invocation.jobId, url: invocation.url, label: invocation.label, conclusion: 'success' }
    : { name: invocation.name, runId: invocation.runId, url: invocation.url, conclusion: invocation.conclusion };
  // One reading of what the fire covers feeds both the labels and the
  // messages: each read, and each wait on a stale runs list,
  // happens once per turn. Labels first: a send may run to the
  // task's deadline, and a label left behind it is never added, since
  // nothing backfills.
  const reader = await ctx.reader();
  // Which run is CI, which targets triage, and each target's tag: the
  // repo's own (dispatch/repo-config.mjs).
  const config = ctx.configOf(ctx.fireRepo());
  const { workflows } = config;
  /** @type {import('./coverage.mjs').Coverage} */
  let coverage;
  try {
    coverage = await coverageOf({ invocation, reader, repo: ctx.fireRepo(), workflows, relay: relayOf(config), sleep: ctx.sleep, cursor: (file, label) => ctx.state.cursor(ctx.fireRepo(), file, label), onBranch: ctx.delivery().onBranch, onRaised: ctx.delivery().raisedBy });
  } catch (error) {
    if (invocation.kind === 'job') ctx.log('dispatch-labels', { ...about, error: messageOf(error) });
    throw error;
  }
  /** @type {import('./workflow.mjs').Commented[]} */
  let commented = [];
  if (turnsOn(config, 'deployedLabels')) {
    const labelled = await labelTickets(invocation, reader, coverage, ctx, about);
    if (labelled !== null) {
      const { commented: those, ...rest } = labelled;
      labels = rest;
      commented = those;
    }
  }
  /** @type {import('./workflow.mjs').TargetPlan} */
  let plan = await planWorkflow({ invocation, coverage, prompts: ctx.prompts, workflows });
  reason = plan.reason;
  // A green shipping job tells the roles of each ticket it commented
  // on, beside the PRs' sessions: one turn decides who hears the deploy.
  const ticketed = invocation.kind === 'job' && plan.deploy !== undefined && turnsOn(config, 'deployedLabels');
  // What the range covers, before anything is sent: a wrong baseline is
  // read off this line. A refusal to plan from a stale runs list
  // is its own event, which governor-stale-runs pages on.
  if (plan.stale !== null) ctx.log('dispatch-stale-runs', { ...about, newest: plan.stale.newest, reason });
  else if (plan.range !== null || reason !== null) ctx.log('dispatch-workflow', { ...about, ...plan.range, ...(reason === null ? {} : { reason }) });
  for (const { pr, reason: why } of plan.unnamed) ctx.log('dispatch-workflow', { ...about, pr, reason: why });
  // The cursor the plan moves is the label's under its workflow file,
  // both known once coverage read the run.
  const workflow = coverage.workflow ?? '';
  const label = coverage.label;
  // A turn that moves the cursor skips what earlier turns from the same
  // held cursor told, and a session that failed every try. The
  // range's own cursor: one at or past this run is not this range's, and
  // with none the range starts at its baseline, where a hold pins it.
  /** @type {import('./runs.mjs').Cursor | null} */
  let from = null;
  /** The cursor a hold writes: with none, this range's baseline, or the next run's fallback baseline would start past it. @type {import('./runs.mjs').Cursor | null} */
  let pin = null;
  /** @type {import('./state-table.mjs').Delivered | null} A record that cannot be read refuses the sends, as a cursor that cannot does. */
  let before = { told: [], failed: [] };
  if (plan.advance !== null && (plan.notes.length > 0 || ticketed)) {
    try {
      const baseline = plan.range?.baseline ?? null;
      from = coverage.from;
      if (from === null && baseline !== null) from = pin = { runId: baseline.id, commit: baseline.commit, created: baseline.created };
      before = await ctx.state.delivered(ctx.fireRepo(), workflow, label, from?.runId ?? null);
    } catch (error) {
      reason = `could not read what the range from run ${from?.runId ?? 'none'} has delivered: ${messageOf(error)}`;
      ctx.log('dispatch-stale-runs', { ...about, reason });
      before = null;
    }
  }
  /** Each lookup of a ticket's roles that failed this turn, as `#<ticket>`. @type {string[]} */
  const unlooked = [];
  /** The tickets whose roles the range owes the deploy. @type {number[]} */
  let owedTickets = [];
  if (before !== null && ticketed) {
    // Recorded before any send: a turn that dies sending still leaves
    // the next one the tickets it commented on, which it finds labelled.
    // With no cursor, the range's baseline is pinned first, or the next
    // run's range would start past this one and never read the record.
    if (commented.length > 0) {
      try {
        if (pin !== null) {
          await ctx.state.advance(ctx.fireRepo(), workflow, label, pin);
          pin = null;
        }
        await ctx.state.record(ctx.fireRepo(), workflow, label, from?.runId ?? null, { told: [], failed: [], tickets: commented.map((c) => c.ticket) });
      } catch (error) {
        // The sends still go, and the hold path records the tickets
        // again; the turn fails, since a death before then loses them.
        for (const { ticket } of commented) (labels ??= { label: coverage.label ?? '', added: [], failed: [] }).failed.push({ ticket, error: `could not record it before the sends: ${messageOf(error)}` });
        ctx.log('dispatch-labels', { ...about, tickets: commented.map((c) => c.ticket), error: `could not record the tickets commented on before the sends: ${messageOf(error)}` });
      }
    }
    owedTickets = [...new Set([...(before.tickets ?? []), ...commented.map((c) => c.ticket)])].sort((a, b) => a - b);
    const tried = before.failed.map(sessionId);
    const looked = await shippedRolesOf(owedTickets.filter((t) => tried.filter((f) => f === `#${t}`).length < WORKFLOW_SEND_TRIES), {
      invocation, repo: ctx.fireRepo(), coverage, commented, reader, config, ownerOf: (pr) => ctx.delivery().ownerOf(pr),
    });
    for (const { ticket, error } of looked.failed) {
      const gaveUp = tried.filter((f) => f === `#${ticket}`).length + 1 >= WORKFLOW_SEND_TRIES;
      unlooked.push(`#${ticket}`);
      (labels ??= { label: coverage.label ?? '', added: [], failed: [] }).failed.push({ ticket, error });
      ctx.log('dispatch-labels', { ...about, ticket, error: `could not find its roles, so they are ${gaveUp ? `given up on after ${WORKFLOW_SEND_TRIES} turns` : 'owed the deploy by the next turn'}: ${error}` });
    }
    if (looked.skipped.length > 0) ctx.log('dispatch-labels', { ...about, tickets: looked.skipped, reason: 'owed the deploy by the record, but no PR this range shipped closes them: nobody to tell of them' });
    plan = withTickets(plan, looked.found);
  }
  if (before !== null) {
    if (plan.triage !== null && ctx.paused != null) {
      // The login's pause starts no session: the cursor holds, so the next
      // run after it ends starts the triage.
      triage = { outcome: 'paused', sessionUrl: null };
      ctx.log('dispatch-workflow', { ...about, triage, reason: ctx.paused });
    } else if (plan.triage !== null) {
      const launched = await ctx.start({ prompt: fromDispatcher(plan.triage.prompt, GITHUB_SOURCE), sessionName: plan.triage.sessionName, ...runOf(config, switchOf(invocation, workflows) ?? '') });
      triage = { outcome: launched.outcome, sessionUrl: launched.sessionUrl };
      ctx.log('dispatch-workflow', { ...about, triage, reason: 'no one session to tell: one fresh session owns the fix' });
    }
    // Keyed by session id: a session named by URL in one turn and by id in another is one session.
    const told = new Set(before.told.map((t) => t.replace(/ (.*)$/, (_, s) => ` ${sessionId(s)}`)));
    const failedIds = before.failed.map(sessionId);
    const tries = (/** @type {string} */ session) => failedIds.filter((s) => s === sessionId(session)).length;
    const toldOf = (/** @type {{ prs: number[], session: string }} */ n) => n.prs.map((pr) => `${pr} ${sessionId(n.session)}`);
    const owed = plan.notes.filter((n) => !toldOf(n).every((t) => told.has(t)) && tries(n.session) < WORKFLOW_SEND_TRIES);
    if (owed.length < plan.notes.length) ctx.log('dispatch-workflow', { ...about, settled: plan.notes.filter((n) => !owed.includes(n)).map((n) => ({ session: n.session, prs: n.prs })), reason: 'told, or given up on, by an earlier turn' });
    /** @type {import('./state-table.mjs').Delivered} */
    const now = { told: [], failed: [...unlooked], tickets: owedTickets };
    // A lookup that failed leaves its ticket's roles untold.
    let untold = unlooked.filter((t) => tries(t) + 1 < WORKFLOW_SEND_TRIES).length;
    for (const [i, note] of owed.entries()) {
      if (!ctx.clock.canStart(DELIVER_BUDGET_MS)) {
        untold += owed.length - i;
        ctx.log('dispatch-workflow', { ...about, untold: owed.slice(i).map((n) => ({ session: n.session, prs: n.prs })), reason: `out of time: another delivery, at up to ${DELIVER_BUDGET_MS} ms, might outrun the deadline` });
        break;
      }
      const { ok, answered, refused, error, fallback, capped } = await ctx.delivery().deliver({ session: note.session }, note.text, { source: GITHUB_SOURCE, kind: invocation.kind === 'job' ? 'deploy' : 'ci', fallback: note.fallback, run: runOf(config, switchOf(invocation, workflows) ?? ''), on: [...note.prs, ...(note.about ?? []), ...(note.tickets ?? [])], closing: note.closing, owns: note.owns ?? note.prs });
      // A note held at the ceiling is no fault (`faultedSend`), and stays owed to a later run.
      deliveries.push({ prs: note.prs, session: note.session, ok, answered, refused, error, fallback, ...(capped ? { capped } : {}) });
      // As `faultedSend` counts a fault: a refusal with no fallback is a gone session, told enough.
      if (ok || (refused && fallback?.outcome !== 'failed')) {
        now.told.push(...toldOf(note));
      } else if (tries(note.session) + 1 < WORKFLOW_SEND_TRIES) {
        now.failed.push(sessionId(note.session));
        untold += 1;
      } else {
        // Recorded too: a cursor another note holds must not try it again.
        now.failed.push(sessionId(note.session));
        ctx.log('dispatch-workflow', { ...about, session: note.session, prs: note.prs, reason: `gave up after ${WORKFLOW_SEND_TRIES} turns' sends failed` });
      }
    }
    // After the sends: a turn that dies sending leaves the cursor, and
    // the next run tells its range again rather than not at all. So does
    // a triage session that started nothing: its suspects were never told.
    // A note left untold holds it, and the record says what the range has
    // had, so the next run sends only the rest.
    // A triage the pause held holds the cursor as one that started nothing.
    const started = triage?.outcome !== 'failed' && triage?.outcome !== 'paused';
    if (plan.advance !== null && started && untold > 0) {
      try {
        if (pin !== null) await ctx.state.advance(ctx.fireRepo(), workflow, label, pin);
        await ctx.state.record(ctx.fireRepo(), workflow, label, from?.runId ?? null, now);
        cursor = { held: untold };
      } catch (error) {
        cursor = { error: messageOf(error) };
      }
      ctx.log('dispatch-workflow', { ...about, cursor: 'error' in cursor ? `held, but what was delivered is unrecorded: ${cursor.error}` : `held: ${untold} note(s) untold` });
    } else if (plan.advance !== null && started) {
      try {
        cursor = { moved: await ctx.state.advance(ctx.fireRepo(), workflow, label, plan.advance) };
      } catch (error) {
        cursor = { error: messageOf(error) };
      }
      ctx.log('dispatch-workflow', { ...about, cursor: 'error' in cursor ? `not moved: ${cursor.error}` : cursor.moved ? `moved to run ${plan.advance.runId}` : `a cursor at or past run ${plan.advance.runId} stood` });
    }
  }
  return { kind: invocation.kind, reason, deliveries, triage, labels, cursor };
};

/**
 * A workflow, job or branch run's faults: each send that faulted (a refusal
 * with no fallback is a gone session, which owes a deploy check nothing and
 * waits on no branch run), a triage session that started nothing, a ticket
 * label not read or added, and a cursor not written.
 *
 * @param {{ deliveries?: Array<import('./faults.mjs').Send & { session?: string }>, triage?: { outcome: string } | null, labels?: { failed: Array<{ ticket: number, error: string }> } | null, cursor?: { moved: boolean } | { held: number } | { error: string } | null }} result
 * @returns {import('./faults.mjs').Fault[]}
 */
export const workflowFaults = (result) => [
  ...(result.deliveries ?? []).filter(faultedSend).map((d) => ({ reason: `the send to ${d.session ?? 'its session'} faulted` })),
  ...(result.triage?.outcome === 'failed' ? [{ reason: 'the triage session started nothing' }] : []),
  ...(result.labels?.failed ?? []).map((f) => ({ reason: `#${f.ticket}'s label: ${f.error}` })),
  ...(result.cursor != null && 'error' in result.cursor ? [{ reason: `the cursor was not written: ${result.cursor.error}` }] : []),
];
