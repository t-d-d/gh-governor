/**
 * The webhook receiver's decisions: a GitHub delivery in, the fires it means
 * queued.
 *
 * GitHub posts every event the App's webhook subscribes to ({@link
 * HOOK_EVENTS}), from every repo the App is installed on. The
 * receiver verifies the delivery is GitHub's (the HMAC over the raw body,
 * keyed by the secret both sides hold), decides what it means for the
 * dispatcher, and queues its fires on the lane the dispatcher task reads
 * (dispatch/lane.mjs). Three kinds of fire for issues and remarks: a `schedule`
 * fire naming the issue and a label just added to it, by anyone, queued only
 * where the repo's hook-table item lists the label as ready or cannot say
 * ({@link handle}), which the task dispatches if the label is one of the
 * repo's ready labels and the selection would, and no other; a `dispatch` fire with a prompt of its
 * own, for a mention of @gov (mention.mjs); and a `message` fire to the
 * session that owns what happened (subscribe.mjs): a comment or review
 * on a PR whose body names the session that wrote it, carrying the prompt
 * into that session and the dispatch as its fallback, and any other
 * comment, review, push or close on a PR or issue whose footer names a
 * session, with none. The task decides, so the receiver never reads the backlog. A
 * fourth, `workflow`, names a run on the default branch that went red, of
 * any workflow, and its file: a PR's sessions hear of a red CI (the file
 * the repo's config names) and of a red run of any workflow
 * declaring a deploy target (dispatch/workflow.mjs). A green run
 * queues nothing: each shipping job in it queues a `job` fire of its own
 * when it succeeds on the default branch, read off the `workflow_job`
 * payload's name, which carries the label it earns and the commit it built
 * (`shippingJob` in fire.mjs); the task labels the tickets the job shipped
 * and tells their sessions (dispatch/coverage.mjs and `ticketsOf` in
 * dispatch/workflow.mjs).
 * The receiver holds no GitHub token and reads no file, so the task reads
 * the run, the jobs, the PRs, the run before and the workflow file.
 * A scheduled run on the default branch that went red, of any workflow, queues a
 * `dispatch` fire instead: nobody dispatched it, so nobody is watching it,
 * and one fresh session looks into it. A run dispatched on a branch queues a
 * `branch-run` fire, whatever it concluded: the session that wrote the
 * commit it tested is waiting on it (dispatch/branch-run.mjs).
 * A fifth, `review`, runs the PR review (the repo's `review.checklist`) over
 * a PR opened, readied, pushed to or its body edited, naming the PR and its
 * head. A check that ended off the default branch queues one too, carrying
 * its commit and no PR: a check run completed, not governor's own, a
 * status that ended, or a workflow run completed. The task reviews each
 * open PR at that head, so a review that waited on a required check, or on
 * the CI run, reads the PR again when it ends.
 * A sixth, `conflicts`, is queued by a PR merged into the default branch: GitHub sends no
 * event when that merge leaves another PR conflicted, so the task reads every
 * open PR's mergeable state and tells the conflicted ones' sessions
 * (dispatch/conflicts.mjs).
 * Each delivery a measure wakes on (measures.mjs), such as a merge into
 * the default branch, also queues a `periodics` fire naming it as `counted`, beside
 * whatever else the delivery queues, so the repo's periodics are checked
 * on a turn of their own ({@link counting}), unless the repo's hook-table
 * item lists the measures its limits name and not this one. A delivery a
 * measure's filter wakes on, such as a label added to an issue or taken
 * off one, queues one for each measure a limit with that filter counts,
 * as the item lists them.
 * An issue opened, reopened, or edited with its body changed by anyone but
 * a bot, queues an `issueReview` fire naming it, whose turn runs the
 * repo's issue reviews on it (dispatch/issue-review.mjs). So does a label
 * added or removed, by anyone, where the repo's hook-table item lists the
 * label as one whose change can start a review, or cannot say.
 * An issue's body edited by anyone but a bot queues its spec owner's
 * message, told the edit may be its own; on a claimed ticket, a `ticket`
 * fire in its place, which reaches the builders too (dispatch/ticket-fire.mjs).
 * An issue closed queues a `schedule` fire naming it as `freed`. Its turn
 * starts nothing: it queues one `unblocked` fire for each open ticket the
 * issue directly blocked, in whichever listed owner's repo the ticket is,
 * and each runs in that repo's own turn under its own config
 * (dispatch/unblocked.mjs). A label added to a closed issue queues the same
 * fire carrying the label (`carried`), which a ticket's `Blocked until:`
 * line may wait for on its blockers, unless the payload's dependency
 * summary says the issue blocks no open ticket. The receiver never learns
 * which labels matter: the blocked ticket's turn decides. A close once ran the whole selection, cap
 * included, and every session that finished started two more; bounded to
 * what the close blocked, a chain advances one link per merge and cannot
 * fan out past the dependency graph.
 * A "blocked by" link removed from a ticket queues the selection fire a
 * ready label queues, for that ticket, where it carries one of the repo's
 * ready labels ({@link unlinkedFire}): GitHub sends no other event a ticket
 * freed by hand would be heard by, and it would wait for the sweep.
 * A PR merged into the default branch tells its owner session, as any close
 * does, and lists no blocked ticket: the merging session has no step left
 * after the merge, and can sign off.
 *
 * For a delivery whose repo's owner is listed, the receiver reads the
 * repo's item from the hook table once, before routing, as the task last
 * read the repo's file (hook-table.mjs), routes under it, and drops each
 * fire whose switch it says is off before it reaches the lane
 * ({@link handle}, switches.mjs):
 * a fire the task would refuse still costs a whole task. Anything the table
 * cannot say, the fire is queued and the task decides.
 *
 * One task at a time is the starter's to keep (starter.mjs), and one turn at
 * a time the task's: a dispatcher turn refreshes
 * the stored login, and two turns refreshing one login leave one of them
 * dead. The receiver only queues, so a burst of deliveries costs nothing
 * more than a queue of fires, each started in turn: a delivery that queues
 * three fires runs them one after another. The schedule fire itself
 * comes through here too ({@link handleSchedule}) and joins the same lane.
 *
 * A hook is the one request not GitHub's: an outside system posts signed
 * text to `/hooks/<owner>/<repo>/<hook>` (hook.mjs), and the receiver queues
 * a `hook` fire naming the hook, the key version and the text
 * ({@link handleHook}), unless the hook table says the repo's file lists no
 * such hook or has moved past that key version, or the hook has had its
 * hourly cap of fires (hook-table.mjs). Every other path is a GitHub
 * delivery.
 *
 * Pure: `handle` takes its I/O as `deps`. handler.mjs binds the real ones.
 */

import { carries } from './label-names.mjs';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ANY_BOT, HOOK_KEY_STALE, HOOK_PER_HOUR, FIRE_BUDGET, RELAY, REPO_NAME, RED, SUMMONERS, ownerListed, WORKFLOW_PATH, build, isCommit, fireWeight, shippingJob, upTo } from './fire.mjs';
import { HOOK_CLOCK_AHEAD_MS, HOOK_CLOCK_BEHIND_MS, HOOK_CLOCK_REASON, HOOK_HEADER, HOOK_TEXT_LIMIT, hookPath, readSignature, verifyHook } from './hook.mjs';
import { errorText } from './error-text.mjs';
import { MENTION, MENTION_EVENTS, bodyChanged, bodyEditFires, bodyEdited, closingPrFires, defaultBranch, deliveryReads, issueEventFires, mentionFires, offerFires, prEditFires, pullRequestFires, ticketFires } from './mention.mjs';
import { oneLine } from './wording.mjs';
import { droppedBy } from './switches.mjs';
import { pastReadingBound } from './subscribe.mjs';
import { wokenBy } from './measures.mjs';

/**
 * The events the receiver acts on, which the App's webhook subscribes to:
 * check runs and statuses, for a check that ended on a PR's head, issues
 * for the selection, issue dependencies, for a blocker unlinked from a
 * ready ticket, the three a mention of @gov can arrive in
 * (mention.mjs), pull requests, for a push or a close an owner hears
 * of, workflow jobs, for a shipping job that succeeded on main,
 * and workflow runs, for a red main, a red deploy and a run that ended on
 * a PR's head. Alphabetical, as
 * GitHub lists them. The nightly `dispatch-app-events` check holds the
 * App's subscription to cover them (scripts/lib/conformance-app-events.mjs).
 */
export const HOOK_EVENTS = Object.freeze(['check_run', 'issue_comment', 'issue_dependencies', 'issues', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'status', 'workflow_job', 'workflow_run']);

