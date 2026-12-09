/**
 * A dispatch fire: a session started by hand, on the operator's own
 * prompt, by a summons, on the prompt the task writes from the summons's
 * facts (`summonsText`, dispatch/message-text.mjs), or for a scheduled run
 * on the default branch gone red, on the run's facts and the repo's
 * instruction (`redRunPrompt`, dispatch/workflow.mjs). Only a fresh
 * session's prompt ends in the line that says nobody is at it: a live
 * owner or role that takes a summons reads the summons without it. A
 * summons is judged by the
 * repo's `trust.start` first: a writer or assigner it leaves out gets the
 * one refusal comment, and nothing is reached or started. A written summons
 * on a PR then looks for the PR's owner (`ownerOf`, dispatch/deliveries.mjs):
 * where a live session owns it, the remark goes there, judged by
 * `trust.relay`, the session's link goes into the PR body, and no fresh
 * session starts, whatever `trust.task` says of the PR's author. Only
 * where nobody owns the PR does `trust.task` judge the author, and a fresh
 * session start.
 * A summons on an issue, an `@gov` remark or the ticket assigned to
 * `claude`, looks for the ticket's roles in the same place: the spec owner
 * its body names, and on a claimed ticket its builders (dispatch/builders.mjs).
 * Each is sent a notice, and where any takes it, no fresh session starts:
 * the roles hear the remark itself as any remark on the ticket. Whether a
 * role is live is learned by sending, so one that refuses as archived
 * leaves its role vacant. Only where no role takes it does `trust.task`
 * judge the author, and the fresh session that starts is the ticket's
 * spec owner: governor writes its link into the body as the owner link
 * (`nameSpecSession`, dispatch/deliveries.mjs), so the next summons
 * reaches it.
 * A red scheduled run whose run before went red too starts nothing: the
 * session the red before started is on the failure.
 */

import { carries } from './webhook/label-names.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';
import { strangerReason } from '../scripts/lib/dispatch-router.mjs';
import { DEFAULT_SESSION_NAME, GITHUB_SOURCE, refusedAs } from './deliveries.mjs';
import { runOf, turnsOn } from './repo-config.mjs';
import { fireRepoOf } from './repos.mjs';
import { STALE_RUNS_PAUSES_MS, baselineIn, freshRuns } from './runs.mjs';
import { relayOf, startNarrowed, startOf, taskOf } from './trust.mjs';
import { startKinds } from './start.mjs';
import { reportUnlooked, reportUnstarted, reportUntasked } from './uncounted.mjs';
import { RED } from './webhook/fire.mjs';
import { UNATTENDED } from './session-lines.mjs';
import { summonsText } from './message-text.mjs';
import { redRunPrompt } from './workflow.mjs';
import { MENTION } from './webhook/handle.mjs';
import { askedOf, rolesOf, rolesText } from './roles.mjs';

/**
 * Whether the scheduled run before `scheduled`, of the same workflow on
 * the default branch it ran on, went red too: its fire started a session that is on the failure,
 * and this red would start another to comment "this run too". The
 * run before is the completed scheduled one on that branch with the highest id
 * below this one's, read on past the first page while that holds none
 * ({@link baselineIn}): the list holds every event and branch. The list can
 * lag the run, so one lacking this run is read again
 * ({@link freshRuns}). A list it could not read, or that still lacks this
 * run, says no: a second session costs less than none on a red.
 *
 * @param {import('./webhook/fire.mjs').ScheduledRun} scheduled
 * @param {() => Promise<Pick<import('./workflow.mjs').WorkflowReader, 'workflowRuns'>>} getReader
 * @param {{ log: import('./turn.mjs').Deps['log'], sleep: import('./turn.mjs').TimeDeps['sleep'] }} deps
 * @returns {Promise<boolean>}
 */
const redBefore = async ({ workflowId, runId, branch }, getReader, { log, sleep }) => {
  const file = String(workflowId);
  /** @type {import('../scripts/lib/github-app.mjs').RunRow | null} */
  let before;
  try {
    const reader = await getReader();
    const got = await freshRuns(reader, file, runId, sleep, branch, { event: 'schedule', status: 'completed' });
    if (!got.fresh) {
      log('dispatch-scheduled-unread', { workflowId, runId, error: `the runs list still lacked run ${runId} after ${STALE_RUNS_PAUSES_MS.length} re-reads`, outcome: 'launching: the run before is unknown' });
      return false;
    }
    before = (await baselineIn(reader, file, branch, got.page, (rows) =>
      rows.filter((r) => r.id < runId && r.event === 'schedule' && r.status === 'completed').sort((a, b) => b.id - a.id)[0] ?? null)).baseline;
  } catch (error) {
    log('dispatch-scheduled-unread', { workflowId, runId, error: messageOf(error), outcome: 'launching: the run before is unknown' });
    return false;
  }
  if (before === null || !RED.has(String(before.conclusion))) return false;
  log('dispatch-launch', { workflowId, runId, outcome: 'skipped', reason: `scheduled run ${before.id} before it ended ${before.conclusion} too: its session is on the failure` });
  return true;
};