/**
 * The repository permissions governor uses, each at the level it needs,
 * keyed as GitHub's API names them and named as the App's settings page
 * does. The deploy's `app-permissions` and `installation-permissions` checks
 * hold the App, and each installation on a listed owner, to cover them
 * (scripts/lib/conformance-app-permissions.mjs), and docs/self-hosting.md
 * lists the same.
 *
 * - Contents: the config file, prompt files, compares, the review's merge.
 * - Issues: comments, labels, the claim, body edits, blockers.
 * - Pull requests: PR reads, the session link in a PR's description.
 * - Actions: runs and jobs, for CI and deploy messages, and the review's read of the CI run at a PR's head.
 * - Checks: the review's reads of required checks, and its `governor` check.
 * - Commit statuses: the review's reads of required statuses.
 * - Metadata: every App has it.
 *
 * @type {ReadonlyArray<Readonly<{ key: string, name: string, level: 'read' | 'write' }>>}
 */
export const APP_PERMISSIONS = Object.freeze([
  Object.freeze({ key: 'contents', name: 'Contents', level: 'write' }),
  Object.freeze({ key: 'issues', name: 'Issues', level: 'write' }),
  Object.freeze({ key: 'pull_requests', name: 'Pull requests', level: 'write' }),
  Object.freeze({ key: 'actions', name: 'Actions', level: 'read' }),
  Object.freeze({ key: 'checks', name: 'Checks', level: 'write' }),
  Object.freeze({ key: 'statuses', name: 'Commit statuses', level: 'read' }),
  Object.freeze({ key: 'metadata', name: 'Metadata', level: 'read' }),
]);

/**
 * The key, read once per warm environment. A read that failed (a throttle,
 * a permission the role lost) is not kept: keeping it would hand every later
 * delivery the same rejection for the environment's life.
 *
 * @param {() => Promise<string>} read
 * @returns {() => Promise<string>}
 */
export const cachedSecret = (read) => {
  /** @type {Promise<string> | null} */
  let once = null;
  return () => (once ??= read().catch((error) => {
    once = null;
    throw error;
  }));
};

/**
 * The dispatcher's App ID from the receiver's configuration (`APP_ID`), or
 * undefined when it is not one: a receiver that knows no App takes no
 * comment for the PR review's.
 *
 * @param {unknown} value
 * @returns {number | undefined}
 */
export const appIdOf = (value) => {
  const text = String(value ?? '').trim();
  const id = Number(text);
  return /^[1-9]\d*$/.test(text) && Number.isSafeInteger(id) ? id : undefined;
};

/**
 * Whether `signature` is GitHub's `sha256=<hex>` HMAC of `body` under
 * `secret`. A constant-time compare, so a wrong signature costs the same as
 * a right one.
 *
 * @param {string} secret
 * @param {string | Buffer} body The raw bytes GitHub signed.
 * @param {string | undefined} signature The X-Hub-Signature-256 header.
 * @returns {boolean}
 */
export const verifySignature = (secret, body, signature) => {
  if (typeof signature !== 'string' || !signature.startsWith('sha256=')) return false;
  const given = Buffer.from(signature.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(body).digest();
  return given.length === expected.length && timingSafeEqual(given, expected);
};

/**
 * @typedef {import('./fire.mjs').Fire} Fire
 * @typedef {import('./fire.mjs').FireMessage} FireMessage
 * @typedef {{ fire: Fire, reason: string, key?: string, ready?: readonly string[], reviewLabel?: { label: string, change: 'labeled' | 'unlabeled' }, claimed?: { labels: string[], replaces: string | null }, filter?: string, fallback?: Queued }} Queued One fire, and the key that tells it from the delivery's others. `fallback`: the fire queued in its place where the item's switches drop it.
 *   `claimed`: a ticket fire's issue's labels, and the key of the spec
 *   owner's message it replaces ({@link settleClaims}).
 *   `ready`: a selection fire's ticket's labels, one of which must be a
 *   ready label for the fire to queue; the receiver names the first the
 *   repo's hook-table item lists as the fire's label ({@link switchedOn}).
 *   `reviewLabel`: an issue review fire's label change, which the repo's
 *   hook-table item must list for the change for the fire to queue
 *   ({@link switchedOn}).
 *   `filter`: the filter that woke a `periodics` fire's measure
 *   (measures.mjs), where its own events did not, such as a label
 *   change. The fire queues only where the repo's hook-table item
 *   lists the measure under that filter, or cannot say ({@link switchedOn}).
 * @typedef {{ fires: Queued[], reason: string }} Decision
 */

/**
 * A delivery's ticket fires settled by the repo's claim label (`claim`):
 * a ticket fire whose issue carries the label queues, and the spec owner's
 * own message it replaces does not; one whose issue does not carry it does
 * not queue, and the spec owner's message goes as before. Where the hook
 * table cannot say which label claims a ticket (null: no item, or a
 * failed read), the ticket fire queues and
 * the task decides (docs/constraints/dispatcher-state.md). Undefined, for
 * a delivery routed with no hook table to judge by: no ticket fire queues.
 *
 * @param {Decision} decision
 * @param {string | null | undefined} claim
 * @returns {Decision}
 */
const settleClaims = (decision, claim) => {
  const tickets = decision.fires.filter((q) => q.claimed !== undefined);
  if (tickets.length === 0) return decision;
  let fires = decision.fires;
  /** @type {string[]} */
  const reasons = [];
  for (const ticket of tickets) {
    const claimed = /** @type {{ labels: string[], replaces: string | null }} */ (ticket.claimed);
    const queues = claim === null || (claim !== undefined && carries(claimed.labels, claim));
    if (!queues) {
      fires = fires.filter((q) => q !== ticket);
      continue;
    }
    fires = fires.filter((q) => !(q.fire.kind === 'message' && claimed.replaces !== null && q.key === claimed.replaces));
    reasons.push(claim === null ? `${ticket.reason}, as the hook table names no claim label` : ticket.reason);
  }
  return { fires, reason: [decision.reason, ...reasons].filter(Boolean).join('; ') };
};

/** @param {string} reason @returns {Decision} */
const nothing = (reason) => ({ fires: [], reason });

/** @param {Queued} queued @returns {Decision} */
const one = (queued) => ({ fires: [queued], reason: queued.reason });

/** @param {Decision} first @param {Decision} then @returns {Decision} */
const both = (first, then) => ({
  fires: [...first.fires, ...then.fires],
  reason: [first.reason, then.reason].filter(Boolean).join('; '),
});

/**
 * One `pull_request` `edited` delivery's `closingPr` and `prEdit` fires as
 * one ordered turn. Where the edit both moved the session link and made the
 * body close an issue, only the `prEdit` fire is queued, marked `closing`:
 * its turn settles the PR's owner first and then runs the closing check, so
 * the dispatch comment names whoever owns the PR (dispatch/take.mjs). Two
 * fires would race, and a closing check that ran first would name the
 * editor. The `closingPr` fire rides along as `fallback`, queued in its
 * place where the item's switches drop the `prEdit` fire
 * ({@link switchedOn}). Either alone is queued as it is.
 *
 * @param {Decision} closing
 * @param {Decision} moved
 * @returns {Decision}
 */
const orderedEdit = (closing, moved) => {
  const [check] = closing.fires;
  const [edit] = moved.fires;
  if (check === undefined || edit === undefined || edit.fire.kind !== 'prEdit') return both(closing, moved);
  return { fires: [{ ...edit, fire: { ...edit.fire, closing: true }, fallback: check }], reason: [moved.reason, closing.reason].filter(Boolean).join('; ') };
};

/**
 * The conclusions of a run on the default branch a fire is queued for, whatever its
 * workflow: the task decides what each means. A green run's
 * shipping jobs fired on their own ({@link jobFire}), so the run says
 * nothing they did not. A skipped or cancelled run shipped nothing and
 * broke nothing; a Deliver skipped because CI failed is covered by CI's. A
 * timed-out run is queued as a failure: it broke the deploy as surely, and
 * the task reads only `failure` as red.
 */
const CONCLUSIVE = new Set(['failure', 'timed_out']);

/**
 * A scheduled run on main that went red: a `dispatch` fire starting one
 * fresh session on it, or why not. Nobody dispatched the run, so no session
 * is watching it; a run a session dispatched is that session's to watch.
 * A re-run is someone already looking, the first attempt's session or a
 * person. A workflow that stays red goes red on every scheduled run, and
 * the payload does not say how the run before ended: the fire names the
 * workflow and the run, and the task, which holds a token, starts nothing
 * when the run before was red too.
 *
 * @param {any} run The payload's `workflow_run`, completed and scheduled.
 * @param {string} main The repo's default branch.
 * @returns {Decision}
 */
const scheduledRedFire = (run, main) => {
  const name = oneLine(run?.name);
  if (run?.head_branch !== main) return nothing(`scheduled ${name} run ${run?.id} on ${run?.head_branch}, not ${main}`);
  if (!RED.has(String(run?.conclusion))) return nothing(`scheduled ${name} run ${run?.id} ended ${run?.conclusion}: nothing to look into`);
  if ((run?.run_attempt ?? 1) > 1) return nothing(`scheduled ${name} run ${run?.id} attempt ${run?.run_attempt}: its first attempt started a session`);
  if (!(Number.isSafeInteger(run?.workflow_id) && run.workflow_id > 0 && Number.isSafeInteger(run?.id) && run.id > 0)) {
    return nothing(`scheduled ${name} run ${run?.id} names no workflow and run the task can read`);
  }
  const commit = String(run?.head_sha ?? '').slice(0, 12);
  // The run's facts: the task writes the prompt, with the repo's instruction
  // (`redRunPrompt`, dispatch/workflow.mjs), since the receiver reads no config file.
  return one({
    fire: build.scheduled({
      scheduled: {
        workflowId: run.workflow_id,
        runId: run.id,
        branch: main,
        name,
        conclusion: String(run.conclusion),
        url: String(run.html_url),
        commit,
        ...(typeof run.path === 'string' ? { path: run.path } : {}),
      },
      sessionName: upTo(`Scheduled ${name} red ${commit}`, 100),
    }),
    reason: `scheduled ${name} run ${run.id} on ${main} ended ${run.conclusion}: start a session on it`,
  });
};

/**
 * A run dispatched on a branch, finished: a `branch-run` fire naming it and
 * the branch, whatever it concluded, or why not. A session dispatches one
 * (an emulator, device or Apple run, CI's one-client leg) and waits on it
 * before it raises or readies its PR; the task tells
 * the session that wrote the commit it tested (dispatch/branch-run.mjs). A
 * re-run is told too: someone re-ran it to wait on it. One on the default
 * branch is not: its head commit is the last merge's, not the dispatcher's.
 *
 * @param {any} run The payload's `workflow_run`, completed, dispatched, and not on the default branch.
 * @returns {Decision}
 */
const branchRunFire = (run) => {
  const name = oneLine(run?.name);
  const branch = run?.head_branch;
  if (typeof branch !== 'string' || branch === '') return nothing(`dispatched ${name} run ${run?.id} names no branch`);
  if (name === '' || !Number.isSafeInteger(run?.id) || run.id <= 0 || !isCommit(run?.head_sha)
    || typeof run?.html_url !== 'string' || !run.html_url.startsWith('https://') || typeof run?.conclusion !== 'string' || run.conclusion === '') {
    return nothing(`dispatched ${name} run ${run?.id} on ${branch} names no workflow, run, link, conclusion or commit the task can read`);
  }
  return one({
    fire: build.branchRun({
      name,
      runId: run.id,
      url: run.html_url,
      conclusion: run.conclusion,
      headSha: run.head_sha,
      branch,
      runAttempt: Number.isInteger(run.run_attempt) ? run.run_attempt : undefined,
    }),
    reason: `dispatched ${name} run ${run.id} on ${branch} ended ${run.conclusion}: tell the session waiting on it`,
  });
};

/**
 * A finished run: on the default branch `main`, a `workflow` fire naming
 * it, or why not. A scheduled run is {@link scheduledRedFire}'s, routed
 * before this, and one dispatched on another branch {@link branchRunFire}'s.
 * Whether the run is CI is the task's to read from the repo's config: the fire names what started it, and the task refuses a CI run
 * that tested no merge.
 *
 * @param {any} payload
 * @param {string} main The repo's default branch.
 * @returns {Decision}
 */
const workflowRunFire = (payload, main) => {
  const run = payload?.workflow_run;
  const name = String(run?.name);
  if (payload?.action !== 'completed') return nothing(`workflow_run ${payload?.action}: only a completed run is told`);
  if (run?.event === 'workflow_dispatch' && run?.head_branch !== main) return branchRunFire(run);
  if (run?.head_branch !== main) return nothing(`${name} run ${run?.id} on ${run?.head_branch}, not ${main}`);
  if (run?.conclusion === 'success') return nothing(`${name} run ${run?.id} on ${main} ended success: each shipping job in it fired on its own`);
  if (!CONCLUSIVE.has(String(run?.conclusion))) return nothing(`${name} run ${run?.id} ended ${run?.conclusion}: nothing to tell`);
  const reason = `${name} run ${run.id} on ${main} ended ${run.conclusion}`;
  return one({
    fire: build.workflow({
      name,
      path: typeof run.path === 'string' && WORKFLOW_PATH.test(run.path) ? run.path : undefined,
      branch: main,
      event: typeof run.event === 'string' && run.event !== '' ? run.event : undefined,
      runId: run.id,
      url: run.html_url,
      conclusion: run.conclusion === 'timed_out' ? 'failure' : run.conclusion,
      headSha: run.head_sha,
      runAttempt: Number.isInteger(run.run_attempt) ? run.run_attempt : undefined,
    }),
    reason,
  });
};

/**
 * A shipping job that succeeded on the default branch `main`: a `job` fire naming
 * it, the label its name carries and the commit it built, or why not. Read
 * from the payload alone: the name carries the marker, the run id, head and
 * page are the job's own. A job that failed, was skipped or cancelled
 * shipped nothing; its run's end, red, is {@link workflowRunFire}'s. A
 * re-run attempt fires too: its first attempt's job did not succeed, or the
 * cursor (dispatch/runs.mjs) stops the task telling twice.
 *
 * @param {any} payload
 * @param {string} main The repo's default branch.
 * @returns {Decision}
 */
const jobFire = (payload, main) => {
  const job = payload?.workflow_job;
  const name = oneLine(job?.name);
  const run = Number.isSafeInteger(job?.run_id) ? job.run_id : null;
  if (payload?.action !== 'completed') return nothing(`workflow_job ${payload?.action}: only a completed job is read`);
  if (job?.conclusion !== 'success') return nothing(`job ${job?.id} "${name}" of run ${run} ended ${job?.conclusion}: only a success shipped`);
  if (job?.head_branch !== main) return nothing(`job ${job?.id} "${name}" of run ${run} on ${job?.head_branch}, not ${main}`);
  const marked = shippingJob(name);
  if (marked === null) return nothing(`job ${job?.id} "${name}" of run ${run} on ${main} carries no shipping marker: it earns no label`);
  if (run === null || run <= 0 || !Number.isSafeInteger(job?.id) || job.id <= 0 || !isCommit(job?.head_sha)
    || typeof job?.html_url !== 'string' || !job.html_url.startsWith('https://') || typeof job?.workflow_name !== 'string' || job.workflow_name.trim() === '') {
    return nothing(`job ${job?.id} "${name}" of run ${run} names no run, job id, workflow, commit or link the task can read`);
  }
  // The task takes a whole commit id only (parseFire): a short one queued
  // here would fail there, and the label with it.
  if (marked.commit !== undefined && !isCommit(marked.commit)) {
    return nothing(`job ${job.id} "${name}" of run ${run} names commit ${marked.commit}, not a whole commit id the task can read`);
  }
  return one({
    fire: build.job({
      name,
      workflow: oneLine(job.workflow_name),
      branch: main,
      runId: run,
      jobId: job.id,
      url: job.html_url,
      headSha: job.head_sha,
      label: marked.label,
      commit: marked.commit ?? job.head_sha,
      runAttempt: Number.isInteger(job.run_attempt) ? job.run_attempt : undefined,
    }),
    reason: `job "${name}" of ${job.workflow_name} run ${run} succeeded on ${main}: label ${marked.label} and tell what it shipped`,
  });
};

/** The `pull_request` actions the PR review runs on; `edited` only when the body ({@link bodyChanged}) or the base changed. */
const REVIEWED = new Set(['opened', 'ready_for_review', 'synchronize', 'edited']);

/**
 * A PR the review should read again: a `review` fire naming it and the head
 * it was queued for, keyed apart from the owners' fires on the same
 * delivery. A draft is the task's to skip: it reads the PR anyway.
 *
 * @param {any} payload
 * @returns {Decision}
 */
const reviewFire = (payload) => {
  const action = payload?.action;
  const pr = payload?.pull_request;
  if (!REVIEWED.has(String(action))) return nothing(`pull_request ${action}: not one the PR review reads`);
  if (action === 'edited' && !bodyChanged(payload, pr?.body) && payload?.changes?.base === undefined) return nothing(`#${pr?.number} edited, no body change it can read and its base unchanged: nothing for the PR review`);
  if (!Number.isInteger(pr?.number) || pr.number <= 0) return nothing(`pull_request ${action} names no PR number: nothing to review`);
  const head = pr?.head?.sha;
  return one({
    fire: build.review({ pr: pr.number, headSha: isCommit(head) ? head : undefined }),
    reason: `#${pr.number} ${action}: review it`,
    key: 'review',
  });
};

/**
 * A commit a check on some PR's head may have finished at: one `review`
 * fire carrying the commit and no PR. The task reviews each open PR whose
 * head it is, as if named, and none where no open PR is at it. The review
 * skips a PR whose required checks, or CI run at the head, have not
 * finished, so each one's end is when it is read again; a re-run that turns
 * a red check green is read the same way. No PR is named because a fork's
 * PR is on no `workflow_run` or `check_run` payload, a `status` payload
 * lists none, and the receiver holds no token to look one up.
 *
 * @param {string} sha
 * @param {string} reason
 * @returns {Decision}
 */
const headReview = (sha, reason) => one({ fire: build.review({ headSha: sha }), reason, key: 'review' });

/**
 * A run that finished off the default branch: a review of the commit it ran
 * on ({@link headReview}), whether or not its payload lists a PR. Where the
 * file names `workflows.ci` and `review.waitForCi` is not false, the review
 * waits for that run itself to be marked complete, which only this event
 * reports.
 *
 * @param {any} payload
 * @param {string} main The repo's default branch.
 * @returns {Decision}
 */
const finishedRunReviews = (payload, main) => {
  const run = payload?.workflow_run;
  // A fork's branch can share the default branch's name: its head is still a PR's.
  const fork = typeof run?.head_repository?.full_name === 'string' && run.head_repository.full_name !== payload?.repository?.full_name;
  if (payload?.action !== 'completed' || (run?.head_branch === main && !fork) || !isCommit(run?.head_sha)) return nothing('');
  return headReview(run.head_sha, `${String(run?.name)} run ${run?.id} finished on ${run.head_sha.slice(0, 12)}: review the open PRs at that head`);
};

/**
 * A check run that completed off the default branch: a review of its commit
 * ({@link headReview}). The run's own end can lag its jobs' checks by
 * minutes, and a check from another App has no run at all. A check from
 * governor's own App queues nothing: its `governor` check ending would queue
 * a review that posts another, and a review that did not run leaves no
 * comment marker to stop the repeat. Without the App's id the receiver
 * cannot tell its own check, so it queues none.
 *
 * @param {any} payload
 * @param {string} main The repo's default branch.
 * @param {number | undefined} appId
 * @returns {Decision}
 */
const finishedCheckReview = (payload, main, appId) => {
  const check = payload?.check_run;
  if (payload?.action !== 'completed') return nothing(`check_run ${payload?.action}: only a finished check is read`);
  if (appId === undefined) return nothing(`check run "${String(check?.name)}" finished, and with no App id the receiver cannot tell governor's own: nothing queued`);
  if (check?.app?.id === appId) return nothing(`check run "${String(check?.name)}" is governor's own: its end reviews nothing`);
  if (check?.check_suite?.head_branch === main) return nothing(`check run "${String(check?.name)}" finished on ${main}: no PR's head to review`);
  if (!isCommit(check?.head_sha)) return nothing(`check run "${String(check?.name)}" names no commit: nothing to review`);
  return headReview(check.head_sha, `check run "${String(check.name)}" finished ${String(check.conclusion)} on ${check.head_sha.slice(0, 12)}: review the open PRs at that head`);
};

/** The `status` states that end a commit status. */
const FINAL_STATUS = new Set(['success', 'failure', 'error']);

/**
 * A commit status that ended: a review of its commit ({@link headReview}).
 * A pending one has not ended, and one on a commit only the default branch
 * holds is on no PR's head.
 *
 * @param {any} payload
 * @param {string} main The repo's default branch.
 * @returns {Decision}
 */
const finalStatusReview = (payload, main) => {
  const context = String(payload?.context);
  if (!FINAL_STATUS.has(String(payload?.state))) return nothing(`status "${context}" ${payload?.state}: only a final status is read`);
  /** @type {any[]} */
  const branches = Array.isArray(payload?.branches) ? payload.branches : [];
  if (branches.length > 0 && branches.every((b) => b?.name === main)) return nothing(`status "${context}" is on a commit only ${main} holds: no PR's head to review`);
  if (!isCommit(payload?.sha)) return nothing(`status "${context}" names no commit: nothing to review`);
  return headReview(payload.sha, `status "${context}" ended ${payload.state} on ${payload.sha.slice(0, 12)}: review the open PRs at that head`);
};

/**
 * The measures a delivery wakes (measures.mjs), each a `periodics` fire
 * naming it, whose turn plans the repo's due periodics
 * (dispatch/periodics-fire.mjs), carrying `base` where the measure gives
 * one. No other fire carries the count. The receiver reads no config file,
 * so it queues the fires in every listed repo, and drops them only where
 * the repo's item says periodics is off, or lists the measures the repo's
 * limits name and not this one, or, for a fire a filter woke, lists the
 * measures a limit with that filter names and not this one
 * ({@link switchedOn}).
 *
 * The fires go once into the delivery's decision: where a route places
 * them (`count`), beside the fire the event is chiefly for, else after
 * every other fire ({@link routeFor}).
 *
 * @param {string | undefined} event
 * @param {any} payload
 * @param {string | null} main
 */
const counting = (event, payload, main) => {
  const fires = wokenBy(event, payload, main).map(({ name, base, by }) => one({
    fire: build.periodics({ counted: name, base }),
    reason: by === undefined ? `count it for the repo's periodics (${name})` : `check the repo's periodics that count ${name} by its ${by}`,
    // A label change on a closed issue wakes two measures by one filter, and
    // a FIFO queue drops a second message under the same id.
    key: by === undefined ? 'periodics' : `periodics:${name}`,
    ...(by === undefined ? {} : { filter: by }),
  }));
  let placed = false;
  /** @param {Decision} decision @returns {Decision} */
  const count = (decision) => {
    if (placed) return decision;
    placed = true;
    return fires.reduce(both, decision);
  };
  return count;
};

/**
 * An issue opened, reopened, or edited with its body changed: a
 * `issueReview` fire naming it, so its turn runs each of the repo's issue
 * reviews the issue calls for (dispatch/issue-review.mjs). An edit counts
 * only where {@link bodyEdited} reads it as a body edit, the same test the
 * relay uses. A title-only edit changes nothing a review reads, even where
 * GitHub sends `changes.body` with no old body. A body edit a bot made is
 * governor's own (a spec session's link written), and must not spend a
 * review's round; a session edits as the owner's account, so its edits
 * still run one. Judged from the payload alone; the fire needs
 * `issueReviews`, so {@link handle} drops it where the repo's item says
 * that switch is off, and the task judges the author by `trust.review`.
 *
 * @param {any} payload
 * @returns {Decision}
 */
const issueReviewFire = (payload) => {
  const number = payload?.issue?.number;
  const action = payload?.action;
  if (!Number.isInteger(number) || number <= 0) return nothing('');
  if (action === 'edited' && !bodyEdited(payload)) return nothing('');
  if (action !== 'opened' && action !== 'reopened' && action !== 'edited') return nothing('');
  return one({ fire: build.issueReview({ issue: number }), reason: `issue #${number} ${action}: run its issue reviews`, key: 'issueReview' });
};

/**
 * A label added to or removed from an issue: an `issueReview` fire naming
 * it, carrying the label and the change, whoever made it, as a ready
 * label's selection fire is queued. A label added can bring the issue into
 * a review's `when.labels` or change a `byLabel` entry it matches, and one
 * removed can take it out of a `when.exclude` or change a `byLabel` entry.
 * Routing reads only the payload: {@link handle} drops the fire where the
 * repo's hook-table item says no review names the label for that change,
 * so a review's conclusion labels and the claim label start nothing, and
 * where it says `issueReviews` is off. The turn reads the issue's labels as
 * they are now, and skips a review whose newest marker carries its key.
 *
 * @param {any} payload
 * @returns {Decision}
 */
const labelReviewFire = (payload) => {
  const number = payload?.issue?.number;
  const action = payload?.action;
  const label = payload?.label?.name;
  if (!Number.isInteger(number) || number <= 0) return nothing('');
  if ((action !== 'labeled' && action !== 'unlabeled') || typeof label !== 'string' || label === '') return nothing('');
  return one({ fire: build.issueReview({ issue: number }), reason: `issue #${number} ${action} ${label}: run its issue reviews if a review names the label`, key: 'issueReview', reviewLabel: { label, change: action } });
};

/**
 * A PR merged into the default branch `main`: a `conflicts` fire naming
 * it, its merge commit and the branch, so every open PR the merge left
 * conflicted is told, and a `periodics` fire for the merge. Keyed
 * apart from the owners' fires on the same delivery.
 *
 * @param {any} payload
 * @param {string} main The repo's default branch.
 * @param {(decision: Decision) => Decision} count Places the delivery's periodics fires.
 * @returns {Decision}
 */
const mergedFire = (payload, main, count) => {
  const pr = payload?.pull_request;
  if (payload?.action !== 'closed' || pr?.merged !== true) return nothing('');
  if (pr?.base?.ref !== main) return nothing(`#${pr?.number} merged into ${pr?.base?.ref}, not ${main}: ${main} did not move`);
  const sha = pr?.merge_commit_sha;
  if (!Number.isInteger(pr?.number) || pr.number <= 0 || !isCommit(sha)) {
    return count(nothing(`#${pr?.number} merged with no merge commit named: no conflict check`));
  }
  return count(one({ fire: build.conflicts({ pr: pr.number, sha, base: main }), reason: `#${pr.number} merged into ${main}: check the open PRs for conflicts`, key: 'conflicts' }));
};

/**
 * A "blocked by" link removed from a ticket: the selection fire a ready
 * label queues, naming the ticket, or why not. GitHub sends the removal to
 * each side's repo, `blocked_by_removed` to the blocked ticket's, naming it
 * as `blocked_issue`, and `blocking_removed` to the blocker's: only the
 * first queues, so one removal is one fire, in the ticket's own repo. The
 * fire carries the ticket's labels as `ready`, for {@link switchedOn} to
 * judge against the repo's ready labels; the turn reads the ticket's
 * blockers and labels afresh, so one still blocked is skipped as for a
 * label. Who removed the link decides nothing, as for a label. A link added
 * queues nothing: the selection already skips a blocked ticket.
 *
 * @param {any} payload
 * @returns {Decision}
 */
const unlinkedFire = (payload) => {
  const action = String(payload?.action);
  if (action === 'blocked_by_added' || action === 'blocking_added') return nothing(`issue_dependencies ${action}: a link added: the selection already skips a blocked ticket`);
  if (action === 'blocking_removed') return nothing('issue_dependencies blocking_removed: the blocked ticket\'s repo hears blocked_by_removed, which carries the fire');
  if (action !== 'blocked_by_removed') return nothing(`issue_dependencies ${action}: not one the dispatcher acts on`);
  const ticket = payload?.blocked_issue;
  const number = ticket?.number;
  if (!Number.isInteger(number) || number <= 0) return nothing('issue_dependencies blocked_by_removed names no blocked issue');
  const blocker = Number.isInteger(payload?.blocking_issue?.number) ? `#${payload.blocking_issue.number}` : 'a blocker';
  // The fire takes the delivery's repo, so a ticket that repo does not hold
  // would name another ticket by its number.
  const repo = String(payload?.repository?.full_name);
  if (!heldBy(ticket, repo)) return nothing(`${blocker} unlinked from #${number}, and #${number} is not ${repo}'s by its links: nothing to select here`);
  if (ticket?.state === 'closed') return nothing(`${blocker} unlinked from #${number}, and #${number} is closed: nothing to select`);
  /** @type {string[]} */
  const labels = (Array.isArray(ticket?.labels) ? ticket.labels : [])
    .map((/** @type {any} */ label) => (typeof label === 'string' ? label : label?.name))
    .filter((/** @type {unknown} */ name) => typeof name === 'string' && name !== '');
  if (labels.length === 0) return nothing(`${blocker} unlinked from #${number}, and #${number} carries no label, so no ready one`);
  return one({ fire: build.schedule({ issue: number }), reason: `${blocker} unlinked from #${number}: select it if it carries one of the repo's ready labels`, ready: labels });
};

/**
 * Whether an issue in a payload is `repo`'s, by its page link or its API
 * link. GitHub keeps a repo's name in either as `full_name` spells it, but
 * a name is matched without case, as GitHub matches it.
 *
 * @param {any} issue
 * @param {string} repo
 * @returns {boolean}
 */
const heldBy = (issue, repo) => {
  const want = repo.toLowerCase();
  const page = typeof issue?.html_url === 'string' ? issue.html_url.toLowerCase() : '';
  const api = typeof issue?.repository_url === 'string' ? issue.repository_url.toLowerCase() : '';
  return page.startsWith(`https://github.com/${want}/issues/`) || api === `https://api.github.com/repos/${want}`;
};

/**
 * What a delivery means for the dispatcher. Anything not listed queues
 * nothing: a session costs money and attention, and the schedule fire
 * covers whatever this misses.
 *
 * The App's one webhook carries every installation's deliveries
 * (docs/constraints/served-repos.md). A repository whose owner is off the list queues nothing; any
 * other's fires each name it. The receiver holds no token, so it reads no
 * config file: the turn applies the repo's (dispatch/repo-config.mjs). It
 * filters a workflow or merge event on facts in the payload alone, the
 * default branch among them, never by repo. Every listed
 * repo's PR routes to the PR review; {@link handle} drops it where the hook
 * table says the repo's file leaves `prReview` off, and the task refuses it
 * where the file does.
 *
 * @param {{ event: string | undefined, payload: any, owners: readonly string[], appId?: number | undefined, relay?: readonly string[], bodies?: readonly string[], claim?: string | null | undefined }} args
 * `owners`: the stack's owner list. `appId`: the dispatcher's own App,
 * whose comment alone is the PR review's, and which every trust list lets
 * in; without it, no comment is. `relay`: whose text may reach a running
 * session ({@link receiverRelay}), the defaults where the receiver knows
 * no other (mention.mjs). `bodies`: whose body may name a session, `relay`
 * where unset. `claim`: the repo's claim label, by which a claimed
 * ticket's comment, close or reopen queues a ticket fire; null where the
 * hook table cannot say, which queues it; left out, none queues
 * ({@link settleClaims}).
 * @returns {Decision}
 */
export const routeEvent = ({ event, payload, owners, appId, relay, bodies, claim }) => {
  const repo = payload?.repository?.full_name;
  if (typeof repo !== 'string' || !REPO_NAME.test(repo)) return nothing(`${event ?? 'unnamed'} delivery names no repository`);
  const owner = repo.slice(0, repo.indexOf('/'));
  if (!ownerListed(owners, owner)) return nothing(`delivery is for ${repo}, whose owner ${owner} is not on the owner list`);
  const decision = settleClaims(routeFor({ event, payload, appId, relay, bodies }), claim);
  return { ...decision, fires: decision.fires.map((queued) => ({ ...queued, fire: { ...queued.fire, repo } })) };
};

/**
 * A listed repo's delivery, routed.
 *
 * @param {{ event: string | undefined, payload: any, appId?: number | undefined, relay?: readonly string[] | undefined, bodies?: readonly string[] | undefined }} args
 * @returns {Decision}
 */
const routeFor = ({ event, payload, appId, relay, bodies }) => {
  const count = counting(event, payload, defaultBranch(payload));
  // A periodics fire no route placed goes after every other fire.
  return count(routeKind({ event, payload, appId, relay, bodies, count }));
};

/**
 * A listed repo's delivery, routed by its kind, with `count` placing the
 * periodics fires it wakes ({@link counting}).
 *
 * @param {{ event: string | undefined, payload: any, appId?: number | undefined, relay?: readonly string[] | undefined, bodies?: readonly string[] | undefined, count: (decision: Decision) => Decision }} args
 * @returns {Decision}
 */
const routeKind = ({ event, payload, appId, relay, bodies, count }) => {
  const trust = { appId, ...(relay === undefined ? {} : { relay }), ...(bodies === undefined ? {} : { bodies }) };
  // The remark, the body it is on and an edit's old body, each read once
  // and shared by every fire function an `issues` or remark delivery calls:
  // `readPost` keeps nothing between calls. A `pull_request` delivery's
  // fire functions still read the PR's body for themselves.
  const reading = () => ({ ...trust, reads: deliveryReads({ event, payload, ...trust }) });
  const main = defaultBranch(payload);
  const unbranched = nothing(`${event} delivery names no default branch: no run or merge on it to read`);
  if (event === 'issues') {
    const read = reading();
    const number = payload?.issue?.number;
    const action = payload?.action;
    const label = payload?.label?.name;
    /** @type {Decision | null} */
    let selection = null;
    // A label queues the selection whoever added it: a ready label governor
    // puts back after a launch that started nothing, or one an issue review
    // adds, is read as a person's. The task keeps such a launch from
    // starting again at once by its state-table record (dispatch/pickup.mjs),
    // and judges who added the label (`judgeReady`). Owners hear it below.
    if (action === 'labeled' && typeof label === 'string' && label !== '' && typeof number === 'number' && payload?.issue?.state === 'closed') {
      // A closed issue is no ticket to select: its label may free what it
      // blocks. Keyed apart from the delivery's other fires, and the freed
      // turn's own fires apart from the close's (dispatch/unblocked.mjs).
      const blocking = payload?.issue?.issue_dependencies_summary?.blocking;
      selection = blocking === 0
        ? nothing(`closed issue #${number} labelled ${label}, and it blocks no open ticket: nothing to free`)
        : one({ fire: build.schedule({ freed: number, carried: label }), reason: `closed issue #${number} labelled ${label}: queue what it blocks`, key: 'carried' });
    } else if (action === 'labeled' && typeof label === 'string' && label !== '' && typeof number === 'number') {
      // Routing reads only the payload: {@link handle} drops this fire where
      // the repo's hook-table item says the label is not one of its ready
      // labels, and the task ends the turn before the login where the file
      // says so.
      selection = one({ fire: build.schedule({ issue: number, label }), reason: `issue #${number} labelled ${label}: select it if it is one of the repo's ready labels` });
    } else if (action === 'closed') {
      // The close frees what it blocked, and is counted on a fire of its own.
      selection = typeof number === 'number'
        ? count(one({ fire: build.schedule({ freed: number }), reason: `issue #${number} closed: queue what it blocked` }))
        : nothing('issue closed with no number: nothing to free');
    }
    // The selection's fire, where there is one, beside the owner's,
    // and a label's issue review fire.
    if (selection !== null) return both(both(both(selection, issueEventFires(payload, read)), ticketFires({ event, payload, ...read })), labelReviewFire(payload));
    if (action === 'reopened') return both(both(issueEventFires(payload, read), ticketFires({ event, payload, ...read })), issueReviewFire(payload));
    if (action === 'labeled' || action === 'unlabeled') return both(issueEventFires(payload, read), labelReviewFire(payload));
    const mentioned = mentionFires({ event, payload, ...read }) ?? nothing(`issues ${action}: nothing to select from`);
    // An issue opened is counted on a fire of its own, beside any summons.
    const counted = action === 'opened' ? count(mentioned) : mentioned;
    const reviewed = both(counted, issueReviewFire(payload));
    // A body edit: the spec owner's message, or on a claimed ticket the
    // ticket fire in its place, settled by the claim label.
    return action === 'edited' ? both(both(reviewed, bodyEditFires(payload, read)), ticketFires({ event, payload, ...read })) : reviewed;
  }
  if (event === 'issue_dependencies') return unlinkedFire(payload);
  if (event === 'pull_request') {
    // A body edit that moved the session link: the owner hears it (dispatch/take.mjs).
    const reviewed = both(both(pullRequestFires(payload, trust), orderedEdit(closingPrFires(payload, trust), prEditFires(payload, trust))), reviewFire(payload));
    return main === null ? reviewed : both(reviewed, mergedFire(payload, main, count));
  }
  if (event === 'workflow_run' || event === 'workflow_job') {
    if (main === null) return unbranched;
    if (event === 'workflow_job') return jobFire(payload, main);
    if (payload?.action === 'completed' && payload?.workflow_run?.event === 'schedule') return scheduledRedFire(payload.workflow_run, main);
    return both(workflowRunFire(payload, main), finishedRunReviews(payload, main));
  }
  if (event === 'check_run' || event === 'status') {
    if (main === null) return unbranched;
    return event === 'check_run' ? finishedCheckReview(payload, main, appId) : finalStatusReview(payload, main);
  }
  if (MENTION_EVENTS.has(String(event))) {
    const read = reading();
    const written = mentionFires({ event, payload, ...read }) ?? nothing(`${event} ${payload?.action}: no ${MENTION} mention and no owner`);
    return event === 'issue_comment' ? both(both(written, ticketFires({ event, payload, ...read })), offerFires({ event, payload, ...read })) : written;
  }
  return nothing(`${event ?? 'unnamed'} event: not one the dispatcher acts on`);
};

/**
 * @typedef {{
 *   secret: () => Promise<string>,
 *   hookSecret: () => Promise<string>,
 *   listedHooks: import('./hook-table.mjs').HookTable['listed'],
 *   countFire: import('./hook-table.mjs').HookTable['count'],
 *   repoItem: import('./hook-table.mjs').HookTable['item'],
 *   now?: () => number,
 *   owners: readonly string[],
 *   appId: number | undefined,
 *   enqueue: (message: FireMessage, dedupId?: string) => Promise<string>,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} Deps
 *   `secret`: GitHub's webhook key. `hookSecret`: the stack's hook secret,
 *   every hook key's root (hook.mjs). `listedHooks`: the repo's item in the
 *   hook table (hook-table.mjs), the hooks its file listed when the task last
 *   read it. `countFire`: one more fire of a hook in the clock hour, taken
 *   only under its cap and once per signature (hook-table.mjs).
 *   `repoItem`: the repo's switches, ready labels, review labels, trust
 *   lists, claim label, measures and filtered measures in the hook table, as
 *   its file read when the task last read it (hook-table.mjs). `now`: the
 *   receiver's clock, which a hook's timestamp is held to and an hour's
 *   count is kept by.
 *
 * @typedef {{ path?: string | undefined, headers: Record<string, string | undefined>, body?: string | undefined, isBase64Encoded?: boolean | undefined }} Request
 *   `path`: the Function URL's raw path, a hook's (`/hooks/…`) or GitHub's.
 */

/**
 * A fire's deduplication id: the delivery's, so a redelivery is not a second
 * fire, and the session's beside it for an owner's, so a delivery's
 * fires are not one another's duplicates. SQS takes 128 characters; a
 * longer one is hashed.
 *
 * @param {string} delivery
 * @param {string | undefined} key
 */
const dedupId = (delivery, key) => {
  const id = key === undefined ? delivery : `${delivery}:${key}`;
  return id.length <= 128 ? id : createHash('sha256').update(id).digest('hex');
};

/**
 * Queue one fire. A queue that refused it is logged and rethrown: the
 * stack's tripwire reads the Lambda Errors metric, which a returned status
 * never reaches, and a fire the lane did not take is a delivery lost.
 *
 * @param {FireMessage} message
 * @param {string | undefined} dedupId The delivery id, so a redelivery is not a second fire; none for the schedule.
 * @param {Deps} deps
 * @returns {Promise<string>} The queued message's id.
 */
const queueFire = async (message, dedupId, deps) => {
  const { fire, ...context } = message;
  try {
    const messageId = await deps.enqueue(message, dedupId);
    deps.log('webhook-queued', { ...context, kind: fire.kind, messageId });
    return messageId;
  } catch (error) {
    deps.log('webhook-failed', { ...context, kind: fire.kind, error: errorText(error) });
    throw error;
  }
};

/** The payload's objects whose body the receiver reads for quotes. */
const BODIES = /** @type {const} */ (['comment', 'review', 'issue', 'pull_request']);

/**
 * Each body in `payload` the receiver reads as quoted whole, being too long
 * or too deeply nested to read in time (`pastReadingBound`, subscribe.mjs),
 * logged at info: such a body is built to be slow, and pages nobody.
 *
 * @param {unknown} payload
 * @param {string | undefined} event
 * @param {string | undefined} delivery
 * @param {Deps} deps
 */
const logUnreadBodies = (payload, event, delivery, deps) => {
  for (const name of BODIES) {
    const body = /** @type {any} */ (payload)?.[name]?.body;
    if (typeof body !== 'string' || !pastReadingBound(body)) continue;
    deps.log('body-read-as-quoted', { level: 'info', delivery: delivery ?? null, github: event ?? null, body: name, length: body.length });
  }
};

/**
 * An `issues` `edited` delivery logged at info with the keys of its
 * `changes`, and nothing of their content, so a delivery that misleads the
 * routing can be read from the log afterwards.
 *
 * @param {any} payload
 * @param {string | undefined} event
 * @param {string | undefined} delivery
 * @param {Deps} deps
 */
const logIssueEdited = (payload, event, delivery, deps) => {
  if (event !== 'issues' || payload?.action !== 'edited') return;
  const changes = payload?.changes;
  const keys = changes !== null && typeof changes === 'object' ? Object.keys(changes).slice(0, 20).map((k) => k.slice(0, 40)) : [];
  deps.log('issue-edited', { level: 'info', delivery: delivery ?? null, issue: Number.isInteger(payload?.issue?.number) ? payload.issue.number : null, changes: keys });
};

/**
 * One request: a hook's, on a `/hooks/` path ({@link handleHook}; 404 for
 * one under it that names no repo and hook), or else one delivery. A
 * delivery's status is what GitHub records against it: 401 for a
 * delivery that is not GitHub's, 400 for one it could not read, 200 for one
 * that changes nothing, its fires all dropped by the repo's switches or
 * ready labels among them, 202 for one that queued a fire. A queue that refused
 * the fire leaves as a throw, and GitHub records the 502 the Function URL
 * answers with, which an operator can redeliver.
 *
 * @param {Request} request
 * @param {Deps} deps
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
export const handle = async (request, deps) => {
  const headers = Object.fromEntries(Object.entries(request.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const raw = request.isBase64Encoded ? Buffer.from(request.body ?? '', 'base64') : Buffer.from(request.body ?? '', 'utf8');
  const hook = hookPath(request.path);
  if (hook === null) return { statusCode: 404, body: 'a hook path is /hooks/<owner>/<repo>/<hook>' };
  if (hook !== undefined) return handleHook(hook, headers[HOOK_HEADER], raw, deps);
  if (!verifySignature(await deps.secret(), raw, headers['x-hub-signature-256'])) {
    deps.log('webhook-refused', { delivery: headers['x-github-delivery'] ?? null });
    return { statusCode: 401, body: 'signature does not match' };
  }
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return { statusCode: 400, body: 'body is not JSON' };
  }
  const event = headers['x-github-event'];
  const delivery = headers['x-github-delivery'];
  logUnreadBodies(payload, event, delivery, deps);
  logIssueEdited(payload, event, delivery, deps);
  const decision = await judged(({ relay, bodies, claim }) => routeEvent({ event, payload, owners: deps.owners, appId: deps.appId, relay, bodies, claim }), listedRepo(payload, deps.owners), delivery, deps);
  if (decision.fires.length === 0) {
    // Never an error: an outsider who installed the App must not page anyone.
    deps.log('webhook-ignored', { level: 'info', delivery: delivery ?? null, github: event, reason: decision.reason });
    return { statusCode: 200, body: decision.reason };
  }
  // In order, each awaited: a throw leaves the rest unqueued, and GitHub's
  // redelivery queues them, the ones already taken dropped by their key.
  const queued = [];
  for (const { fire, reason, key } of decision.fires) {
    queued.push(await queueFire({
      fire,
      reason,
      ...(delivery ? { delivery } : {}),
      ...(event ? { github: event } : {}),
    }, delivery && dedupId(delivery, key), deps));
  }
  return { statusCode: 202, body: `queued ${queued.join(', ')}: ${decision.reason}` };
};

/**
 * Whose text the receiver lets reach a running session in a repo whose
 * hook-table item names `relay` (null where it cannot say): the authors
 * with a say, whatever the item names, and the item's list, or, where it
 * cannot say, the default and every bot ({@link ANY_BOT}), since it cannot
 * know which bots the file names. The receiver drops only an author outside
 * the three, whose refusal is silent; the task judges every fire again
 * from the file (dispatch/turn.mjs), so an item a file has since narrowed
 * past lets nothing through. It widens only whose comment is dropped: a
 * body names a session under the item's list alone ({@link judged}), or a
 * mention under a narrow list would message a session the file ignores in
 * place of summoning one.
 *
 * @param {readonly string[] | null | undefined} relay
 * @returns {readonly string[]}
 */
export const receiverRelay = (relay) => [...new Set([...SUMMONERS, ...(relay ?? [...RELAY, ANY_BOT])])];

/**
 * The repo a delivery's payload names, where it is a repo name and its
 * owner is on the owner list; undefined otherwise, which `routeEvent`
 * refuses with its reason.
 *
 * @param {any} payload
 * @param {readonly string[]} owners
 * @returns {string | undefined}
 */
const listedRepo = (payload, owners) => {
  const repo = payload?.repository?.full_name;
  if (typeof repo !== 'string' || !REPO_NAME.test(repo)) return undefined;
  return ownerListed(owners, repo.slice(0, repo.indexOf('/'))) ? repo : undefined;
};

/**
 * A delivery routed once under its repo's item in the hook table, less the
 * fires the item drops. For a listed repo (`repo`) the item is read once,
 * whether or not the delivery queues anything, and the delivery routed
 * under the item's `trust.relay` ({@link receiverRelay}), a body read under
 * that list alone (the default where it names none), its ticket fires
 * settled by the item's claim label ({@link settleClaims}), and each fire
 * the item's ready labels, review labels, measures or switches drop is
 * dropped ({@link switchedOn}). A delivery for no listed repo reads no
 * item, and `routeEvent` refuses it. A read that fails, or an item that is
 * malformed, is logged at error and routes under the defaults and drops
 * nothing by switch or label: the task still refuses a fire its repo's
 * file does not allow, and a 503 would lose the delivery, which GitHub
 * does not send again by itself.
 *
 * @param {(trust: { relay: readonly string[], bodies: readonly string[], claim: string | null }) => Decision} route
 * @param {string | undefined} repo
 * @param {string | undefined} delivery
 * @param {Deps} deps
 * @returns {Promise<Decision>}
 */
const judged = async (route, repo, delivery, deps) => {
  if (repo === undefined) return route({ relay: receiverRelay(null), bodies: RELAY, claim: null });
  /** @type {import('./hook-table.mjs').Known | null} */
  let item;
  try {
    item = await deps.repoItem(repo);
  } catch (error) {
    deps.log('webhook-switches-unread', { level: 'error', delivery: delivery ?? null, repo, error: String(/** @type {any} */ (error)?.message ?? error) });
    return route({ relay: receiverRelay(null), bodies: RELAY, claim: null });
  }
  return switchedOn(route({ relay: receiverRelay(item?.relay), bodies: item?.relay ?? RELAY, claim: item?.claim ?? null }), repo, item, delivery, deps);
};

/**
 * A delivery's fires less those the repo's item in the hook table drops: a
 * selection fire for a label the item's ready labels do not list, or for a
 * ticket whose labels hold none of them (`ready`, which names the first that
 * does as the fire's label), an issue review fire for a label change the
 * item's review labels do not list (`reviewLabel`), a `periodics` fire for
 * a measure the item's measures do not list, or, where a filter woke it,
 * one the item's filtered measures do not list under that filter, and each
 * fire whose switch the item says is off ({@link droppedBy}). No item, or
 * one that could not be read, drops nothing. A dropped fire's reason names
 * the label or the switch, so the App's Recent Deliveries says why it went
 * nowhere.
 *
 * @param {Decision} decision
 * @param {string} repo
 * @param {import('./hook-table.mjs').Known | null} item
 * @param {string | undefined} delivery
 * @param {Deps} deps
 * @returns {Decision}
 */
const switchedOn = (decision, repo, item, delivery, deps) => {
  if (item === null) return decision;
  /** @type {Queued[]} */
  const kept = [];
  /** @type {string[]} */
  const dropped = [];
  for (const listed of decision.fires) {
    const picked = pickedLabel(listed, item);
    if (picked === null) {
      dropped.push(`its ${listed.fire.kind} fire, as #${'issue' in listed.fire ? listed.fire.issue : '?'} carries none of ${repo}'s ready labels`);
      continue;
    }
    const queued = picked === undefined ? listed : { ...listed, fire: { ...listed.fire, label: picked } };
    const { fire } = queued;
    if (listed.reviewLabel !== undefined && !item.reviewLabels[listed.reviewLabel.change].includes(listed.reviewLabel.label.toLowerCase())) {
      const { label, change } = listed.reviewLabel;
      dropped.push(`its ${fire.kind} fire, as ${label} ${change === 'labeled' ? 'added' : 'removed'} starts no issue review in ${repo}`);
      continue;
    }
    const label = fire.kind === 'schedule' ? fire.label : undefined;
    if (label !== undefined && !carries(item.ready, label)) {
      dropped.push(`its ${fire.kind} fire, as ${label} is not one of ${repo}'s ready labels`);
      continue;
    }
    const off = droppedBy(fire, item.switches);
    if (off === null && fire.kind === 'periodics' && !item.measures.includes(fire.counted)) {
      dropped.push(`its ${fire.kind} fire, as no limit in ${repo}'s file counts ${fire.counted}`);
      continue;
    }
    const filtered = listed.filter === undefined ? undefined : item.filtered[listed.filter];
    if (off === null && fire.kind === 'periodics' && filtered !== undefined && !filtered.includes(fire.counted)) {
      dropped.push(`its ${fire.kind} fire, as no limit in ${repo}'s file counts ${fire.counted} by its ${listed.filter}`);
      continue;
    }
    if (off === null) {
      kept.push(queued);
      continue;
    }
    dropped.push(`its ${fire.kind} fire, as ${repo}'s file turns ${off.join(' and ')} off`);
    // A fire with a fallback, the closing check of a PR edit that also moved
    // its link, has that fire judged in its place.
    if (queued.fallback === undefined) continue;
    const instead = fire.repo === undefined ? queued.fallback : { ...queued.fallback, fire: { ...queued.fallback.fire, repo: fire.repo } };
    const blocked = droppedBy(instead.fire, item.switches);
    if (blocked === null) kept.push(instead);
    else dropped.push(`its ${instead.fire.kind} fire, as ${repo}'s file turns ${blocked.join(' and ')} off`);
  }
  if (dropped.length === 0) return { ...decision, fires: kept };
  const reason = `${decision.reason}; dropped ${dropped.join(', and ')}`;
  // A delivery with every fire dropped is logged once, as one that queued nothing.
  if (kept.length > 0) deps.log('webhook-dropped', { level: 'info', delivery: delivery ?? null, repo, reason });
  return { fires: kept, reason };
};

/**
 * The ready label a fire carrying its ticket's labels (`ready`) is to name:
 * the first the item lists, null where it lists none, and undefined where
 * the fire carries no labels, so the fire is queued as routed and the task
 * reads the ticket.
 *
 * @param {Queued} queued
 * @param {import('./hook-table.mjs').Known} item
 * @returns {string | null | undefined}
 */
const pickedLabel = (queued, item) => {
  if (queued.ready === undefined) return undefined;
  return queued.ready.find((label) => carries(item.ready, label)) ?? null;
};

/**
 * One hook request. 401 for one whose signature is missing, malformed, does
 * not match the key for its path's repo, hook and version, or whose time is
 * further ahead of the receiver's clock than {@link HOOK_CLOCK_AHEAD_MS} or
 * further behind it than {@link HOOK_CLOCK_BEHIND_MS}; 200 for one whose
 * owner is not on the list; 401 for a hook the hook table's item does not
 * list, or a key version older than the item's; 503 for an item that could
 * not be read; 400 for a body that holds no text; 413 for text too long;
 * 429 for a fire past the hook's hourly cap; 503 for a count that could not
 * be taken; 202 for one that queued its fire. A repo with no item yet is
 * queued, under the default cap, and the task decides. Nothing but a 202 queues anything, and no
 * line logs the signature or a key. The fire's deduplication id is the
 * signature, so a replay inside the queue's window is not a second fire.
 * The hour counts each signature once: a resent request takes no place and
 * is queued again, so a retry after a 502 still reaches the queue.
 *
 * @param {{ repo: string, hook: string }} target
 * @param {string | undefined} header The `Governor-Signature` header.
 * @param {Buffer} raw The raw body the caller signed.
 * @param {Deps} deps
 * @returns {Promise<{ statusCode: number, body: string }>}
 */
const handleHook = async ({ repo, hook }, header, raw, deps) => {
  const about = { repo, hook };
  const signature = readSignature(header);
  if (signature === null) {
    deps.log('hook-refused', { ...about, reason: 'no Governor-Signature header of the form v=<version>,t=<unix seconds>,sha256=<hex>' });
    return { statusCode: 401, body: 'Governor-Signature is missing or malformed' };
  }
  // Trimmed as scripts/hook-key.mjs trims it, so a secret stored with a
  // newline at its end gives the keys the key script minted from it. One
  // left empty is refused, as the key script refuses it: anyone could derive
  // every key from an empty secret.
  const hookSecret = (await deps.hookSecret()).trim();
  if (hookSecret === '') throw new Error('the hook secret is empty');
  if (!verifyHook(hookSecret, { repo, hook }, signature, raw)) {
    deps.log('hook-refused', { ...about, keyVersion: signature.version, reason: 'the signature does not match the key for this repo, hook and version' });
    return { statusCode: 401, body: 'signature does not match' };
  }
  const now = (deps.now ?? Date.now)();
  const ahead = signature.t * 1000 - now;
  if (ahead > HOOK_CLOCK_AHEAD_MS || -ahead > HOOK_CLOCK_BEHIND_MS) {
    deps.log('hook-refused', { ...about, keyVersion: signature.version, t: signature.t, reason: HOOK_CLOCK_REASON });
    return { statusCode: 401, body: HOOK_CLOCK_REASON };
  }
  const owner = repo.slice(0, repo.indexOf('/'));
  if (!ownerListed(deps.owners, owner)) {
    // Never an error: a stranger with a key of their own must not page anyone.
    deps.log('hook-ignored', { level: 'info', ...about, reason: `${repo}'s owner ${owner} is not on the owner list` });
    return { statusCode: 200, body: `${repo}'s owner is not on the owner list: nothing queued` };
  }
  /** @type {ReadonlyMap<string, import('./hook-table.mjs').Listed> | null} */
  let listed;
  try {
    listed = await deps.listedHooks(repo);
  } catch (error) {
    // Never taken for a missing item: that would queue a revoked key.
    deps.log('hook-table-unread', { level: 'error', ...about, error: String(/** @type {any} */ (error)?.message ?? error) });
    return { statusCode: 503, body: 'could not read the hook table: try again' };
  }
  const current = listed?.get(hook);
  if (listed !== null && current === undefined) {
    // A caller someone forgot: worth a look, not a page.
    deps.log('hook-refused', { level: 'warn', ...about, keyVersion: signature.version, reason: `${repo}'s config file, as governor last read it, lists no hook ${hook}` });
    return { statusCode: 401, body: `${repo} lists no hook ${hook}` };
  }
  if (current !== undefined && signature.version < current.keyVersion) {
    // Only a holder of a once-valid key can sign one: the key may have leaked.
    deps.log(HOOK_KEY_STALE, { level: 'error', ...about, keyVersion: signature.version, reason: `hook ${hook} in ${repo} was fired with key version ${signature.version}, and its file names version ${current.keyVersion}` });
    return { statusCode: 401, body: `key version ${signature.version} is revoked` };
  }
  // The caller signed it, so the operator may need to see why it went nowhere.
  const unread = (/** @type {number} */ statusCode, /** @type {string} */ body) => {
    deps.log('hook-refused', { ...about, keyVersion: signature.version, status: statusCode, reason: body });
    return { statusCode, body };
  };
  /** @type {any} */
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    return unread(400, 'body is not JSON');
  }
  const text = body !== null && typeof body === 'object' ? body.text : undefined;
  if (typeof text !== 'string' || text.trim() === '') return unread(400, 'body holds no text: send {"text": "..."}');
  if (Buffer.byteLength(text) > HOOK_TEXT_LIMIT) return unread(413, `text is over ${HOOK_TEXT_LIMIT} bytes`);
  const fire = { ...build.hook({ hook, keyVersion: signature.version, text, at: new Date(now).toISOString() }), repo };
  // A fire too heavy for the lane's message would fail at the queue, where
  // no caller hears.
  if (fireWeight(fire) > FIRE_BUDGET) return unread(413, 'text is too long for a lane message: send less');
  // Counted last, so only a fire that would otherwise queue takes a place.
  const cap = current?.perHour ?? HOOK_PER_HOUR;
  let counted;
  try {
    counted = await deps.countFire(repo, hook, now, cap, signature.hex);
  } catch (error) {
    deps.log('hook-table-uncounted', { level: 'error', ...about, error: String(/** @type {any} */ (error)?.message ?? error) });
    return { statusCode: 503, body: 'could not count the hook\'s fires: try again' };
  }
  if (counted === 'full') {
    // A flood from a valid key: worth a look, not a page.
    deps.log('hook-refused', { level: 'warn', ...about, keyVersion: signature.version, status: 429, reason: `hook ${hook} in ${repo} has had its ${cap} fires this hour` });
    return { statusCode: 429, body: `hook ${hook} takes at most ${cap} fires an hour: try again next hour` };
  }
  // A signature the hour counted already is queued again: if its first send
  // got through, the queue drops this one by its deduplication id.
  const messageId = await queueFire({ fire, reason: `hook ${hook} fired in ${repo}${counted === 'seen' ? ', sent again' : ''}` }, signature.hex, deps);
  return { statusCode: 202, body: `queued ${messageId}: hook ${hook} fired in ${repo}` };
};

/**
 * The schedule fire, invoked by the EventBridge rule with `{"kind":"schedule"}`,
 * or by the wake at the login's reset (dispatch/wake.mjs) with the same and
 * `wake`. Nothing signed it and nothing routes it: it is the fire, and it
 * waits its turn on the same lane a delivery's does. The wake's fire is the
 * same, under its own reason: the lane deduplicates on content for five
 * minutes, and a wake soon after the hourly fire would be dropped as its
 * copy.
 *
 * @param {Deps} deps
 * @param {{ wake?: boolean }} [from]
 * @returns {Promise<{ queued: boolean }>}
 */
export const handleSchedule = async (deps, { wake = false } = {}) => {
  await queueFire({ fire: build.schedule({}), reason: wake ? 'wake at the login\'s reset' : 'schedule fire' }, undefined, deps);
  return { queued: true };
};