/**
 * Whether a summons was set going by someone the repo's `trust.start`
 * leaves out, and if so, say so: at info with the one refusal comment on
 * `on`, or at warn with none where an assigner could not be looked up.
 *
 * @param {{ repo: string, on: number, writer?: string | undefined, assigner?: string | undefined }} summons
 * @param {import('./turn.mjs').TurnContext} ctx
 * @returns {Promise<boolean>} true where nothing may start.
 */
const unstartedSummons = async ({ repo, on, writer, assigner }, ctx) => {
  const config = ctx.configOf(repo);
  const start = startOf(config);
  if (writer !== undefined) {
    if (start.includes(writer)) return false;
    await reportUnstarted({ reader: await ctx.readerFor(repo), unstarted: { repo, issue: on, start, by: [{ actor: '', kind: writer }] }, what: 'summoned', event: 'dispatch-launch', log: ctx.log });
    return true;
  }
  if (assigner === undefined || !startNarrowed(config)) return false;
  const reader = await ctx.readerFor(repo);
  const { kinds, error } = await startKinds({ reader, repo, logins: [assigner] });
  const kind = kinds.get(assigner.toLowerCase());
  if (kind === undefined) {
    reportUnlooked({ unlooked: { repo, issue: on, logins: [assigner], error: error ?? 'no lookup placed them' }, event: 'dispatch-launch', log: ctx.log });
    return true;
  }
  if (start.includes(kind)) return false;
  await reportUnstarted({ reader, unstarted: { repo, issue: on, start, by: [{ actor: assigner, kind }] }, what: 'summoned', event: 'dispatch-launch', log: ctx.log });
  return true;
};

/**
 * What a summons says to the live session that owns the PR it is on: that
 * a remark asked for a session, and that it comes to the owner, then the
 * summons as the task writes it ({@link summonsText}), which quotes the
 * remark and points at the PR. The fire's `writer` is an association,
 * such as `OWNER`, not a name, so it is not named here.
 *
 * @param {string} summoned the summons's text
 */
export const ownerText = (summoned) => [
  `An ${MENTION} remark asked for a session on this PR, and it comes to you because you own the PR.`,
  '',
  summoned,
].join('\n');

/**
 * The prompt the fresh session a dispatch fire starts opens with: the
 * operator's own, for a fire sent by hand; the summons as the task writes
 * it, for a summons; the run's facts and the repo's instruction, for a red
 * scheduled run. The task writes the last two whole, each ending in the
 * line that says nobody is at it.
 *
 * @param {import('./webhook/fire.mjs').DispatchFire} fire
 * @param {import('./workflow.mjs').Prompts} [prompts]
 * @returns {string}
 */
export const dispatchPrompt = (fire, prompts = {}) => {
  if (fire.summons !== undefined) return `${summonsText(fire.summons)}\n${UNATTENDED}`;
  if (fire.scheduled !== undefined) return redRunPrompt(fire.scheduled, prompts);
  return fire.prompt;
};

/**
 * What became of looking for the owner of the PR a written summons is on:
 * `none` where nobody owns it, or the lookup was not run; `held` where a
 * live session owns it but `trust.relay` leaves the writer out, so the
 * remark reaches nobody; `told`, the delivery to the owner.
 *
 * @typedef {{ kind: 'none' } | { kind: 'held', session: string } | { kind: 'told', told: import('./deliveries.mjs').Delivery }} Owned
 */

/** A delivery that sent nothing, for a lookup that failed. @type {import('./deliveries.mjs').Delivery} */
const UNSENT = Object.freeze({ ok: false, answered: null, refused: false, sessionUrl: null, error: null, fallback: null, skipped: null, relinked: null });

/**
 * What a summons on an issue tells each live role on it, above the roles:
 * what asked, and that it comes to the role in place of a fresh session.
 * Where the repo's `subscribeMessages` is on, a remark reaches the role as
 * any remark on the ticket does, so the notice does not repeat it. Where it
 * is off, nothing else carries the remark, so the notice quotes it, as the
 * summons's text does (`remark`). An assignment carries no text, so
 * its notice says who assigned the ticket. A remark's writer is known only
 * by its association, which is no name to tell a session.
 *
 * @param {{ issue: number, assigner?: string | undefined, remark: string | null }} summons
 */
export const roleNotice = ({ issue, assigner, remark }) => {
  const why = `it comes to you because you hold a role on #${issue}.`;
  if (assigner !== undefined) return `${assigner} assigned #${issue} to claude to ask for a session, and ${why} An assignment carries no text, so read the ticket and its newest comments for what is wanted.`;
  const asked = `An ${MENTION} comment on #${issue} asked for a session, and ${why}`;
  return remark === null ? `${asked} The comment reaches you as any comment on the ticket does.` : `${asked}\n\n${remark}`;
};

/**
 * Look for the live roles on the issue a summons is on, and send each a
 * notice ({@link roleNotice}): the spec owner the fire names, read by the
 * receiver from the body, and on a claimed ticket each builder, found as
 * every path finds a ticket's roles (`rolesOf`, dispatch/roles.mjs). A
 * spec owner that is also a builder is one send. Nothing is read on an unclaimed
 * ticket. `none` where the ticket names no role, or every role refused as
 * archived; `held` where it names one but `trust.relay` leaves the writer
 * out, so the remark reaches nobody and nothing starts beside it; `told`
 * otherwise. A builder lookup that fails, or a send that fails without a
 * refusal, is a `told` with its error, and nothing starts beside a session
 * that may be live. A builder found by its PR, refusing, hands the notice to
 * the live session on that PR's head branch.
 *
 * @param {{ repo: string, on: number, writer?: string | undefined, assigner?: string | undefined, ticket: import('./webhook/fire.mjs').SummonedTicket, summoned: string }} summons
 * @param {import('./turn.mjs').TurnContext} ctx
 * @returns {Promise<Owned>}
 */
const toRoles = async ({ repo, on, writer, assigner, ticket, summoned }, ctx) => {
  const config = ctx.configOf(repo);
  const relay = relayOf(config);
  const owner = ticket.owner ?? null;
  // A writer the repo's trust.relay leaves out reaches no role: where the
  // body already names one, nothing more is read to find the rest.
  const unrelayed = writer !== undefined && !relay.includes(writer);
  if (unrelayed && owner !== null) return { kind: 'held', session: owner };
  const remark = turnsOn(config, 'subscribeMessages') ? null : summoned;
  const { claim } = config.labels;
  // Nothing is read on an unclaimed ticket: its spec owner is its only role.
  const claimed = carries(ticket.labels, claim);
  /** @type {import('./roles.mjs').TicketRoles} */
  let roles;
  try {
    roles = await rolesOf({ issue: on, relay, claim, ticket: { state: ticket.state, labels: ticket.labels }, owner, ...(claimed ? { reader: await ctx.readerFor(repo), ownerOf: (/** @type {number} */ pr) => ctx.delivery().ownerOf(pr) } : {}) });
  } catch (error) {
    const why = `could not look for the builders of #${on}, so nothing starts beside a session that may be live: ${messageOf(error)}`;
    ctx.log('dispatch-launch', { level: 'error', repo, issue: on, error: why });
    return { kind: 'told', told: { ...UNSENT, error: why } };
  }
  // A spec owner that is also a builder found by its PR is sent with that
  // PR, so a refusal hands the notice to the live session on its branch.
  const sends = roles.holders;
  if (sends.length === 0) return { kind: 'none' };
  if (unrelayed) return { kind: 'held', session: sends.map((s) => s.session).join(', ') };
  const taken = (/** @type {import('./deliveries.mjs').Delivery} */ t) => t.ok || t.fallback?.outcome === 'forwarded';
  // A send that failed with no refusal, or a branch lookup after one that
  // failed, says nothing of the session: it may be live.
  const faults = (/** @type {import('./deliveries.mjs').Delivery} */ t) => !taken(t) && t.capped !== true && (!t.refused || t.fallback !== null);
  /** @type {import('./deliveries.mjs').Delivery[]} */
  const sent = [];
  // An assignment's notice says what it asks. A remark the notice quotes
  // is a quoted comment, and one that reaches the role on its own leaves
  // the notice asking nothing.
  const asked = askedOf(assigner !== undefined ? 'own' : remark === null ? 'notice' : 'quoted', ticket.state === 'open');
  for (const holder of sends) {
    const { session, role, owns } = holder;
    let told = await ctx.delivery().deliver({ session }, `${roleNotice({ issue: on, assigner, remark })}\n\n${rolesText(roles, holder, asked)}`, { source: GITHUB_SOURCE, kind: 'summons-notice', on: [on], owns, strict: true, ...(role === 'builder' ? {} : { specOwnerOf: on }) });
    // A refusal is no fault: what failed is handing the notice on.
    if (told.refused && faults(told)) told = { ...told, error: `${session} is ${refusedAs(told)}, and the live session on the head branch of PR ${owns.map((n) => `#${n}`).join(', ')} could not be found or did not take the notice` };
    sent.push(told);
    const outcome = told.ok ? 'forwarded' : taken(told) ? 'handed to the live session on its PR\'s head branch' : told.capped ? 'held at the message ceiling' : faults(told) ? 'not forwarded' : `its session is ${refusedAs(told)}`;
    ctx.log('dispatch-launch', { ...(faults(told) ? {} : { level: 'info' }), repo, issue: on, session, role, outcome, ...(faults(told) ? { error: told.error } : {}) });
  }
  const faulted = sent.find(faults);
  if (faulted !== undefined) return { kind: 'told', told: faulted };
  // A role held at the ceiling is live: nothing fresh starts beside it.
  const took = sent.find(taken) ?? sent.find((t) => t.capped === true);
  return took === undefined ? { kind: 'none' } : { kind: 'told', told: took };
};

/**
 * Look for the owner of the PR a written summons is on, and hand it the
 * remark: the session the PR body links, else the newest live session on
 * its head branch (`ownerOf`, dispatch/deliveries.mjs). Run only where the
 * repo's `prMessages` switch is on and `on` is a PR; otherwise, or where
 * nobody owns it, `none`. A linked session that answers archived, with no
 * live session on the branch, owns nothing either. A read whether `on` is a
 * PR that fails is `none`, logged at warn: a summons on an issue owes the
 * lookup nothing. A lookup that fails is a `told` with its error, and
 * nothing starts beside a session that may be live.
 *
 * @param {{ repo: string, on: number, writer: string, summoned: string }} summons
 * @param {import('./turn.mjs').TurnContext} ctx
 * @returns {Promise<Owned>}
 */
const toOwner = async ({ repo, on, writer, summoned }, ctx) => {
  const config = ctx.configOf(repo);
  if (!turnsOn(config, 'prMessages')) return { kind: 'none' };
  try {
    if (!(await (await ctx.readerFor(repo)).issue(on)).pull) return { kind: 'none' };
  } catch (error) {
    ctx.log('dispatch-launch', { level: 'warn', repo, issue: on, error: `could not read whether #${on} is a PR, so its owner is not looked for: ${messageOf(error)}` });
    return { kind: 'none' };
  }
  /** @type {string | null} */
  let session;
  try {
    ({ session } = await ctx.delivery().ownerOf(on));
  } catch (error) {
    const why = `could not look for the owner of PR #${on}, so nothing starts beside a session that may be live: ${messageOf(error)}`;
    ctx.log('dispatch-launch', { level: 'error', repo, issue: on, error: why });
    return { kind: 'told', told: { ...UNSENT, error: why } };
  }
  if (session === null) return { kind: 'none' };
  if (!relayOf(config).includes(writer)) return { kind: 'held', session };
  /** @type {import('./deliveries.mjs').Delivery} */
  let told;
  // Strict: a branch lookup that fails after a linked owner answers
  // archived fails the delivery, so no fresh session starts beside a
  // session that may be live.
  told = await ctx.delivery().deliver({ pr: on }, ownerText(summoned), { source: GITHUB_SOURCE, kind: 'summons', on: [on], strict: true });
  // Nobody took it and nobody else was found: the PR has no live owner.
  if (told.skipped !== null || (told.refused && told.fallback === null)) return { kind: 'none' };
  return { kind: 'told', told };
};

/**
 * A dispatch fire's plan: one session in the fire's repo, unclaimed and
 * holding nothing, unless the fire is a red scheduled run after a red
 * ({@link redBefore}), which plans none. The fire carries its name, or
 * the default. Its model and effort are the repo's config file's for its
 * section, `summons` or `redScheduledRun` (`runOf`,
 * dispatch/repo-config.mjs); a fire that names its own model keeps it.
 *
 * @param {import('./webhook/fire.mjs').DispatchFire & { repo?: string }} invocation
 * @param {import('./turn.mjs').TurnContext} ctx
 * @returns {Promise<import('./turn.mjs').Plan>}
 */
export const planDispatch = async (invocation, ctx) => {
  const repo = fireRepoOf(invocation);
  const { scheduled, summons, on, author, writer, assigner, ticket } = invocation;
  // A summons starts a session only where the repo's trust.start lets in
  // who set it going: its writer, or the assigner of an issue assigned to
  // the summons account, looked up only where start is narrowed.
  if (summons !== undefined && on !== undefined) {
    const refused = await unstartedSummons({ repo, on, writer, assigner }, ctx);
    if (refused) return { launches: [], unread: [] };
  }
  // A written summons on a PR goes to the PR's live owner, where it has
  // one: the summons sets work going, and the owner is already on it. No
  // fresh session starts beside it, and trust.task is not read: the PR's
  // author is not who the remark sets work going for.
  // A summons on an issue, the only one that names its ticket, goes to the
  // ticket's live roles, where it has any, in the same place: the spec
  // owner, and a claimed ticket's builders.
  const onIssue = on !== undefined && ticket !== undefined;
  // Every summons names its writer or its assigner, and only one on an issue names an assigner.
  if (summons !== undefined && on !== undefined) {
    const summoned = summonsText(summons);
    const owned = onIssue
      ? await toRoles({ repo, on, writer, assigner, ticket, summoned }, ctx)
      : await toOwner({ repo, on, writer: /** @type {string} */ (writer), summoned }, ctx);
    const where = onIssue ? 'an issue whose spec owner or builder the body or the builder lookup names' : 'a PR a live session owns';
    if (owned.kind === 'held') {
      ctx.log('dispatch-launch', { level: 'info', repo, issue: on, outcome: 'refused', session: owned.session, reason: `a summons by ${writer}, whom the repo's trust.relay leaves out, on ${where}: it reaches nobody, and no fresh session starts beside it` });
      return { launches: [], unread: [] };
    }
    if (owned.kind === 'told') {
      const { told } = owned;
      // A linked owner that answered archived and handed it on: the session
      // on the branch took it, and the refusal is no error.
      const handed = !told.ok && told.fallback?.outcome === 'forwarded';
      const error = told.ok || handed ? null : told.error;
      // Held at the ceiling: its own line has said so, and nothing starts beside the session.
      ctx.log('dispatch-launch', { ...(error === null || told.capped ? { level: 'info' } : {}), repo, issue: on, outcome: told.ok || handed ? 'forwarded' : 'not forwarded', sessionUrl: handed ? told.fallback?.sessionUrl : told.sessionUrl, ...(error === null ? {} : { error }), reason: onIssue ? `a summons on an issue with a spec owner or builder ${error === null ? 'that took the notice' : 'that may be live'}: no fresh session starts` : 'a summons on a PR a live session owns: it went to that session, and no fresh session starts' });
      return { launches: [], unread: [], result: { messaged: told } };
    }
  }
  // A summons names the issue or PR it is on and who opened it: a fresh
  // session's work is about it only where the repo's trust.task lets that
  // author in. A refusal starts nothing, and is said once on it, at info.
  if (on !== undefined && author !== undefined && !taskOf(ctx.configOf(repo)).includes(author)) {
    const stranger = { repo, issue: on, association: author };
    ctx.log('dispatch-launch', { level: 'info', repo, issue: on, outcome: 'refused', reason: `a summons: ${strangerReason(stranger)}` });
    await reportUntasked({ reader: await ctx.readerFor(repo), stranger, what: 'summoned', event: 'dispatch-launch', log: ctx.log });
    return { launches: [], unread: [] };
  }
  if (scheduled !== undefined && await redBefore(scheduled, () => ctx.readerFor(repo), ctx)) return { launches: [], unread: [] };
  const run = runOf(ctx.configOf(repo), scheduled === undefined ? 'summons' : 'redScheduledRun');
  return {
    launches: [{
      repo,
      // A summons on an issue that no live role took starts the ticket's
      // spec owner: unclaimed, and written into the body as its owner link.
      issue: onIssue ? on : null,
      claim: false,
      holdsRepo: false,
      asked: {
        // The task writes the prompt from the fire's facts and the repo's instruction.
        prompt: dispatchPrompt(invocation, ctx.prompts),
        sessionName: invocation.sessionName ?? DEFAULT_SESSION_NAME,
        ...run,
        ...(invocation.model === undefined ? {} : { model: invocation.model }),
      },
    }],
    unread: [],
  };
};
