/**
 * The dispatcher's turn: starts Claude Code cloud sessions from a stored
 * claude.ai login, off any machine of ours.
 *
 * One fire is one turn (dispatch/cli.mjs is the entrypoint, and a task runs
 * one turn after another off the lane, dispatch/lane.mjs): restore the
 * login from Parameter Store into the CLI's credential file, read the fire
 * (dispatch/webhook/fire.mjs) and decide what to start
 * (scripts/lib/dispatch-router.mjs), run the launcher once per session
 * (dispatch/launch-session.py, the same pseudo-terminal launcher the
 * Mac runs), claiming each ticket before its launch, leave a marker
 * comment with the session URL on each ticket,
 * record each fire on the served repo's heartbeat issue (dispatch/heartbeat.mjs:
 * the bare fire's sweep and every periodic fire, held ones
 * included, and the sign-off sweep's marks), and put the login back in the secret
 * after each CLI child that refreshed it (dispatch/turn-login.mjs). A `message` turn restores the login the same way
 * and sends text into a cloud session that already exists (`claude -p
 * --cloud <session>`, the text on stdin), which needs no pseudo-terminal;
 * a session that refuses (the CLI answers it archived) gets
 * the message's fallback, if it carries one, started as a fresh session
 * through the launcher, and the PR body's session link is rewritten to it,
 * with no comment posted. The body is the address, and the one record of
 * the PR's session: the receiver messages the session it names. A rewrite
 * that fails fails the turn, and the next refusal on that PR takes it over
 * again. Whom a message reaches and what a
 * refusal does is dispatch/deliveries.mjs; each kind plans, then delivers
 * each note through it.
 * A `workflow` turn sends the same way: a red run on the default branch, told to the
 * session of each PR it is about, once for all its PRs (dispatch/workflow.mjs),
 * a red main with the fallback, a red deploy without; a red main with several
 * suspect PRs instead starts one fresh session that owns the fix. A `job`
 * turn, for a shipping job that succeeded on the default branch, first labels
 * the tickets it shipped with the label its name carries, then
 * tells their sessions. Both read one account of what the fire covers
 * (dispatch/coverage.mjs). A turn that planned its news moves its
 * label's cursor under its workflow in the state table after its sends;
 * a refused turn leaves it, so the next job covers the
 * refused one.
 * A `branch-run` turn sends a finished run dispatched on a branch to the
 * session that wrote the commit it ran on, or the newest live session holding
 * the branch, with no fallback (dispatch/branch-run.mjs).
 * A `conflicts` turn follows a merge into the default branch: it reads every open PR's
 * mergeable state and messages each conflicted one's owner session, with
 * the fallback, naming the merge and main's commit; a conditional record in
 * the state table tells each PR of a merge once (dispatch/conflicts.mjs).
 * A `schedule` turn naming a `freed` issue, one just closed, starts
 * nothing: it queues an `unblocked` fire for each open ticket the issue
 * blocked, in whichever served repo it is, and an `unblocked` turn acts on
 * that ticket under its own repo's config: a message, a comment, a pickup,
 * or a session to rewrite its spec (dispatch/unblocked.mjs).
 * A `review` turn runs the repo's checklist (its file's `review.checklist`)
 * over a PR into its default branch, or every open one, as the
 * system prompt of a `claude -p` run under the same login, posts its answer
 * as the `governor` check, and merges or comments as the repo's `review`
 * settings say (dispatch/review.mjs, the checklist in
 * dispatch/checklist.mjs); the comment is the record, and the receiver
 * turns each new one into a message fire for the session the PR names,
 * with the fallback only where the session can act on it. No run but the
 * CI workflow's at the PR's head holds a merge. Each run's
 * transcript goes to the drop box the stack names, if any.
 * Every fire but the bare schedule fire names its repo: the turn
 * mints its GitHub token for that repo, reads its config file
 * (dispatch/repo-config.mjs) and refuses a kind the file does not turn on.
 * The bare schedule fire lists the App's installations on the stack's
 * owners and serves each repo whose file reads valid (dispatch/repos.mjs):
 * one queue over every served repo's ready tickets, each claimed with its
 * repo's labels and launched in its repo's cloud environment.
 * Every turn but a probe ends with the sign-off sweep: it archives each
 * idle session in a served repo whose file turns `signOff` on (the fire's,
 * or every one for the bare schedule fire) whose last reply, read from its
 * own events, ends
 * `Signing off.`; a turn that messaged sessions first waits, on a quiet fire
 * lane, for their replies (scripts/lib/session-signoff.mjs).
 * A PR's owner is the live session its body links, else the most recently
 * updated live session, local or cloud, holding the PR's head branch
 * (dispatch/deliveries.mjs). A message fire on a PR whose body names no
 * session carries `byBranch`, and a workflow turn reaches it the same way;
 * a linked owner that answers archived hands the message to the branch's
 * session. The turn asks the sessions API, under the stored login, which
 * session holds the branch (scripts/lib/session-branch.mjs), and writes
 * the one it finds into the PR body; with none, nobody is told, or the
 * message's fallback starts.
 * A refresh rotates the refresh token, so two turns refreshing the same
 * login would leave one of them dead: the schedule's spacing keeps them
 * apart, and a by-hand run waits for a fire to finish (scripts/run-turn.mjs).
 *
 * `run` is the turn with every I/O injected; `realDeps` (dispatch/real-deps.mjs) binds the real ones.
 * The image (dispatch/Dockerfile) carries the scripts/ modules this turn
 * imports, unbundled: the selection, the prompts and the heartbeat's format
 * are the repo's modules, not copies.
 */

import { carries } from './webhook/label-names.mjs';
import { TokenExpired, turnLogin } from './turn-login.mjs';
import { deployNote, deployTargets } from './merge-notice.mjs';
import { LAUNCH_TIMEOUT_MS, OutOfTime, turnClock } from './clock.mjs';
import { ARCHIVE_TIMEOUT_MS, SIGNOFF_PAGES, accessToken, awaitReplies, heldMessage, sweepSignoffs } from '../scripts/lib/session-signoff.mjs';
import { branchFinder, sessionRecord, sessionRow, sessionRows } from '../scripts/lib/session-branch.mjs';
import { STOPPED_EVENT, releaseStopped, stoppedOf } from './stopped.mjs';
import { waitPrompt } from './waits.mjs';
import { tellerFor } from './told.mjs';
import { hookFor, planHook } from './hooks.mjs';
import { planDispatch } from './dispatch-fire.mjs';
import { planUnblocked } from './unblocked-fire.mjs';
import { planClosingPr, planTicket } from './ticket-fire.mjs';
import { offerAfterRefusal, planOffer } from './offer.mjs';
import { planPrEdit, takeAfterNotice } from './take.mjs';
import { planAuthor, relayedText, searchAuthor, tellAuthor, wroteIt } from './author.mjs';
import { editedText, searchCloser, searchEditor, tellEditor } from './editor.mjs';
import { planSweep } from './sweep.mjs';
import { planPeriodics } from './periodics-fire.mjs';
import { fireRepoOf, repoServed, servedRepos } from './repos.mjs';
import { filteredMeasures, limitedMeasures } from './periodics.mjs';
import { CONFIG_PATH, SWITCHES, runOf, switchOf, switchesOf, turnsOn } from './repo-config.mjs';
import { planWorkflow, withTickets } from './workflow.mjs';
import { coverageOf } from './coverage.mjs';
import { planBranchRun } from './branch-run.mjs';
import { checkConflicts } from './conflicts.mjs';
import { closingFires } from './unblocked.mjs';
import { cliJudge } from './checklist.mjs';
import { ownerMessageId, reviewPull } from './review.mjs';
import { reviewIssue, reviewLabelsOf } from './issue-review.mjs';
import { sessionId } from './webhook/subscribe.mjs';
import { rolesOf } from './roles.mjs';
import { DELIVER_LAUNCHES, GITHUB_SOURCE, countAgainst, deliveries as turnDeliveries, fromDispatcher, readSend, refusedAsArchived } from './deliveries.mjs';
import { HOOK_PER_HOUR, deployedTarget, ownerListed, parseFire, SIGN_POSTS } from './webhook/fire.mjs';
import { SESSION_RULES, blockIn, rulesFile } from './session-rules.mjs';
import { deployedComment } from './webhook/deployed-comment.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';
import { HEARTBEAT_MARKER, readHeartbeat, stampHeartbeat, writeHeartbeatIssue } from './heartbeat.mjs';
import { launcher, routineLaunch } from './launcher.mjs';
import { RELAY, autoOf, relayOf, reviewOf } from './trust.mjs';
import { launchPlan } from './launch-plan.mjs';

export { CLAIM_STRANDED, CONNECTOR_MISSING, REPO_SKIPPED, ROUTINE_REFUSED, ticketOf } from './launch-plan.mjs';

/**
 * @typedef {import('./deliveries.mjs').OpenRow} OpenRow
 * @typedef {import('./launcher.mjs').Launch} Launch
 * @typedef {import('./launcher.mjs').LaunchResult} LaunchResult
 * @typedef {import('./launcher.mjs').PendingRecord} PendingRecord
 * @typedef {import('./state-table.mjs').DispatchState} DispatchState
 * @typedef {import('./state-table.mjs').Delivered} Delivered
 * @typedef {import('../scripts/lib/dispatch-router.mjs').Reader & import('./workflow.mjs').WorkflowReader & import('./merge-notice.mjs').WorkflowReader & {
 *   comment: (n: number, body: string) => Promise<void>,
 *   blocking: (n: number) => Promise<Array<import('../scripts/lib/github-app.mjs').BlockerRow & { repo: string }>>,
 *   closure: (n: number) => Promise<{ title: string, reason: string | null, pr: import('./webhook/fire.mjs').ClosingPull | null, closedAt?: string }>,
 *   ticket: (n: number) => Promise<import('../scripts/lib/github-app.mjs').TicketRow>,
 *   pull: (n: number) => Promise<{ number: number, body: string, head: string, defaultBranch: string, open: boolean } & import('./webhook/fire.mjs').Author>,
 *   updatePull: (n: number, change: { body: string }) => Promise<void>,
 *   issue: (n: number) => Promise<{ number: number, body: string, pull: boolean }>,
 *   updateIssue: (n: number, change: { body: string }) => Promise<void>,
 *   openPulls: () => Promise<import('../scripts/lib/github-app.mjs').OpenPullRow[]>,
 *   branchHead: (branch: string) => Promise<string>,
 *   openNaming: (session: string, relay: readonly string[], options?: { claim?: string, holding?: readonly string[] }) => Promise<OpenRow[]>,
 *   openClosing: (n: number) => Promise<Array<{ number: number, title: string, html_url: string }>>,
 *   openClaimed: (claim: string) => Promise<Array<{ number: number, title: string, labels: string[] }>>,
 *   commit: (sha: string) => Promise<{ sha: string, message: string, parents?: string[] }>,
 *   addLabels: (n: number, labels: string[]) => Promise<void>,
 *   removeLabel: (n: number, label: string) => Promise<void>,
 *   labelRemovals: (n: number) => Promise<Array<{ label: string, at: string, ours: boolean }>>,
 *   labelAdds: (n: number) => Promise<Array<{ label: string, at: string, actor: string }>>,
 *   repoOwnerType: () => Promise<string>,
 *   outsideCollaborators: () => Promise<string[]>,
 *   ensureLabel: (name: string, description?: string) => Promise<void>,
 *   defaultBranch: () => Promise<string>,
 *   mergedSince: (base: string, since: string) => Promise<import('./periodics.mjs').Counted[]>,
 *   issuesOpenedSince: (since: string, by?: readonly string[]) => Promise<import('./periodics.mjs').Counted[]>,
 *   issuesClosedSince: (since: string, by?: readonly string[]) => Promise<import('./periodics.mjs').Counted[]>,
 * } & import('./review.mjs').ReviewReader & Pick<import('./issue-review.mjs').IssueReader, 'parentIssue' | 'openIssues'>} Reader
 *
 */

/**
 * @typedef {{
 *   token: () => Promise<string>,
 *   reader: () => Promise<Reader>,
 *   configFile: (path?: string) => Promise<string | null>,
 * }} RepoGithub
 *   One repo's GitHub: its installation token, its reader under that token,
 *   and its config file text on its default branch, or a prompt file's at
 *   `path` beside it, null when it has none; any other failure throws.
 *
 * @typedef {{
 *   owners: readonly string[],
 *   installations: () => Promise<Array<{ account: string, repos: string[] }>>,
 *   repo: (repo: string) => RepoGithub,
 *   fileReads?: (() => { notModified: number, read: number }) | undefined,
 * }} GithubDeps
 *   `owners`: the stack's owner list. The stack names no repo: every fire
 *   but the bare schedule fire names its own, and the bare one
 *   sweeps the served repos. `installations`: the App's installations and
 *   their repos. `repo`: one repo's GitHub, which the turn asks for once a
 *   repo ({@link githubFor}). `fileReads`: how many of the turn's config and
 *   prompt file reads GitHub answered 304, from what the task holds, and
 *   how many 200.
 *
 * @typedef {{
 *   sessions: { list: (token: string, after?: string) => Promise<unknown>, get: (id: string, token: string) => Promise<unknown>, events: import('../scripts/lib/session-signoff.mjs').Events },
 *   archive: import('../scripts/lib/session-signoff.mjs').Archive,
 *   routines: (token: string, organization: string | null) => import('./routines.mjs').RoutinesApi,
 *   environments: (token: string, organization: string | null) => Promise<unknown>,
 *   uuid: () => string,
 * }} AnthropicDeps
 *   The login's APIs, each under its access token. `sessions`: the sessions
 *   API the CLI lists and teleports with, each answer parsed; a session it
 *   does not have is null, any other refusal throws. `events` is a page of
 *   one session's events; any refusal throws. `routines`: the routines API
 *   and the account's connector list under the token and organization
 *   (dispatch/routines.mjs). `environments`: the login's cloud environment
 *   list, parsed; any refusal throws. `uuid`: a fresh v4 UUID, for a
 *   routine's prompt event.
 *
 * @typedef {{
 *   workspace: {
 *     prepare: (repo?: string) => void,
 *     writeLogin: (text: string) => void,
 *     readLogin: () => string | null,
 *     useAccount: (account: import('../scripts/lib/claude-login.mjs').LoginAccount | null) => void,
 *   },
 *   secret: { get: () => Promise<string>, put: (text: string) => Promise<void> },
 *   launch: (launch: Launch) => Promise<LaunchResult>,
 *   message: (message: { session: string, text: string }, limits?: SendLimits) => Promise<LaunchResult>,
 *   review: (run: { system: string, prompt: string, schema: object, model?: string, effort?: string }) => Promise<LaunchResult>,
 *   refreshLogin: () => Promise<LaunchResult>,
 *   probe: () => Promise<{ ok: boolean, detail: string }>,
 *   transcript: (run: { sessionId: string } & ({ pr: number } | { key: string })) => Promise<{ key: string } | { skipped: string }>,
 * }} CliDeps
 *   The CLI and the login it runs under. `workspace.prepare`: the turn's own
 *   working directory, a checkout-less copy of the fire's repo, or of none
 *   for the bare schedule fire. `secret`: where the login is stored.
 *   `refreshLogin`: one minimal CLI call under the restored login, which
 *   refreshes it when its access token has expired. `transcript`: a model
 *   run's transcript, to the drop box.
 *
 * @typedef {{
 *   table: DispatchState,
 *   hooks: Pick<import('./webhook/hook-table.mjs').HookTable, 'publish'>,
 * }} StateDeps
 *   `table`: the dispatcher's state table (dispatch/state-table.mjs).
 *   `hooks`: the receiver's hook table (webhook/hook-table.mjs), where
 *   each served repo's hooks and switches are written as its file was read.
 *
 * @typedef {{
 *   fires?: import('../scripts/lib/session-signoff.mjs').Fires | undefined,
 *   enqueue?: ((message: import('./webhook/fire.mjs').FireMessage, dedupId: string) => Promise<string>) | undefined,
 * }} LaneDeps
 *   `fires`: the fire lane (`sqsFires`, dispatch/real-deps.mjs); without
 *   it, a turn never waits for replies. `enqueue`: a fire onto that lane,
 *   deduplicated by the id given (`sqsEnqueue`): a close's `unblocked`
 *   fires. Without it, a close that blocked an open ticket fails.
 *
 * @typedef {{
 *   claims?: Set<string> | undefined,
 *   unrecorded?: Set<PendingRecord> | undefined,
 *   threw?: ((error: unknown) => void) | undefined,
 * }} TaskDeps
 *   What the task's runner (dispatch/cli.mjs) shares with the turn, whose
 *   deadline unwinds nothing and logs what is left. `claims`: the tickets
 *   the turn claimed that no marker naming a session covers yet, each
 *   `owner/name#number`. `unrecorded`: the session records the turn is
 *   still writing, each left logged as unrecorded when the deadline ends
 *   the turn or the turn throws, since a write cut off never lands.
 *   `threw`: told the error a turn threw before the turn waits for its
 *   records, logged by the deadline when a record write that hangs holds
 *   the rejection past it.
 *
 * @typedef {{
 *   now: () => number,
 *   sleep: (ms: number) => Promise<void>,
 *   launchTimeoutMs: number,
 *   messageTimeoutMs: number,
 * }} TimeDeps
 *   `launchTimeoutMs`: one launch's budget, which a PR review's model run
 *   and the login refresh share. `messageTimeoutMs`: one message send's.
 *   The turn's clock counts from `now` (dispatch/clock.mjs).
 *
 * @typedef {{
 *   github: GithubDeps,
 *   anthropic: AnthropicDeps,
 *   cli: CliDeps,
 *   state: StateDeps,
 *   lane: LaneDeps,
 *   task: TaskDeps,
 *   time: TimeDeps,
 *   limits: { cap: number, messageCeiling: number },
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} Deps
 *   `limits`: how many issues one schedule fire may dispatch
 *   ({@link dispatchCap}), and how many messages one session may be sent
 *   about one subject in an hour ({@link messageCeiling}).
 *
 * @typedef {Deps & { clock: import('./clock.mjs').Clock }} TurnDeps
 *   The deps with the turn's clock, which {@link run} starts.
 */

/**
 * @typedef {{ repo: string, issue: number | null, outcome: 'dispatched' | 'unconfirmed' | 'failed', sessionUrl: string | null }} Dispatched
 *   `issue`: null for a launch with no ticket, a periodic's among them.
 */

/**
 * How many issues one schedule fire may dispatch: the stack's DispatchCap,
 * two when unset. `0` is a count (a fire that reads the backlog, writes the
 * heartbeat and starts nothing), and anything that is not a count is a
 * misconfiguration, said so rather than read as the default. Above two,
 * the turn's clock may stop a slow fire short of the cap.
 *
 * @param {string | undefined} raw
 * @returns {number}
 */
export const dispatchCap = (raw) => {
  if (raw === undefined || raw === '') return 2;
  const cap = Number(raw);
  if (!Number.isInteger(cap) || cap < 0) throw new Error(`DISPATCH_CAP needs a non-negative integer, got: ${raw}`);
  return cap;
};

/** The stack's MessageCeiling when unset: messages one session hears about one subject in a clock hour. */
export const MESSAGE_CEILING = 20;

/**
 * How many messages governor sends one session about one issue or PR in a
 * clock hour: the stack's MessageCeiling, {@link MESSAGE_CEILING} when
 * unset. It is a safety limit against a loop, so it is at least one, and
 * anything else is a misconfiguration, said so rather than read as the
 * default.
 *
 * @param {string | undefined} raw
 * @returns {number}
 */
export const messageCeiling = (raw) => {
  if (raw === undefined || raw === '') return MESSAGE_CEILING;
  const ceiling = Number(raw);
  if (!Number.isInteger(ceiling) || ceiling < 1) throw new Error(`MESSAGE_CEILING needs a positive integer, got: ${raw}`);
  return ceiling;
};

/**
 * The turn's clock, which {@link run} sets before anything else.
 *
 * @param {Pick<TurnDeps, 'clock'>} deps
 */
const clockOf = (deps) => deps.clock;

/**
 * Each repo's GitHub, asked of `github` once a turn, its token and its
 * reader each made once: every read and write the turn makes in a repo
 * goes through the one reader.
 *
 * @param {GithubDeps} github
 * @returns {(repo: string) => RepoGithub}
 */
export const githubFor = (github) => {
  /** @type {Map<string, RepoGithub>} */
  const repos = new Map();
  return (repo) => {
    let held = repos.get(repo);
    if (held === undefined) {
      const own = github.repo(repo);
      /** @type {Promise<string> | null} */
      let token = null;
      /** @type {Promise<Reader> | null} */
      let reader = null;
      repos.set(repo, held = { token: () => (token ??= own.token()), reader: () => (reader ??= own.reader()), configFile: own.configFile });
    }
    return held;
  };
};

/**
 * What a message send is held to. `signal`: aborts when the send runs out
 * of time, and the CLI's child is stopped with it. `until`: when the
 * delivery the send belongs to runs out of budget.
 *
 * @typedef {{ signal?: AbortSignal, until?: number }} SendLimits
 * @typedef {(message: { session: string, text: string }, until?: number) => Promise<LaunchResult>} SendLimited
 */

/**
 * The turn's calls under its clock (dispatch/clock.mjs). `budgeted`: a
 * launch, the PR review's model run or the login refresh, each held to the
 * launch budget, what is left before `until`, and the turn's time. A launch
 * that outlives it is a thrown turn: the task's deadline (dispatch/cli.mjs)
 * exits the process from a timer, which unwinds nothing, so a login the CLI
 * refreshed before the launcher hung would never reach the secret, and a
 * throw runs the store-back first. `send`: a message send, held as well to
 * its own limit (`messageTimeoutMs`). A send that runs out is aborted,
 * which stops its CLI, and answers as a send the CLI printed no answer for:
 * logged at error, and the caller goes on to its next message, as it does
 * after a refusal. With no time left a send does not start at all, so a
 * turn whose sends all hang still stores the refreshed login before the
 * deadline.
 *
 * @param {{ message: CliDeps['message'], time: Pick<TimeDeps, 'launchTimeoutMs' | 'messageTimeoutMs'>, log: Deps['log'] }} deps
 * @param {import('./clock.mjs').Clock} clock
 * @returns {{ budgeted: import('./launcher.mjs').Budgeted, send: SendLimited }}
 */
const clocked = (deps, clock) => ({
  budgeted: (begin, name, until, onOver) => clock.within(begin, name, { maxMs: deps.time.launchTimeoutMs, until, onOver }),
  send: async (message, until) => {
    try {
      return await clock.within((signal) => deps.message(message, { signal }), message.session, { maxMs: Math.min(deps.time.messageTimeoutMs, deps.time.launchTimeoutMs), until });
    } catch (error) {
      if (!(error instanceof OutOfTime)) throw error;
      const reason = error.started ? `it ran past ${error.limitMs} ms` : 'no time left in the turn for the send, so the login is stored before the deadline';
      deps.log('dispatch-message-timeout', { level: 'error', session: message.session, reason });
      return { status: null, output: `governor stopped the send: ${reason}`, stopped: /** @type {const} */ (true) };
    }
  },
});

/**
 * The labels by which an issue a session owns holds its sign-off ask, for a
 * repo's deliveries: its ready labels and its claim label, where its file
 * turns `sessionRules` on. Ownership of an issue lapses at sign-off, so an
 * issue filed in passing, with none of them, does not hold it
 * (docs/constraints/session-signoff.md). With the switch off, nothing: every
 * open row holds the ask, as before.
 *
 * @param {import('./repo-config.mjs').RepoConfig} config
 * @returns {{ holding?: string[] }}
 */
const holdingOf = (config) => (turnsOn(config, 'sessionRules')
  ? { holding: [...config.labels.ready, config.labels.claim].filter((label) => label !== '') }
  : {});

/**
 * One turn, then the sign-off sweep (scripts/lib/session-signoff.mjs): every
 * turn but a probe archives the sessions whose last turn signed off, in the
 * repos it serves whose file turns `signOff` on, with the login as the turn
 * leaves it. A fire naming a
 * repo that is not served does nothing, archiving included; one whose kind
 * the repo's file does not turn on restores the login and only sweeps. A turn that messaged sessions, in a repo
 * that turns `signOff` on, first waits
 * for their replies while no fire is queued (`awaitReplies`), so a sign-off
 * in reply to it is archived by it.
 *
 * Each launch's session record is written in the background, and the turn
 * waits for every one through its launcher's `settle` before it ends,
 * whether it returns or throws:
 * dispatch/cli.mjs takes a throw as the turn's end, and the task may exit
 * straight after (a by-hand turn's at once, the lane's once the lane stays
 * empty), which would cut off a record still being written, and one cut off
 * never lands. A launcher its budget refused may print its session while the
 * turn waits, so the turn waits for that record too, and is marked ended
 * only once no record is left.
 *
 * @param {unknown} event The raw event: EventBridge's, or the by-hand script's.
 * @param {Deps} deps
 */
export const run = async (event, deps) => {
  for (const budget of /** @type {const} */ (['launchTimeoutMs', 'messageTimeoutMs'])) {
    const ms = deps.time[budget];
    if (!(typeof ms === 'number' && ms > 0)) throw new Error(`the turn has no ${budget}: every turn runs under its time budgets`);
  }
  /** The turn's launcher and login, once {@link turnOf} builds them: a probe builds neither. @type {Built} */
  const built = { launcher: null, login: null };
  // Counted from here, as the task's deadline is (dispatch/cli.mjs).
  const timed = { ...deps, github: { ...deps.github, repo: githubFor(deps.github) }, clock: turnClock(deps.time.now) };
  let result;
  try {
    result = await turnOf(event, timed, built);
  } catch (error) {
    // Handed over before the wait below: a record write that hangs holds
    // the rejection until the deadline, which then names the error.
    deps.task.threw?.(error);
    const unstored = await turnEnd(built);
    if (unstored !== null) deps.log('dispatch-login-unstored', { level: 'error', error: messageOf(unstored.error), reason: 'the turn threw first; the next turn restores the login the secret still holds' });
    throw error;
  }
  const unstored = await turnEnd(built);
  if (unstored !== null) throw unstored.error;
  return result;
};

/**
 * The end of every turn but a probe, whether it returned or threw. Each CLI
 * child stored its refresh as it exited; this store catches one whose
 * store-back failed. A child still running past its budget is not waited
 * for, and stores only as it exits (dispatch/turn-login.mjs): the rotation has
 * already happened server-side, and a turn that left the copy from before
 * it would leave a dead refresh token. Then the launcher's records are
 * waited for. A store that failed is handed back.
 *
 * @param {Built} built
 * @returns {Promise<{ error: unknown } | null>}
 */
const turnEnd = async (built) => {
  /** @type {{ error: unknown } | null} */
  let unstored = null;
  try {
    await built.login?.store();
  } catch (error) {
    unstored = { error };
  }
  await built.launcher?.settle();
  return unstored;
};

/**
 * @typedef {{ launcher: import('./launcher.mjs').Launcher | null, login: import('./turn-login.mjs').TurnLogin | null }} Built
 */

/**
 * A served repo's config, its name matched in any case, or undefined for a
 * repo the turn does not serve.
 *
 * @param {import('./repos.mjs').Served[]} served
 * @param {string} repo
 */
const configIn = (served, repo) => served.find((s) => s.repo.toLowerCase() === repo.toLowerCase())?.config;

/**
 * A served repo's config, as {@link configIn} finds it, for a repo the turn
 * must serve: one it does not is a throw.
 *
 * @param {import('./repos.mjs').Served[]} served
 * @param {string} repo
 */
const servedConfig = (served, repo) => {
  const found = configIn(served, repo);
  if (found === undefined) throw new Error(`${repo} is not a repo this turn serves`);
  return found;
};

/**
 * {@link run}'s turn, which hands {@link run} the launcher it builds, so
 * the turn's end waits for its records.
 *
 * @param {unknown} event
 * @param {TurnDeps} deps
 * @param {Built} built
 */
const turnOf = async (event, deps, built) => {
  const invocation = parseFire(event);
  if (invocation.kind === 'probe') return { kind: 'probe', ...(await deps.cli.probe()) };
  // A receiver from before the periodics fire marked a count on the fire
  // its event queued. The fire's own work runs; the count is the next event's
  // or the sweep's, which read it afresh.
  const stale = /** @type {{ counted?: unknown } | null} */ (event)?.counted;
  if (invocation.kind !== 'periodics' && stale !== undefined) {
    deps.log('dispatch-periodic', { level: 'info', repo: invocation.repo ?? null, kind: invocation.kind, counted: stale, outcome: 'mark ignored', reason: 'a fire queued before periodics had a fire of their own: its own work runs, and the next event or sweep counts what it carried' });
  }
  /** @param {string} repo */
  const tokenFor = (repo) => deps.github.repo(repo).token();
  /** The stored login's text, read once a turn and kept as the turn puts it back: a read straight after a write need not see it. @type {Promise<string> | null} */
  let secretText = null;
  /** @type {CliDeps['secret']} */
  const secret = {
    get: () => (secretText ??= deps.cli.secret.get()),
    put: async (text) => {
      await deps.cli.secret.put(text);
      secretText = Promise.resolve(text);
    },
  };
  /** The turn's one login (dispatch/turn-login.mjs): it alone restores, refreshes and stores it, its refresh held to the launch budget and the turn's clock. */
  const login = turnLogin({ secret, workspace: deps.cli.workspace, refreshLogin: () => clockOf(deps).within(() => deps.cli.refreshLogin(), 'the login refresh', { maxMs: deps.time.launchTimeoutMs }), now: deps.time.now, log: deps.log });
  built.login = login;
  /** The CLI children the turn runs past the launcher, each with the login it may refresh stored as it exits. The launcher's own is wrapped in its `cli` option. */
  const children = { message: login.after(deps.cli.message), review: login.after(deps.cli.review) };
  /** The login's environment list, read at most once a turn, and only for a file naming its environment. @type {Promise<unknown> | null} */
  let listed = null;
  /**
   * The refresh's store-back or restore that failed. The refresh
   * rotated the login the secret holds out, so the turn ends here rather
   * than go on under it: a repo's unread list would not.
   * @type {unknown}
   */
  let refreshFailed = null;
  // Under the login's token, refreshed where it has expired: a turn for
  // such a repo alone may run no CLI before the list is needed.
  const environments = () => (listed ??= (async () => {
    deps.cli.workspace.prepare();
    let token;
    try {
      token = await login.token('list the login\'s cloud environments');
    } catch (error) {
      if (!(error instanceof TokenExpired)) refreshFailed = error;
      throw error;
    }
    return deps.anthropic.environments(token, await login.organization());
  })());
  const reads = { owners: deps.github.owners, token: tokenFor, config: (/** @type {string} */ repo, /** @type {string} */ _token, /** @type {string | undefined} */ path) => deps.github.repo(repo).configFile(path), environments, log: deps.log };
  const readAt = new Date(deps.time.now()).toISOString();
  /**
   * Each served repo's hooks, key versions and hourly caps, each of its
   * switches as {@link turnsOn} reads it, its ready labels, and the labels
   * whose change can start an issue review ({@link reviewLabelsOf}), and the
   * measures its periodics' limits name ({@link limitedMeasures}) and, for
   * each filter that wakes its measure, those a limit with it names
   * ({@link filteredMeasures}), as its
   * file reads now, to the receiver's hook table, in one write, so the
   * receiver refuses a revoked key, a removed hook or a fire past the cap
   * before the queue, drops a delivery's fire whose switch is off
   * (dispatch/webhook/switches.mjs), and queues a selection fire only for a
   * ready label, an issue review fire only for a label a review names, and
   * a periodics fire only for a measure a limit names, or, for one a
   * filter woke, such as a label change, a measure a limit with that filter
   * names (dispatch/webhook/route.mjs). It
   * is written before the turn refuses its fire, so a turn whose own switch
   * is off still brings the item up to the file. A write that
   * fails is logged at error and counts the repo unread, and the turn goes
   * on: the receiver queues on the last list meanwhile, and this turn's own
   * checks still refuse a stale key (dispatch/hooks.mjs).
   *
   * @param {import('./repos.mjs').Served[]} list
   * @returns {Promise<Array<{ repo: string, error: string }>>} The repos whose list was not written.
   */
  const publishHooks = async (list) => {
    // One item per repo, so the writes are independent: each goes at once.
    const written = await Promise.all(list.map(async ({ repo: served, config }) => {
      const hooks = turnsOn(config, 'hooks') ? config.hooks.map(({ name, keyVersion, perHour }) => ({ name, keyVersion, perHour: perHour ?? HOOK_PER_HOUR })) : [];
      const switches = Object.fromEntries(SWITCHES.map((name) => [name, turnsOn(config, name)]));
      try {
        await deps.state.hooks.publish(served, { hooks, switches, ready: config.labels.ready, reviewLabels: reviewLabelsOf(config), trust: { relay: relayOf(config) }, claim: config.labels.claim, measures: limitedMeasures(config), filtered: filteredMeasures(config) }, readAt);
        return null;
      } catch (error) {
        deps.log('hook-table-unwritten', { level: 'error', repo: served, error: messageOf(error) });
        return { repo: served, error: `hook table: ${messageOf(error)}` };
      }
    }));
    return written.filter((w) => w !== null);
  };
  // The bare schedule fire names no repo: it serves every repo it finds.
  // Any other fire names its repo, or parseFire refused it.
  const bare = invocation.kind === 'schedule' && invocation.repo === undefined;
  /** The closing check a `prEdit` fire runs as its `closingPr` fire, where its own switches are off. @type {import('./webhook/fire.mjs').ClosingPrFire & { repo: string } | null} */
  let closingInstead = null;
  const repo = invocation.repo;
  /** @type {import('./repos.mjs').Served[]} */
  let served;
  /** @type {Array<{ repo: string, error: string }>} */
  let unread = [];
  /** @type {string | null} */
  let refusal = null;
  if (bare) {
    ({ served, unread } = await servedRepos({ ...reads, installations: deps.github.installations }));
    if (refreshFailed !== null) throw refreshFailed;
    unread.push(...await publishHooks(served));
  } else {
    if (repo === undefined) throw new Error(`a ${invocation.kind} fire names no repo`);
    const one = await repoServed({ ...reads, repo });
    if (refreshFailed !== null) throw refreshFailed;
    if (one === null) return { kind: invocation.kind, refusal: `${repo} is not served`, signoffs: null };
    unread.push(...await publishHooks([one]));
    // A label the receiver could not judge: not one of the repo's
    // ready labels, the fire ends here, before the login and the sweep.
    if (invocation.kind === 'schedule' && invocation.label !== undefined && !carries(one.config.labels.ready, invocation.label)) {
      const reason = `${invocation.label} is not one of ${repo}'s ready labels (${one.config.labels.ready.join(', ')})`;
      deps.log('dispatch-refused', { level: 'info', repo, kind: invocation.kind, issue: invocation.issue, reason });
      return { kind: invocation.kind, refusal: reason, signoffs: null, ...(unread.length === 0 ? {} : { unread }) };
    }
    served = [one];
    // A `prEdit` fire marked `closing` carries the edit's closing check in
    // place of its own `closingPr` fire: where the file turns a switch the
    // `prEdit` fire needs off, that check runs as the `closingPr` fire would
    // have, under its own switch.
    // The first switch a fire needs that the file does not turn on: a
    // `prEdit` fire needs two (switchesOf).
    const offFor = (/** @type {import('./webhook/fire.mjs').Fire} */ fire) => switchesOf(fire, one.config.workflows).find((needed) => !turnsOn(one.config, needed)) ?? null;
    if (invocation.kind === 'prEdit' && invocation.closing === true && offFor(invocation) !== null) {
      closingInstead = { kind: 'closingPr', pr: invocation.pr, repo };
    }
    const name = offFor(closingInstead ?? invocation);
    const relayed = closingInstead === null && (invocation.kind === 'message' || invocation.kind === 'ticket' || invocation.kind === 'offer' || invocation.kind === 'prEdit' || invocation.kind === 'author');
    const unheard = relayed ? unrelayed(invocation, relayOf(one.config)) : null;
    // An unblocked fire's switch is its ticket's state's (dispatch/unblocked.mjs):
    // with both off, no row acts, and its turn refuses (dispatch/unblocked-fire.mjs).
    if (name !== null) {
      refusal = `${repo}'s ${CONFIG_PATH} does not turn ${name} on`;
      // A hook fired into a repo that turned hooks off is a caller someone
      // forgot: worth a look, not a page.
      deps.log('dispatch-refused', { level: invocation.kind === 'hook' ? 'warn' : 'info', repo, kind: invocation.kind, reason: refusal });
    } else if (relayed && unheard !== null) {
      // The receiver judged the fire by the repo's hook-table item, which
      // may lag the file, and dropped only an author outside the three. A
      // refusal here is as silent: no comment, no page.
      refusal = unheard;
      deps.log('dispatch-refused', { level: 'info', repo, kind: invocation.kind, session: 'session' in invocation ? invocation.session : null, on: invocation.kind === 'message' ? invocation.on ?? null : invocation.kind === 'prEdit' ? invocation.pr : invocation.kind === 'author' ? invocation.on : invocation.issue, reason: refusal });
    } else if (invocation.kind === 'hook') {
      // The receiver read no file: a hook it lists no more, or a key version
      // it has moved past, is refused here (dispatch/hooks.mjs).
      const found = hookFor(one.config, invocation);
      if ('refusal' in found) {
        refusal = found.refusal;
        deps.log(found.event, { level: found.level, repo, kind: invocation.kind, hook: invocation.hook, keyVersion: invocation.keyVersion, reason: refusal });
      }
    }
  }
  /** The sessions this turn messaged, and when: a result from before is not the reply. @type {Map<string, number>} */
  const woken = new Map();
  /** One read of the sessions list a turn, per token. @type {Map<string, import('../scripts/lib/session-branch.mjs').FindOnBranch>} */
  const finders = new Map();
  /** @type {(token: string) => import('../scripts/lib/session-branch.mjs').FindOnBranch} */
  const finder = (token) => {
    let find = finders.get(token);
    // Only a fire naming its repo looks a session up by its branch.
    if (repo === undefined) throw new Error('the bare schedule fire names no repo to find a session in');
    if (find === undefined) finders.set(token, find = branchFinder({ list: (after) => deps.anthropic.sessions.list(token, after), get: async (id) => sessionRecord(await deps.anthropic.sessions.get(id, token)) }, repo, { log: deps.log }));
    return find;
  };
  /** The turn's one launch budget, and every message send the turn makes, each under its limit and the turn's clock. */
  const { budgeted, send: sendLimited } = clocked({ message: children.message, time: deps.time, log: deps.log }, clockOf(deps));
  /** The turn's one launcher (dispatch/launcher.mjs). */
  const launches = launcher({
    cli: login.after(deps.cli.launch),
    routine: routineLaunch({ secret, token: () => login.token('start a periodic as a routine run'), routines: deps.anthropic.routines, log: deps.log, sleep: deps.time.sleep, uuid: deps.anthropic.uuid }),
    recordSession: (sessionUrl) => deps.state.table.recordSession(sessionUrl),
    suffix: (launchRepo) => {
      const own = configIn(served, launchRepo);
      if (own === undefined) return SIGN_POSTS;
      // Rule 1 is the signing rule, so the rules take SIGN_POSTS's place.
      const signing = turnsOn(own, 'sessionRules') ? SESSION_RULES : SIGN_POSTS;
      return turnsOn(own, 'waits') ? `${signing}\n\n${waitPrompt(own.waits?.label)}` : signing;
    },
    budgeted,
    fireRepo: repo,
    environment: (launchRepo) => servedConfig(served, launchRepo).environment,
    pending: deps.task.unrecorded,
    log: deps.log,
  });
  built.launcher = launches;
  /** What the turn changes in each repo's governor heartbeat block, written below. @type {RepoBeat[]} */
  const turnBeats = [];
  // The bare fire checks each served repo's session rules block beside the
  // turn's own work, so a slow read holds neither a launch nor the sweep.
  // It catches its own failures, so it never rejects.
  const rulesChecked = bare ? checkRules(deps, served) : Promise.resolve([]);
  /** What the turn hands back for the work after it: the spec owner's teller, where the turn got that far. @type {Reach} */
  const reach = { teller: null };
  /** @type {Awaited<ReturnType<typeof turnFor>>} */
  let turned;
  try {
    turned = await turnFor(closingInstead ?? invocation, {
      ...deps,
      cli: {
        ...deps.cli,
        secret,
        review: children.review,
        // The launcher in place of the CLI, so nothing below starts a session past it.
        launch: launches.start,
        message: async (message, limits) => {
          const session = sessionId(message.session);
          if (!woken.has(session)) woken.set(session, deps.time.now());
          const sent = await sendLimited(message, limits?.until);
          // An archived session cannot reply: neither wait for it nor defer it.
          // A resend counts too: the first send may have blipped.
          if (refusedAsArchived(sent)) woken.delete(session);
          return sent;
        },
      },
    }, finder, { served, bare, refusal, repo, beats: turnBeats, start: launches.start, budgeted, reach, login });
  } catch (error) {
    // A periodic that launched has moved its record, so no later fire
    // writes its line: it goes before the turn fails.
    await writeBeats(deps, served, turnBeats);
    throw error;
  }
  const rulesBeats = await rulesChecked;
  // The fires' lines go before the replies and the sweep, which may run
  // into the deadline; the sign-offs' marks after the sweep.
  const beaten = await writeBeats(deps, served, [...turnBeats, ...rulesBeats]);
  // Read when called: a turn whose sweep skips never touches `sessions`.
  /** @type {import('../scripts/lib/session-signoff.mjs').Events} */
  const events = (id, token, cursor) => deps.anthropic.sessions.events(id, token, cursor);
  // Only a repo whose file turns sign-off on has its sessions archived, so
  // only there is a reply worth waiting for.
  const signing = served.filter((s) => turnsOn(s.config, 'signOff')).map((s) => s.repo);
  if (signing.length > 0) await awaitReplies({ fires: deps.lane.fires, woken, login: deps.cli.workspace.readLogin(), clock: clockOf(deps), now: deps.time.now, sleep: deps.time.sleep, log: deps.log, events });
  const signoffs = await sweepSignoffs({
    archive: deps.anthropic.archive,
    login: deps.cli.workspace.readLogin(),
    clock: clockOf(deps),
    now: deps.time.now,
    log: deps.log,
    woken,
    repos: signing,
    ...heldBy(deps, served, sendLimited, clockOf(deps).latest((SIGNOFF_PAGES + 2) * ARCHIVE_TIMEOUT_MS)),
    list: (token) => sessionRows((after) => deps.anthropic.sessions.list(token, after), { log: deps.log }),
    known: routineRuns(deps, served.filter((s) => signing.includes(s.repo) && turnsOn(s.config, 'periodics'))),
    lookup: sweepLookup(deps),
    events,
  });
  // A pickup session the sweep archived may leave its ticket claimed with
  // no PR: the release ends that claim in each signing repo turning pickup
  // on (dispatch/stopped.mjs). The sweep archived these sessions, so they
  // read as archived whatever their record says yet.
  if (signoffs.archived.length > 0) await releaseArchived(deps, login, served.filter((s) => signing.includes(s.repo) && turnsOn(s.config, 'pickup')), new Set(signoffs.archived), reach.teller);
  // Only a periodic's line names a session, so only those repos are read.
  const marked = signoffs.archived.length === 0 ? { written: [], unwritten: [] } : await writeBeats(deps, served, served.filter((s) => turnsOn(s.config, 'periodics')).map((s) => ({ repo: s.repo, beat: { signedOff: signoffs.archived } })));
  const heartbeatUnwritten = [...beaten.unwritten, ...marked.unwritten];
  const left = [...unread, ...('unread' in turned && Array.isArray(turned.unread) ? turned.unread : [])];
  return {
    ...turned,
    ...('heartbeat' in turned && beaten.written.some((r) => turnBeats.some((b) => b.repo === r && b.beat.pickup !== undefined)) ? { heartbeat: true } : {}),
    ...(left.length === 0 ? {} : { unread: left }),
    ...(heartbeatUnwritten.length === 0 ? {} : { heartbeatUnwritten }),
    signoffs,
  };
};

/**
 * The release after the sign-off sweep (dispatch/stopped.mjs): each of
 * `served`'s claimed tickets whose newest dispatch comment names a session
 * in `only`, which the sweep has just archived, so each reads as archived
 * whatever its record says yet. Nothing here throws: a repo whose
 * tickets cannot be read is logged, and the pickup sweep looks again.
 *
 * @param {TurnDeps} deps
 * @param {import('./turn-login.mjs').TurnLogin} login
 * @param {import('./repos.mjs').Served[]} served
 * @param {ReadonlySet<string>} only
 * @param {Reach['teller']} teller
 * @returns {Promise<void>}
 */
const releaseArchived = async (deps, login, served, only, teller) => {
  if (served.length === 0) return;
  const stopped = sessionStopped(deps, login);
  for (const { repo, config } of served) {
    try {
      const read = stopped(repo);
      await releaseStopped({
        repo,
        config,
        reader: await deps.github.repo(repo).reader(),
        stopped: async (session) => {
          const state = await read(session);
          return state === null ? null : { ...state, archived: true };
        },
        log: deps.log,
        only,
        ...(teller === null ? {} : { tell: teller(repo) }),
      });
    } catch (error) {
      deps.log(STOPPED_EVENT, { level: 'error', repo, outcome: 'unread', error: messageOf(error), reason: 'its claimed tickets could not be read after the sign-off sweep; the pickup sweep looks again' });
    }
  }
};

/**
 * The sweep's view of the PRs a session still owns
 * (scripts/lib/session-signoff.mjs): `holds` reads each repo's open list
 * once, through the reader's `openNaming` under the repo's `trust.relay`,
 * and counts only PRs, each with its repo. `onHeld` tells a held session
 * why, where a repo it names sets `signOff.heldMessage`, and says it waits
 * for a deploy only where a holding PR's repo turns `deployMessages` on.
 * It puts the session's held record first, only where none stands, and
 * sends nothing where one did or the put failed, so a session hears it
 * once whatever it does next. The send ends by `until`, the sweep's own end,
 * which keeps the sweep inside the task's deadline. With no time left
 * before `until`, it writes no record, and a later sweep tells the session.
 *
 * @param {TurnDeps} deps
 * @param {import('./repos.mjs').Served[]} served
 * @param {SendLimited} send The turn's send ({@link clocked}).
 * @param {number} until
 * @returns {{ holds: import('../scripts/lib/session-signoff.mjs').Holds, onHeld: import('../scripts/lib/session-signoff.mjs').OnHeld }}
 */
const heldBy = (deps, served, send, until) => {
  /** @param {string} repo The served repo's own spelling, so the turn's reader for it is reused. */
  const readerOf = (repo) => deps.github.repo(repo).reader();
  return {
    holds: async (session, repos) => {
      /** @type {import('../scripts/lib/session-signoff.mjs').HeldBy[]} */
      const prs = [];
      for (const named of repos) {
        const own = served.find((s) => s.repo.toLowerCase() === named.toLowerCase());
        if (own === undefined) throw new Error(`${named} is not a repo this turn serves`);
        for (const row of await (await readerOf(own.repo)).openNaming(session, relayOf(own.config))) if (row.pull) prs.push({ repo: own.repo, number: row.number });
      }
      return prs;
    },
    onHeld: async (session, prs, repos) => {
      if (!repos.some((repo) => configIn(served, repo)?.signOff?.heldMessage === true)) return {};
      if (deps.time.now() >= until) return { told: false, reason: 'no time left in the sweep' };
      if (!(await deps.state.table.recordHeld(session))) return { told: false, reason: 'told before' };
      // Counted after the record, which a sweep that holds the session
      // again would otherwise count each time. One the ceiling holds is not
      // told later: the session already hears plenty about its PR, and the
      // ceiling's page has gone. Each PR counts under its own repo.
      const subjects = prs.map((pr) => `${pr.repo.toLowerCase()}#${pr.number}`);
      const capped = await countAgainst({ count: ({ subject, kind }) => deps.state.table.countMessage(session, subject, kind, deps.time.now(), deps.limits.messageCeiling), log: deps.log }, session, subjects, 'signoff-held');
      if (capped !== null) return { told: false, reason: `held: ${capped}` };
      // The deploy is waited for only where a holding PR's repo sends
      // deploy messages: another repo the session names sends none for it.
      const deployMessages = prs.some((pr) => {
        const config = configIn(served, pr.repo);
        return config !== undefined && turnsOn(config, 'deployMessages');
      });
      const sent = readSend(await send({ session, text: heldMessage(prs.map((pr) => pr.number), { deployMessages }) }, until));
      return sent.ok ? { told: true } : { told: false, error: sent.error };
    },
  };
};

/**
 * Why the file's `trust.relay` refuses a message fire, or null: the kinds
 * the receiver judged it by (`authors`) that `relay` does not list.
 *
 * @param {import('./webhook/fire.mjs').MessageFire | import('./webhook/fire.mjs').TicketFire | import('./webhook/fire.mjs').OfferFire | import('./webhook/fire.mjs').PrEditFire | import('./webhook/fire.mjs').AuthorFire} fire
 * @param {readonly string[]} relay
 * @returns {string | null}
 */
const unrelayed = (fire, relay) => {
  const outside = fire.authors.filter((kind) => !relay.includes(kind));
  return outside.length === 0 ? null : `the message was judged by ${outside.join(' and ')}, whom the repo's trust.relay (${relay.join(', ') || 'nobody'}) does not let in`;
};

/**
 * @typedef {{ teller: ((repo: string) => import('./told.mjs').Tell) | null }} Reach
 *   What a turn hands back to `run` for the work after it.
 * @typedef {{ repo: string, beat: import('./heartbeat.mjs').Beat }} RepoBeat
 *   What a turn changes in one repo's governor heartbeat block.
 */

/** A served repo whose file lacks the current session rules block. Logged at warn. */
export const SESSION_RULES_STALE = 'dispatch-session-rules';

/** A served repo whose session rules file could not be read. Logged at warn. */
export const SESSION_RULES_UNREAD = 'dispatch-session-rules-unread';

/**
 * The bare schedule fire's check of each served repo's session rules block
 * (dispatch/session-rules.mjs): where the repo's file turns `sessionRules`
 * on, the file `rulesFile` names, read from the default branch, side by
 * side. A missing or old block logs {@link SESSION_RULES_STALE} at warn and
 * sets the heartbeat's line; a current block clears it, and so does the
 * switch turned off, with no read. A read that fails logs
 * {@link SESSION_RULES_UNREAD} at warn and changes nothing. None of it
 * stops the repo being served or fails the turn, and it pages nobody.
 *
 * @param {TurnDeps} deps
 * @param {import('./repos.mjs').Served[]} served
 * @returns {Promise<RepoBeat[]>} A line or a clear for each repo whose
 *   heartbeat is on; `writeBeats` writes only where the line changes.
 */
const checkRules = async (deps, served) => {
  const checked = await Promise.all(served.map(async ({ repo, config }) => {
    /** @type {import('./heartbeat.mjs').RulesLine | null} */
    let rules = null;
    if (turnsOn(config, 'sessionRules')) {
      const file = rulesFile(config);
      try {
        const block = blockIn(await deps.github.repo(repo).configFile(file) ?? '');
        if (block !== 'current') {
          deps.log(SESSION_RULES_STALE, { level: 'warn', repo, file, block, reason: 'sessions a person starts in this repo are not given the session rules: copy the current block into the file (docs/serving-a-repo.md, The session rules)' });
          rules = { file, block };
        }
      } catch (error) {
        deps.log(SESSION_RULES_UNREAD, { level: 'warn', repo, file, error: messageOf(error), reason: 'the session rules block was not checked, and the heartbeat\'s line stays as it was' });
        return [];
      }
    }
    return turnsOn(config, 'heartbeat') ? [{ repo, beat: { rules } }] : [];
  }));
  return checked.flat();
};

/**
 * Write each repo's changes into its governor heartbeat block
 * (dispatch/heartbeat.mjs), one read and at most one write a repo: only in a
 * repo whose file turns the heartbeat on, and only
 * where what the block records changes. A body without governor's marker
 * gets no write and an error naming the repo and issue, so a wrong number
 * never overwrites a ticket. A read or write that fails is logged, leaves
 * the other repos to go, and comes back so the turn fails.
 *
 * @param {TurnDeps} deps
 * @param {import('./repos.mjs').Served[]} served
 * @param {RepoBeat[]} beats
 * @returns {Promise<{ written: string[], unwritten: string[] }>}
 */
const writeBeats = async (deps, served, beats) => {
  /** @type {string[]} */
  const written = [];
  /** @type {string[]} */
  const unwritten = [];
  for (const { repo, config } of served) {
    const heartbeat = config.heartbeat;
    if (!turnsOn(config, 'heartbeat') || heartbeat === undefined) continue;
    const own = beats.filter((b) => b.repo.toLowerCase() === repo.toLowerCase()).map((b) => b.beat);
    if (own.length === 0) continue;
    /** @type {import('./heartbeat.mjs').Beat} */
    const beat = {
      ...own.reduce((/** @type {{ pickup?: import('./heartbeat.mjs').PickupLine }} */ p, b) => (b.pickup === undefined ? p : { pickup: b.pickup }), {}),
      periodics: own.flatMap((b) => b.periodics ?? []),
      signedOff: own.flatMap((b) => b.signedOff ?? []),
      ...own.reduce((/** @type {{ rules?: import('./heartbeat.mjs').RulesLine | null }} */ r, b) => (b.rules === undefined ? r : { rules: b.rules }), {}),
    };
    const { issue } = heartbeat;
    // A write that only changes the session rules line pages nobody and
    // fails nothing: that line reports the repo's CLAUDE.md, not governor.
    const rulesOnly = own.every((b) => Object.keys(b).every((k) => k === 'rules'));
    const outcome = await writeHeartbeatIssue({
      reader: () => deps.github.repo(repo).reader(),
      repo,
      issue,
      refusal: `the issue's body has no ${HEARTBEAT_MARKER} marker, so the heartbeat is not written: fix the issue number in the repo's ${CONFIG_PATH}, or add the marker to the issue`,
      stamp: (body) => {
        const next = stampHeartbeat(body, beat);
        return JSON.stringify(readHeartbeat(next)) === JSON.stringify(readHeartbeat(body)) ? undefined : next;
      },
      log: deps.log,
      level: rulesOnly ? 'warn' : 'error',
    });
    if (typeof outcome === 'object' && !rulesOnly) unwritten.push(outcome.unwritten);
    if (outcome !== 'written') continue;
    deps.log('dispatch-heartbeat', { repo, issue, ...(beat.pickup === undefined ? {} : { pickup: beat.pickup }), periodics: beat.periodics?.map((p) => p.name), signedOff: beat.signedOff, ...(beat.rules === undefined ? {} : { rules: beat.rules }) });
    written.push(repo);
  }
  return { written, unwritten };
};

/**
 * The sessions the sign-off sweep reads by id (scripts/lib/session-signoff.mjs):
 * the one each routine periodic's record names, in each repo given. A
 * periodic that names connectors starts as a routine run
 * (dispatch/routines.mjs), and the login's sessions list leaves out a
 * session a routine started, so its run would never be a candidate. Each is
 * read through its own record, under the sweep's token, and carries the
 * repo its periodic is kept under. A periodic started through the launcher
 * is in the list, and is not read here. A record or session that cannot be
 * read is logged and left out: it is not archived this turn.
 *
 * @param {TurnDeps} deps
 * @param {import('./repos.mjs').Served[]} served
 * @returns {import('../scripts/lib/session-signoff.mjs').Known}
 */
const routineRuns = (deps, served) => async (token) => {
  /** @type {Array<{ id: string, row: unknown, repo: string }>} */
  const runs = [];
  for (const { repo, config } of served) {
    for (const periodic of config.periodics ?? []) {
      if (periodic.connectors === undefined) continue;
      try {
        const session = (await deps.state.table.periodic(repo, periodic.name))?.session ?? null;
        const id = session === null ? undefined : /^session_([A-Za-z0-9]+)$/.exec(sessionId(session))?.[1];
        if (id === undefined) continue;
        const row = sessionRecord(await deps.anthropic.sessions.get(`cse_${id}`, token));
        if (row !== null && row !== undefined) runs.push({ id: `cse_${id}`, row, repo });
      } catch (error) {
        deps.log('dispatch-signoff', { level: 'warn', repo, periodic: periodic.name, error: messageOf(error), reason: 'its last run\'s session could not be read: it is not swept this turn' });
      }
    }
  }
  return runs;
};

/**
 * The sweep's read of a session: its row in the sessions list, read afresh
 * for each session and paged only until a page names it, else its own
 * record, unwrapped from `response_shape` (`sessionRecord`), which
 * then carries the list row's idle state (`worker_status` in newer
 * records, `session_status` in older ones). Afresh, since a read taken for an earlier
 * record may predate a prompt that set this session to work. It says which
 * it read: a refusal names the source. A session the list leaves out
 * (`own`, from `routineRuns`) is read from its own record alone.
 *
 * @param {TurnDeps} deps
 * @returns {import('../scripts/lib/session-signoff.mjs').Lookup}
 */
const sweepLookup = (deps) => async (id, token, own = false) => {
  const listed = own ? undefined : await sessionRow((after) => deps.anthropic.sessions.list(token, after), id);
  return listed === undefined ? { row: sessionRecord(await deps.anthropic.sessions.get(id, token)), from: 'record' } : { row: listed, from: 'list' };
};

/**
 * Whether a session's record reads in the middle of a turn: `worker_status`
 * where it carries one, else the older `session_status`.
 *
 * @param {Record<string, unknown>} record
 */
const running = (record) => ('worker_status' in record ? record.worker_status === 'running' : record.session_status === 'SESSION_STATUS_RUNNING');

/**
 * A hook's or a periodic's last run, read through its session's own record
 * under the login's token. An expired token is refreshed once for the
 * reader this builds, as for the environment list: a quiet repo may launch
 * nothing that would refresh it. A record that carries no status, or a
 * refresh that fails, throws: the hook or periodic is refused, never taken
 * for a finished run.
 *
 * `open`, for a hook (dispatch/hooks.mjs): the session is neither archived,
 * by the sign-off sweep or by hand, nor gone (null, as a 404 answers). The
 * sweep's candidates are idle, unarchived sessions only, so the hold reads
 * the session's state itself rather than wait for the sweep.
 *
 * `busy`, for a periodic (dispatch/periodics.mjs): the session is open, as
 * above, and in the middle of a turn: its `worker_status` reads `running`,
 * or, in an older record without one, its `session_status` reads
 * `SESSION_STATUS_RUNNING`. Any other state, or none, is not busy: the sweep
 * archives idle sessions alone, so a state that held the fire and was never
 * idle would hold it for good. An open, idle session holds
 * nothing: a run's session may stay open for good where its last reply does
 * not sign off, and the sweep reaches a routine run's only while its
 * periodic's record names it (`routineRuns`).
 *
 * @param {TurnDeps} deps
 * @param {import('./turn-login.mjs').TurnLogin} login
 * @returns {{ open: (session: string) => Promise<boolean>, busy: import('./periodics.mjs').Busy }}
 */
const lastRun = (deps, login) => {
  const read = sessionRead(deps, login, 'read the last run\'s session', 'the last run\'s session');
  return {
    open: async (session) => {
      const state = stoppedOf(await read(session), '');
      return state !== null && !state.archived;
    },
    busy: async (session) => {
      const record = await read(session);
      const state = stoppedOf(record, '');
      return state !== null && !state.archived && running(/** @type {Record<string, unknown>} */ (record));
    },
  };
};

/**
 * A session's own record, under the login's token, refreshed at most once
 * for the reader this builds: the record as the API answers it, or null
 * for a session it no longer has. A name that is no session link throws,
 * saying `what` it was.
 *
 * @param {TurnDeps} deps
 * @param {import('./turn-login.mjs').TurnLogin} login
 * @param {string} why what the token is for
 * @param {string} what what the session is, for a name that is no link
 * @returns {(session: string) => Promise<unknown>}
 */
const sessionRead = (deps, login, why, what) => async (session) => {
  const id = /^session_([A-Za-z0-9]+)$/.exec(sessionId(session))?.[1];
  if (id === undefined) throw new Error(`${what} is not a session link: ${session}`);
  return sessionRecord(await deps.anthropic.sessions.get(`cse_${id}`, await login.token(why)));
};

/**
 * A pickup session's state, for the release of a ticket it stopped on
 * without a PR (dispatch/stopped.mjs): its own record, read under the
 * login's token, refreshed once a turn as for a periodic's last run, as
 * archived or not with the branches of `repo` it pushed, or null where the
 * API no longer has it. A record with no status, or a refresh that fails,
 * throws: the ticket keeps its claim.
 *
 * @param {TurnDeps} deps
 * @param {import('./turn-login.mjs').TurnLogin} login
 * @returns {(repo: string) => (session: string) => Promise<import('./stopped.mjs').Stopped>}
 */
const sessionStopped = (deps, login) => {
  const read = sessionRead(deps, login, 'read a stopped pickup session', 'the dispatch comment\'s session');
  return (repo) => async (session) => stoppedOf(await read(session), repo);
};

/**
 * What the fire kinds that start sessions (schedule, hook, unblocked and
 * dispatch) read of the turn: `turnFor` builds one from its closures and
 * arguments, and those branches read the turn through it alone, so each can
 * move into a planner of its own handed `(invocation, ctx)`.
 *
 * @typedef {{
 *   readerFor: (repo: string) => Promise<Reader>,
 *   configOf: (repo: string) => import('./repo-config.mjs').RepoConfig,
 *   served: import('./repos.mjs').Served[],
 *   bare: boolean,
 *   prompts: import('./repo-config.mjs').RepoConfig['prompts'] | {},
 *   delivery: (repo?: string) => ReturnType<typeof turnDeliveries>,
 *   state: DispatchState,
 *   start: import('./launcher.mjs').Launcher['start'],
 *   open: (session: string) => Promise<boolean>,
 *   busy: import('./periodics.mjs').Busy,
 *   stopped: (repo: string) => (session: string) => Promise<import('./stopped.mjs').Stopped>,
 *   claims: Set<string>,
 *   beats: RepoBeat[],
 *   now: TimeDeps['now'],
 *   log: Deps['log'],
 *   sleep: TimeDeps['sleep'],
 *   cap: number,
 *   findAuthor: import('./author.mjs').FindAuthor,
 *   findEditor: import('./editor.mjs').FindEditor,
 *   findCloser: import('./editor.mjs').FindCloser,
 * }} TurnContext
 *   `readerFor`: a repo's reader, one a turn. `configOf`: a served repo's
 *   config. `prompts`: the fire's repo's, none for the bare schedule fire.
 *   `delivery`: whom a message reaches, and the send, in the fire's repo
 *   or the served repo named. `start`: the launcher's. `open`:
 *   whether a hook's last session is still open; `busy`: whether a
 *   periodic's is in the middle of a turn; both under the login's token,
 *   refreshed at most once a turn ({@link lastRun}). `claims`: the tickets the turn claimed that
 *   no marker covers yet ({@link Deps}). `beats`: where the bare fire adds
 *   its heartbeat lines, for `run` to write. `findAuthor`: the search of
 *   the login's live sessions for a session's unsigned post in the fire's
 *   repo (dispatch/author.mjs). `findEditor`: the search for who made a
 *   body edit on an issue in the fire's repo, its owner first
 *   (dispatch/editor.mjs). `findCloser`: whether a session made a close
 *   in the fire's repo itself, by its own events (dispatch/editor.mjs).
 */

/**
 * @typedef {{
 *   repo: string,
 *   issue: number | null,
 *   claim: boolean,
 *   holdsRepo: boolean,
 *   asked: import('./launcher.mjs').Asked,
 *   periodic?: string,
 *   started?: (outcome: import('./launcher.mjs').Started, firedAt: string) => Promise<void>,
 *   told?: boolean,
 * }} PlannedLaunch
 *   One session a planner wants started, on `asked`, which the launcher's
 *   `start` takes with the repo. `claim`: the ticket is claimed
 *   before the launch and released on a failure (a picked-up ticket, not a
 *   spec session). A claimed ticket's launch leaves a dispatch comment
 *   naming its builder; an unclaimed one, a spec session, is written into
 *   the ticket's body as its owner instead, and the turn that posts the
 *   comment tells the ticket's spec owner of its new builder, unless `told`:
 *   the plan's own `done` sends the spec owner one message naming it.
 *   `holdsRepo`: a failed launch skips the repo's later
 *   launches (a ticket's or a periodic's). `periodic`: the periodic's name,
 *   which its launch line and a repo skip's line carry. `started`: the
 *   record this launch moves, called after the launch line with what the
 *   launch printed and when it was fired, unless a routine fault skipped it.
 *
 * @typedef {{
 *   launches: PlannedLaunch[],
 *   unread: Array<{ repo: string, error: string }>,
 *   done?: (ran: { dispatched: Array<Dispatched & { planned: PlannedLaunch }>, left: PlannedLaunch[] }) => Promise<void>,
 *   result?: Record<string, unknown>,
 * } | { answer: { kind: import('./webhook/fire.mjs').Fire['kind'], dispatched: Dispatched[], messaged?: import('./deliveries.mjs').Delivery | null, row?: import('./unblocked.mjs').Row, refusal?: string, commented?: boolean, announced?: number[] } }} Plan
 *   What a planner for a fire kind that starts sessions hands the turn
 *   (`planSweep` in dispatch/sweep.mjs, `planHook` in dispatch/hooks.mjs, `planPeriodics` in dispatch/periodics-fire.mjs, `planUnblocked` in
 *   dispatch/unblocked-fire.mjs, `planDispatch` in dispatch/dispatch-fire.mjs, `planTicket` in dispatch/ticket-fire.mjs). `unread`: what failed the turn, which
 *   `started` and `done` may add to. `done`: called after every launch, with
 *   the launches that ran, a failed claim's included, and what the launch
 *   clock or a repo skip left unstarted. `result`: the
 *   kind's own fields in the turn's result. `answer`: the turn's whole
 *   result where the kind starts nothing.
 */

/**
 * The turn itself, for the fire's repo, or every served repo for the bare
 * schedule fire.
 *
 * @param {import('./webhook/fire.mjs').Fire} invocation
 * @param {TurnDeps} deps
 * @param {(token: string) => import('../scripts/lib/session-branch.mjs').FindOnBranch} finder
 * @param {{ served: import('./repos.mjs').Served[], bare: boolean, refusal: string | null, repo: string | undefined, beats: RepoBeat[], start: import('./launcher.mjs').Launcher['start'], budgeted: import('./launcher.mjs').Budgeted, reach?: Reach, login: import('./turn-login.mjs').TurnLogin }} scope
 *   `repo`: the fire's, none for the bare schedule fire. `beats`: where the
 *   bare fire adds what it changes in each repo's governor heartbeat block,
 *   for `run` to write, whether the turn returns or throws. `start`: the
 *   turn's launcher, through which every session it starts goes.
 *   `budgeted`: the turn's launch budget, which message sends and the PR
 *   review's model run share with the launcher. `reach`: where the turn
 *   puts the spec owner's teller for a served repo, for the release after
 *   the sign-off sweep. `login`: the turn's login (dispatch/turn-login.mjs),
 *   which restores, refreshes and stores it, so nothing here does.
 */
const turnFor = async (invocation, deps, finder, { served, bare, refusal, repo, beats, start, budgeted, reach, login }) => {
  if (invocation.kind === 'probe') throw new Error('a probe is not a turn: run answers it');
  /**
   * The fire's repo. The bare schedule fire names none, and reads
   * only the served repos it found; nothing falls back to a default repo.
   */
  const fireRepo = () => fireRepoOf({ kind: invocation.kind, repo });
  deps.cli.workspace.prepare(repo);
  await login.restore();
  if (refusal !== null) return { kind: invocation.kind, refusal };
  /**
   * A served repo's config: the fire's repo's, or, in the bare schedule
   * fire, each launch's.
   *
   * @param {string} repo
   */
  const configOf = (repo) => servedConfig(served, repo);

  /**
   * The reader for `repo`, one a turn, under its own installation token.
   *
   * @param {string} repo
   */
  const readerFor = (repo) => deps.github.repo(repo).reader();
  const getReader = () => readerFor(fireRepo());

  /**
   * The sessions API under the login the turn restored. A token the turn
   * cannot use throws: no CLI has run yet to refresh it.
   *
   * @param {string} asking What the lookup is for, for the error.
   */
  const sessionsFinder = (asking) => {
    const usable = accessToken(deps.cli.workspace.readLogin(), deps.time.now());
    if ('reason' in usable) throw new Error(`cannot ask ${asking}: ${usable.reason}`);
    return finder(usable.token);
  };

  // Whom a message reaches, and the send (dispatch/deliveries.mjs): each
  // send and launch under what is left of its delivery's budget.
  // The fire's repo's prompts (dispatch/prompts.mjs). The bare schedule fire
  // names no repo, and sends only in a served repo it names (`delivery`).
  const prompts = repo === undefined ? {} : configOf(repo).prompts;
  /** @type {ReturnType<typeof turnDeliveries> | null} */
  let made = null;
  /**
   * One repo's deliveries: its prompts, sign-off, reader and repo, with the
   * turn's send, launcher and sessions finder.
   *
   * @param {Pick<import('./deliveries.mjs').DeliveryDeps, 'prompts' | 'signOff' | 'reader' | 'repo' | 'relay' | 'claim' | 'launch'>} own
   */
  const deliveriesOf = (own) => turnDeliveries({
    ...own,
    send: (message, until) => deps.cli.message(message, { until }),
    count: ({ session, subject, kind }) => deps.state.table.countMessage(session, subject, kind, deps.time.now(), deps.limits.messageCeiling),
    sessions: sessionsFinder,
    now: deps.time.now,
    log: deps.log,
    sleep: deps.time.sleep,
    launchTimeoutMs: deps.time.launchTimeoutMs,
  });
  /** Each other served repo's deliveries, made on first use. @type {Map<string, ReturnType<typeof turnDeliveries>>} */
  const others = new Map();
  /**
   * The fire's repo's deliveries, or, given `served`, a served repo's: the
   * bare schedule fire names no repo, and messages a ticket's owner in
   * the ticket's repo, under that repo's reader and prompts, and starts
   * a fallback there. There it reaches a session by its link only: finding
   * one by a PR's head branch throws, since the sessions finder is the
   * fire's repo's.
   *
   * @param {string} [served]
   */
  const delivery = (served) => {
    if (served === undefined) {
      return (made ??= deliveriesOf({ prompts, signOff: repo !== undefined && turnsOn(configOf(repo), 'signOff'), reader: getReader, repo: fireRepo(), relay: repo === undefined ? RELAY : relayOf(configOf(repo)), ...(repo === undefined ? {} : { claim: configOf(repo).labels.claim, ...holdingOf(configOf(repo)) }), launch: start }));
    }
    let other = others.get(served);
    if (other === undefined) {
      const config = configOf(served);
      others.set(served, other = deliveriesOf({
        prompts: config.prompts,
        signOff: turnsOn(config, 'signOff'),
        reader: () => readerFor(served),
        repo: served,
        relay: relayOf(config),
        claim: config.labels.claim,
        ...holdingOf(config),
        launch: (launch, until) => start({ ...launch, repo: served }, until),
      }));
    }
    return other;
  };

  if (reach !== undefined) reach.teller = (own) => tellerFor({ readerFor, configOf, delivery, log: deps.log }, own, GITHUB_SOURCE);

  /**
   * What a search of the login's live sessions in the fire's repo reads,
   * under the login's token, refreshed once where it has expired: the
   * search runs before any send, so no CLI has refreshed it yet. Rejects
   * where the refresh fails.
   */
  const sessionSearch = async () => {
    const token = await login.token('search the sessions for a post\'s author');
    return {
      list: () => sessionRows((after) => deps.anthropic.sessions.list(token, after), { log: deps.log }),
      /** @param {string} id @param {string | undefined} [cursor] */
      events: (id, cursor) => deps.anthropic.sessions.events(id, token, cursor),
      repo: fireRepo(),
    };
  };
  /**
   * The search for the author of a session's unsigned post in the fire's
   * repo (dispatch/author.mjs). An author fire sends nothing else. A
   * refresh that fails, or a list that cannot be read, is no search.
   *
   * @type {import('./author.mjs').FindAuthor}
   */
  const findAuthor = async (on, post) => {
    let search;
    try {
      search = await sessionSearch();
    } catch (error) {
      return { searched: false, reason: messageOf(error) };
    }
    return searchAuthor({ ...search, on, post });
  };
  /**
   * The search for who made a body edit on an issue in the fire's repo,
   * the owner first (dispatch/editor.mjs). A refresh that fails reads no
   * events: the owner hears the edit as before.
   *
   * @type {import('./editor.mjs').FindEditor}
   */
  const findEditor = async (on, edit, owner) => {
    let search;
    try {
      search = await sessionSearch();
    } catch (error) {
      return { by: 'unknown', reason: messageOf(error) };
    }
    return searchEditor({ ...search, owner, on, edit });
  };
  /**
   * Whether a session made a close in the fire's repo itself, by its own
   * events (dispatch/editor.mjs). A refresh that fails reads no events: the
   * session hears the close as before.
   *
   * @type {import('./editor.mjs').FindCloser}
   */
  const findCloser = async (on, at, session) => {
    let search;
    try {
      search = await sessionSearch();
    } catch (error) {
      deps.log('dispatch-closer', { level: 'warn', repo: fireRepo(), on, session: sessionId(session), outcome: 'not searched', reason: `${messageOf(error)}: the session hears the close` });
      return { by: 'unknown', reason: messageOf(error) };
    }
    const found = await searchCloser({ events: search.events, repo: search.repo, session, on, at });
    if (found.by === 'unknown') deps.log('dispatch-closer', { level: 'warn', repo: search.repo, on, session: sessionId(session), outcome: 'not searched', reason: `${found.reason}: the session hears the close` });
    return found;
  };

  /**
   * A merge's message by the repo's switches (dispatch/merge-notice.mjs).
   * With `deployMessages` off no deploy message will come, so the merge is
   * closing, and asks for the sign-off where nothing else holds it. With it
   * on, the message names the repo's deploy targets a push to the default
   * branch `mergedInto` starts, read from its workflows at the merge, or
   * none where that read fails, logged at warn. Where it reads none, no
   * deploy message will come, and the merge is closing.
   *
   * @param {string} text
   * @param {boolean} closing
   * @param {string | undefined} mergedAt
   * @param {string | undefined} mergedInto
   * @param {number | undefined} on
   * @returns {Promise<{ text: string, closing: boolean }>}
   */
  const merging = async (text, closing, mergedAt, mergedInto, on) => {
    if (mergedAt === undefined || repo === undefined) return { text, closing };
    const config = configOf(repo);
    if (!turnsOn(config, 'deployMessages')) return { text, closing: true };
    /** @type {string[] | null} */
    let targets = null;
    try {
      targets = await deployTargets(await getReader(), mergedAt, mergedInto);
    } catch (error) {
      deps.log('dispatch-merge-targets', { level: 'warn', repo, on: on ?? null, error: messageOf(error) });
    }
    if (targets !== null && targets.length === 0) return { text, closing: true };
    return { text: `${text}\n\n${deployNote({ deployedLabels: turnsOn(config, 'deployedLabels'), targets })}`, closing };
  };

  if (invocation.kind === 'message') {
    const { on, event, commit, fallback } = invocation;
    const { text, closing } = await merging(invocation.text, invocation.closing === true, invocation.mergedAt, invocation.mergedInto, on);
    // What governor asks of a session the searches below find, to sign its
    // post or to comment instead of editing, runs only under sessionRules:
    // a session follows rules only where it was told them. The searches
    // themselves run whatever the switch says.
    const asks = repo !== undefined && turnsOn(configOf(repo), 'sessionRules');
    // A session's unsigned post: its author is searched for before the
    // relay, which then drops its UNSIGNED line where the search decided,
    // and is not relayed its own post (dispatch/author.mjs).
    const post = invocation.unsigned !== undefined && on !== undefined && repo !== undefined ? invocation.unsigned : null;
    /** @type {import('./author.mjs').Found | null} */
    let found = null;
    /** The author's nudge, or each candidate's. @type {import('./deliveries.mjs').Delivery[]} */
    let nudged = [];
    /** @type {import('./deliveries.mjs').Delivery} */
    let told = { ok: false, answered: null, refused: false, sessionUrl: null, error: null, fallback: null, skipped: null, relinked: null };
    /** The offer of the issue to the session that commented, where its owner refused. @type {import('./deliveries.mjs').Delivery | null} */
    let offered = null;
    // A body edit that moved the issue's owner link, under sessionRules: the
    // notice goes to the old owner, not to the session the new body names,
    // which made the edit (dispatch/take.mjs).
    const moved = invocation.moved !== undefined && 'session' in invocation && on !== undefined && asks ? invocation.moved : null;
    /** The take's confirmation or the correction. @type {import('./deliveries.mjs').Delivery | null} */
    let took = null;
    // A body edit that left the owner link in place: who made it is
    // searched for, the owner first, and the owner is not told of its own
    // edit (dispatch/editor.mjs).
    const edit = invocation.edited !== undefined && moved === null && 'session' in invocation && on !== undefined && repo !== undefined ? invocation.edited : null;
    /** @type {import('./editor.mjs').EditFound | null} */
    let edited = null;
    // A close: whether the session made it is read from its own events, and
    // it is not told of its own close (dispatch/editor.mjs). The live
    // session on a PR's head branch is not known until the send, so it
    // hears the close as before.
    const close = invocation.closedAt !== undefined && 'session' in invocation && on !== undefined && repo !== undefined ? invocation.closedAt : null;
    /** @type {import('./editor.mjs').CloseFound | null} */
    let closed = null;
    if (post !== null && on !== undefined) found = await findAuthor(on, post);
    if (edit !== null && on !== undefined && 'session' in invocation) edited = await findEditor(on, edit, invocation.session);
    if (close !== null && on !== undefined && 'session' in invocation) closed = await findCloser(on, close, invocation.session);
    if (moved !== null && moved.from === undefined) {
      told = { ...told, skipped: 'the old body named no owner to tell of the edit' };
    } else if ('session' in invocation && wroteIt(found, invocation.session)) {
      told = { ...told, skipped: asks ? 'the session wrote the post, unsigned: it is told to sign it instead' : 'the session wrote the post, unsigned: it is not relayed its own post' };
    } else if (edited?.by === 'owner') {
      told = { ...told, skipped: 'the session made the edit itself: it is not told of its own edit' };
    } else if (closed?.by === 'self') {
      told = { ...told, skipped: 'the session closed it itself: it is not told of its own close' };
    } else told = await delivery().deliver(
      'byBranch' in invocation ? { pr: invocation.on, ...(invocation.poster === undefined ? {} : { poster: invocation.poster }) } : { session: moved?.from ?? invocation.session },
      editedText(relayedText(text, found, asks), edited, asks),
      {
        source: GITHUB_SOURCE,
        kind: 'relay',
        fallback,
        // The session that takes the PR over runs on what the file sets for
        // the feature whose message this is.
        ...(repo === undefined ? {} : { run: runOf(configOf(repo), switchOf(invocation) ?? '') }),
        takeover: true,
        on: on === undefined ? [] : [on],
        closing,
        // A merge may lead to a sign-off, after its deploys where they
        // come, so it carries the standing line as a close does.
        standing: closing || invocation.mergedAt !== undefined,
        commit,
        // The PR owner's message, not an issue filer's: an archived
        // owner's goes to the live session on the PR's head branch.
        owns: on === undefined || invocation.subscribed === true ? [] : [on],
      },
    );
    // An issue's owner refused as archived: nobody owns the issue, so the
    // session that signed the comment is offered it, unless it builds the
    // ticket (dispatch/offer.mjs). The ticket is read only here.
    if (told.refused && invocation.offer !== undefined && on !== undefined && repo !== undefined) {
      offered = await offerAfterRefusal({ repo, issue: on, session: invocation.offer, config: configOf(repo), reader: getReader, deliveries: delivery(), log: deps.log });
    }
    if (moved !== null && 'session' in invocation && on !== undefined && repo !== undefined) {
      took = await takeAfterNotice({
        repo,
        issue: on,
        editor: invocation.session,
        moved,
        notice: moved.from === undefined ? null : told,
        config: configOf(repo),
        reader: getReader,
        tellOnce: (session, kind) => deps.state.table.recordTold(session, kind),
        deliveries: delivery(),
        log: deps.log,
      });
    }
    if (post !== null && found !== null && on !== undefined && repo !== undefined) {
      nudged = await tellAuthor({ repo, on, post, found, asks, tellOnce: (session, kind) => deps.state.table.recordTold(session, kind), deliveries: delivery(), log: deps.log });
    }
    if (edit !== null && edited !== null && on !== undefined && repo !== undefined) {
      nudged = [...nudged, ...await tellEditor({ repo, on, edit, edited, asks, tellOnce: (session, kind) => deps.state.table.recordTold(session, kind), deliveries: delivery(), log: deps.log })];
    }
    // The session is gone and nothing else was tried: the dispatcher reached
    // it with a live login, so the refusal is the caller's to read, not a
    // dispatcher failure (dispatch/cli.mjs). Any other answer with ok:false
    // (a revoked login, a 5xx), or a fallback that was tried, stays one.
    // `event`: what the message told of on an issue or PR, where the
    // receiver queued it; a session gone since is told enough, and exits 0.
    const archived = told.refused && told.fallback === null;
    return { kind: 'message', ...told, archived, ...(event === undefined || on === undefined ? {} : { event }), ...(offered === null ? {} : { offered }), ...(took === null ? {} : { took }), ...(nudged.length === 0 ? {} : { nudged }) };
  }

  // A red run on the default branch, or a shipping job that succeeded there: the PR(s)
  // it is about hear it in the session that wrote them
  // (dispatch/workflow.mjs), and a job's tickets get its label. Whom
  // nobody hears of, and why, is a `dispatch-workflow` line, or
  // `dispatch-stale-runs` when the runs list was stale.
  if (invocation.kind === 'workflow' || invocation.kind === 'job') {
    /** @type {Array<{ prs: number[], session: string } & Omit<import('./deliveries.mjs').Delivery, 'sessionUrl' | 'dropped' | 'skipped' | 'relinked'>>} */
    const deliveries = [];
    /** @type {string | null} */
    let reason = null;
    /** @type {{ outcome: Dispatched['outcome'], sessionUrl: string | null } | null} */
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
    const reader = await getReader();
    // Which run is CI, which targets triage, and each target's tag: the
    // repo's own (dispatch/repo-config.mjs).
    const config = configOf(fireRepo());
    const { workflows } = config;
    /** @type {import('./coverage.mjs').Coverage} */
    let coverage;
    try {
      coverage = await coverageOf({ invocation, reader, repo: fireRepo(), workflows, relay: relayOf(config), sleep: deps.time.sleep, cursor: (file, label) => deps.state.table.cursor(fireRepo(), file, label), onBranch: delivery().onBranch });
    } catch (error) {
      if (invocation.kind === 'job') deps.log('dispatch-labels', { ...about, error: messageOf(error) });
      throw error;
    }
    /** @type {Commented[]} */
    let commented = [];
    if (turnsOn(config, 'deployedLabels')) {
      const labelled = await labelTickets(invocation, reader, coverage, deps, about);
      if (labelled !== null) {
        const { commented: those, ...rest } = labelled;
        labels = rest;
        commented = those;
      }
    }
    /** @type {import('./workflow.mjs').TargetPlan} */
    let plan = await planWorkflow({ invocation, coverage, prompts, workflows });
    reason = plan.reason;
    // A green shipping job tells the roles of each ticket it commented
    // on, beside the PRs' sessions: one turn decides who hears the deploy.
    const ticketed = invocation.kind === 'job' && plan.deploy !== undefined && turnsOn(config, 'deployedLabels');
    // What the range covers, before anything is sent: a wrong baseline is
    // read off this line. A refusal to plan from a stale runs list
    // is its own event, which governor-stale-runs pages on.
    if (plan.stale !== null) deps.log('dispatch-stale-runs', { ...about, newest: plan.stale.newest, reason });
    else if (plan.range !== null || reason !== null) deps.log('dispatch-workflow', { ...about, ...plan.range, ...(reason === null ? {} : { reason }) });
    for (const { pr, reason: why } of plan.unnamed) deps.log('dispatch-workflow', { ...about, pr, reason: why });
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
    /** @type {Delivered | null} A record that cannot be read refuses the sends, as a cursor that cannot does. */
    let before = { told: [], failed: [] };
    if (plan.advance !== null && (plan.notes.length > 0 || ticketed)) {
      try {
        const baseline = plan.range?.baseline ?? null;
        from = coverage.from;
        if (from === null && baseline !== null) from = pin = { runId: baseline.id, commit: baseline.commit, created: baseline.created };
        before = await deps.state.table.delivered(fireRepo(), workflow, label, from?.runId ?? null);
      } catch (error) {
        reason = `could not read what the range from run ${from?.runId ?? 'none'} has delivered: ${messageOf(error)}`;
        deps.log('dispatch-stale-runs', { ...about, reason });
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
            await deps.state.table.advance(fireRepo(), workflow, label, pin);
            pin = null;
          }
          await deps.state.table.record(fireRepo(), workflow, label, from?.runId ?? null, { told: [], failed: [], tickets: commented.map((c) => c.ticket) });
        } catch (error) {
          // The sends still go, and the hold path records the tickets
          // again; the turn fails, since a death before then loses them.
          for (const { ticket } of commented) (labels ??= { label: coverage.label ?? '', added: [], failed: [] }).failed.push({ ticket, error: `could not record it before the sends: ${messageOf(error)}` });
          deps.log('dispatch-labels', { ...about, tickets: commented.map((c) => c.ticket), error: `could not record the tickets commented on before the sends: ${messageOf(error)}` });
        }
      }
      owedTickets = [...new Set([...(before.tickets ?? []), ...commented.map((c) => c.ticket)])].sort((a, b) => a - b);
      const tried = before.failed.map(sessionId);
      const looked = await shippedRolesOf(owedTickets.filter((t) => tried.filter((f) => f === `#${t}`).length < WORKFLOW_SEND_TRIES), {
        invocation, repo: fireRepo(), coverage, commented, reader, config, ownerOf: (pr) => delivery().ownerOf(pr),
      });
      for (const { ticket, error } of looked.failed) {
        const gaveUp = tried.filter((f) => f === `#${ticket}`).length + 1 >= WORKFLOW_SEND_TRIES;
        unlooked.push(`#${ticket}`);
        (labels ??= { label: coverage.label ?? '', added: [], failed: [] }).failed.push({ ticket, error });
        deps.log('dispatch-labels', { ...about, ticket, error: `could not find its roles, so they are ${gaveUp ? `given up on after ${WORKFLOW_SEND_TRIES} turns` : 'owed the deploy by the next turn'}: ${error}` });
      }
      if (looked.skipped.length > 0) deps.log('dispatch-labels', { ...about, tickets: looked.skipped, reason: 'owed the deploy by the record, but no PR this range shipped closes them: nobody to tell of them' });
      plan = withTickets(plan, looked.found);
    }
    if (before !== null) {
      if (plan.triage !== null) {
        const launched = await start({ prompt: fromDispatcher(plan.triage.prompt, GITHUB_SOURCE), sessionName: plan.triage.sessionName, ...runOf(config, switchOf(invocation, workflows) ?? '') });
        triage = { outcome: launched.outcome, sessionUrl: launched.sessionUrl };
        deps.log('dispatch-workflow', { ...about, triage, reason: 'no one session to tell: one fresh session owns the fix' });
      }
      // Keyed by session id: a session named by URL in one turn and by id in another is one session.
      const told = new Set(before.told.map((t) => t.replace(/ (.*)$/, (_, s) => ` ${sessionId(s)}`)));
      const failedIds = before.failed.map(sessionId);
      const tries = (/** @type {string} */ session) => failedIds.filter((s) => s === sessionId(session)).length;
      const toldOf = (/** @type {{ prs: number[], session: string }} */ n) => n.prs.map((pr) => `${pr} ${sessionId(n.session)}`);
      const owed = plan.notes.filter((n) => !toldOf(n).every((t) => told.has(t)) && tries(n.session) < WORKFLOW_SEND_TRIES);
      if (owed.length < plan.notes.length) deps.log('dispatch-workflow', { ...about, settled: plan.notes.filter((n) => !owed.includes(n)).map((n) => ({ session: n.session, prs: n.prs })), reason: 'told, or given up on, by an earlier turn' });
      /** @type {Delivered} */
      const now = { told: [], failed: [...unlooked], tickets: owedTickets };
      // A lookup that failed leaves its ticket's roles untold.
      let untold = unlooked.filter((t) => tries(t) + 1 < WORKFLOW_SEND_TRIES).length;
      for (const [i, note] of owed.entries()) {
        if (!clockOf(deps).canStart(DELIVER_BUDGET_MS)) {
          untold += owed.length - i;
          deps.log('dispatch-workflow', { ...about, untold: owed.slice(i).map((n) => ({ session: n.session, prs: n.prs })), reason: `out of time: another delivery, at up to ${DELIVER_BUDGET_MS} ms, might outrun the deadline` });
          break;
        }
        const { ok, answered, refused, error, fallback, capped } = await delivery().deliver({ session: note.session }, note.text, { source: GITHUB_SOURCE, kind: invocation.kind === 'job' ? 'deploy' : 'ci', fallback: note.fallback, run: runOf(config, switchOf(invocation, workflows) ?? ''), on: [...note.prs, ...(note.about ?? []), ...(note.tickets ?? [])], closing: note.closing, owns: note.owns ?? note.prs });
        // A note held at the ceiling is no fault (dispatch/cli.mjs), and stays owed to a later run.
        deliveries.push({ prs: note.prs, session: note.session, ok, answered, refused, error, fallback, ...(capped ? { capped } : {}) });
        // As dispatch/cli.mjs counts a fault: a refusal with no fallback is a gone session, told enough.
        if (ok || (refused && fallback?.outcome !== 'failed')) {
          now.told.push(...toldOf(note));
        } else if (tries(note.session) + 1 < WORKFLOW_SEND_TRIES) {
          now.failed.push(sessionId(note.session));
          untold += 1;
        } else {
          // Recorded too: a cursor another note holds must not try it again.
          now.failed.push(sessionId(note.session));
          deps.log('dispatch-workflow', { ...about, session: note.session, prs: note.prs, reason: `gave up after ${WORKFLOW_SEND_TRIES} turns' sends failed` });
        }
      }
      // After the sends: a turn that dies sending leaves the cursor, and
      // the next run tells its range again rather than not at all. So does
      // a triage session that started nothing: its suspects were never told.
      // A note left untold holds it, and the record says what the range has
      // had, so the next run sends only the rest.
      if (plan.advance !== null && triage?.outcome !== 'failed' && untold > 0) {
        try {
          if (pin !== null) await deps.state.table.advance(fireRepo(), workflow, label, pin);
          await deps.state.table.record(fireRepo(), workflow, label, from?.runId ?? null, now);
          cursor = { held: untold };
        } catch (error) {
          cursor = { error: messageOf(error) };
        }
        deps.log('dispatch-workflow', { ...about, cursor: 'error' in cursor ? `held, but what was delivered is unrecorded: ${cursor.error}` : `held: ${untold} note(s) untold` });
      } else if (plan.advance !== null && triage?.outcome !== 'failed') {
        try {
          cursor = { moved: await deps.state.table.advance(fireRepo(), workflow, label, plan.advance) };
        } catch (error) {
          cursor = { error: messageOf(error) };
        }
        deps.log('dispatch-workflow', { ...about, cursor: 'error' in cursor ? `not moved: ${cursor.error}` : cursor.moved ? `moved to run ${plan.advance.runId}` : `a cursor at or past run ${plan.advance.runId} stood` });
      }
    }
    return { kind: invocation.kind, reason, deliveries, triage, labels, cursor };
  }

  // A run dispatched on a branch, finished: the session that wrote the commit
  // it tested, or the newest live session holding the branch, hears it, with no
  // fallback (dispatch/branch-run.mjs). A `dispatch-branch-run` line says
  // whom, or why nobody.
  if (invocation.kind === 'branch-run') {
    /** @type {Array<{ prs: number[], session: string } & Omit<import('./deliveries.mjs').Delivery, 'sessionUrl' | 'dropped' | 'skipped' | 'relinked'>>} */
    const deliveries = [];
    /** @type {string | null} */
    let reason = null;
    const about = { name: invocation.name, runId: invocation.runId, branch: invocation.branch, conclusion: invocation.conclusion };
    const plan = await planBranchRun({ invocation, reader: await getReader(), onBranch: delivery().onBranch });
    reason = plan.reason;
    deps.log('dispatch-branch-run', { ...about, session: plan.session, reason });
    if (plan.session !== null && plan.text !== null) {
      const { ok, answered, refused, error, fallback, capped } = await delivery().deliver({ session: plan.session }, plan.text, { source: GITHUB_SOURCE, kind: 'branch-run' });
      deliveries.push({ prs: [], session: plan.session, ok, answered, refused, error, fallback, ...(capped ? { capped } : {}) });
    }
    return { kind: 'branch-run', reason, deliveries };
  }

  // A merge into the default branch: each open PR it left conflicted has its owner
  // session told, once per merge (dispatch/conflicts.mjs). Past the
  // time for a delivery, a PR is left unrecorded and the turn fails, as a workflow
  // turn's untold notes do.
  if (invocation.kind === 'conflicts') {
    /** @type {string | null} */
    let head = null;
    /** @type {import('./conflicts.mjs').Checked[]} */
    let checks = [];
    ({ head, checks } = await checkConflicts({
      invocation,
      reader: await getReader(),
      sleep: deps.time.sleep,
      record: (pr) => deps.state.table.recordConflict(fireRepo(), pr, invocation.sha),
      deliver: delivery().deliver,
      inTime: () => clockOf(deps).canStart(DELIVER_BUDGET_MS),
      prompts,
      auto: autoOf(configOf(fireRepo())),
      run: runOf(configOf(fireRepo()), 'conflicts'),
    }));
    for (const check of checks) deps.log('dispatch-conflicts', { merged: invocation.pr, sha: invocation.sha, head, ...check });
    return { kind: 'conflicts', head, checks };
  }

  // The PR review: one PR, the open PRs at one commit, or every open one, through the checklist. No
  // run but the CI workflow's at the PR's head holds a merge. Each run's transcript goes to the drop
  // box whatever it answered.
  if (invocation.kind === 'review') {
    /** @type {import('./review.mjs').Reviewed[]} */
    const reviews = [];
    const started = deps.time.now();
    const reader = await getReader();
    // Every PR reviewed is into the default branch, so a sweep reads its required checks once.
    /** @type {Map<string, Promise<string[]>>} */
    const required = new Map();
    /** @param {string} branch */
    const requiredChecks = (branch) => {
      let checks = required.get(branch);
      if (checks === undefined) required.set(branch, checks = reader.requiredChecks(branch));
      return checks;
    };
    const github = { ...reader, requiredChecks };
    const config = configOf(fireRepo());
    const { review, labels, workflows } = config;
    const trusted = reviewOf(config);
    // The schema holds a section wherever prReview is on, and the switch was checked.
    if (review === undefined) throw new Error(`${fireRepo()}'s ${CONFIG_PATH} has no prReview section with a prompt`);
    const base = await github.defaultBranch();
    // A fire naming the PR reviews it; one carrying a commit alone, from a
    // check run, a status or a run whose payload may list no PR, reviews
    // each open PR at that head as if named; one with neither, every open PR.
    const { pr, headSha } = invocation;
    const targets = pr !== undefined
      ? [{ number: pr, ...(headSha === undefined ? {} : { headSha }) }]
      : headSha !== undefined
        ? (await github.openPulls()).filter((p) => p.headSha === headSha).map((p) => ({ number: p.number, headSha, byCommit: true }))
        : (await github.openPulls()).filter((p) => !p.draft).map((p) => ({ number: p.number }));
    // What each PR's run spent, for its log line: a run that reports
    // nothing leaves the line without it.
    /** @type {Map<number, import('./checklist.mjs').Usage>} */
    const spent = new Map();
    const judge = cliJudge({
      skill: review.checklist,
      // The run's model and effort are the file's for the review (`runOf`, dispatch/repo-config.mjs).
      run: (request, pr) => budgeted(() => deps.cli.review({ ...request, ...runOf(config, 'prReview') }), `review #${pr}`),
      transcript: deps.cli.transcript,
      log: deps.log,
      spent: (pr, usage) => { spent.set(pr, usage); },
    });
    // Each new comment's owner hears it from this turn: its message goes
    // onto the lane as a `message` fire, which runs as a turn of its own,
    // so the send and any takeover have their own deadline however late in
    // a sweep the comment was posted. The relay sends the comment itself
    // to nobody. With prMessages off, nobody is told, as before.
    /** @type {import('./review.mjs').Tell} */
    const tell = async (n, comment, message) => {
      if (!turnsOn(config, 'prMessages')) return `${fireRepo()}'s ${CONFIG_PATH} does not turn prMessages on: no session is told`;
      if (deps.lane.enqueue === undefined) throw new Error(`this turn has no fire lane to queue #${n}'s message to its owner on`);
      await deps.lane.enqueue({ fire: { ...message, repo: fireRepo() }, reason: `the PR review commented on ${fireRepo()}#${n}: its message to the PR's owner` }, ownerMessageId(fireRepo(), n, comment, started));
      return "queued for the PR's owner";
    };
    // The owner's message writes the link of a session found on the head
    // branch into a body that names none (dispatch/deliveries.mjs). The
    // review writes it first and reads the body that results, so that
    // write's edit fire finds the verdict at the same head and body. With
    // prMessages off nobody is told, so nothing is written. A lookup that
    // fails leaves the body as it stands: the message's turn looks again.
    /** @param {number} n */
    const name = async (n) => {
      try {
        return await delivery().nameFromBranch(n);
      } catch (error) {
        deps.log('dispatch-review-owner', { level: 'warn', pr: n, error: messageOf(error), reason: 'the body is reviewed as it stands, and the owner\'s message looks the session up again' });
        return null;
      }
    };
    for (const [i, target] of targets.entries()) {
      // With no time for a whole review, none starts: each PR left gets a
      // `failure` check, through the review's usual skips, so a ruleset
      // requiring `governor` does not wait on one that never comes. With
      // no time for a check either, nothing more is written.
      const leftMs = clockOf(deps).left();
      if (leftMs < REVIEW_CHECK_MS) {
        deps.log('dispatch-review', { unreviewed: targets.slice(i).map((t) => t.number), reason: `out of time: another check, at up to ${REVIEW_CHECK_MS} ms, might outrun the deadline; each is reviewed on its next push or edit` });
        break;
      }
      const outOfTime = leftMs < LAUNCH_TIMEOUT_MS + REVIEW_CHECK_MS;
      const reviewed = await reviewPull({ ...target, reader: github, judge, sleep: deps.time.sleep, review, labels, base, started: deps.state.table.startedSession, verdicts: { read: (n) => deps.state.table.verdict(fireRepo(), n), record: (n, read, verdict) => deps.state.table.recordVerdict(fireRepo(), n, read, verdict) }, trusted, outOfTime, tell, ...(turnsOn(config, 'prMessages') ? { name } : {}), ...(workflows.ci === undefined || !review.waitForCi ? {} : { ci: workflows.ci }) });
      const usage = spent.get(reviewed.pr);
      // An owner's message the lane refused warns while a later review
      // turn will try it again, and is an error on its last try, which
      // fails the turn and drops it.
      const level = reviewed.untold !== undefined ? 'error' : reviewed.owed !== undefined ? 'warn' : undefined;
      deps.log('dispatch-review', { ...(level === undefined ? {} : { level }), ...reviewed, ...(usage === undefined ? {} : { usage }) });
      reviews.push(reviewed);
    }
    return { kind: 'review', reviews };
  }

  // The issue reviews: each review the repo lists whose selector the
  // issue meets and whose marker its body has moved past, one `claude -p`
  // apiece with no tools (dispatch/issue-review.mjs).
  if (invocation.kind === 'issueReview') {
    /** @type {{ reviews: import('./issue-review.mjs').Reviewed[], skipped?: string }} */
    let reviewed;
    reviewed = await reviewIssue({
      repo: fireRepo(),
      issue: invocation.issue,
      reader: await getReader(),
      config: configOf(fireRepo()),
      run: (request, label) => budgeted(() => deps.cli.review(request), label),
      transcript: deps.cli.transcript,
      log: deps.log,
      tell: tellerFor({ readerFor: () => getReader(), configOf, delivery: () => delivery(), log: deps.log }, fireRepo(), GITHUB_SOURCE),
    });
    return { kind: 'issueReview', issue: invocation.issue, ...reviewed };
  }

  // A close: one `unblocked` fire for each open ticket the issue blocked,
  // in whichever repo, for that repo's own turn (dispatch/unblocked.mjs).
  // It starts nothing, so DispatchCap does not hold it, and calls GitHub
  // only under the closed issue's repo. No failed turn is tried again
  // (dispatch/lane.mjs), so a fire the lane refuses is logged at
  // error by its ticket, the rest still go, and the turn exits 1.
  if (invocation.kind === 'schedule' && invocation.freed !== undefined) {
    const freed = invocation.freed;
    const reader = await getReader();
    const rows = await reader.blocking(freed);
    if (!rows.some((r) => r.state === 'open' && ownerListed(deps.github.owners, r.repo.split('/')[0] ?? ''))) {
      deps.log('dispatch-unblocked', { repo: fireRepo(), closed: freed, queued: [], reason: `#${freed} blocked no open ticket in a listed owner's repo` });
      return { kind: invocation.kind, freed, queued: [], passedOver: [] };
    }
    const { title, reason, pr, closedAt } = await reader.closure(freed);
    const config = configOf(fireRepo());
    const { queue, skipped } = closingFires({
      closed: { repo: fireRepo(), number: freed, title, ...(reason === null ? {} : { reason }), ...(closedAt === undefined ? {} : { closedAt }) },
      pr,
      rows,
      owners: deps.github.owners,
      ownOff: !turnsOn(config, 'pickup') && !turnsOn(config, 'unblocked'),
    });
    const enqueue = deps.lane.enqueue;
    if (queue.length > 0 && enqueue === undefined) throw new Error(`#${freed} blocked open tickets, and this turn has no fire lane to queue them on`);
    /** @type {string[]} */
    const queued = [];
    /** @type {Array<{ repo: string, error: string }>} */
    const unqueued = [];
    for (const { fire, dedupId } of queue) {
      const ticket = `${fire.repo}#${fire.issue}`;
      try {
        await /** @type {NonNullable<LaneDeps['enqueue']>} */ (enqueue)({ fire, reason: `${fireRepo()}#${freed} closed, which blocked ${ticket}` }, dedupId);
        queued.push(ticket);
      } catch (error) {
        deps.log('dispatch-unblocked-unqueued', { level: 'error', repo: fireRepo(), closed: freed, ticket, error: messageOf(error), reason: 'its fire is lost: the ticket waits for its repo\'s sweep, or a fire by hand' });
        unqueued.push({ repo: fireRepo(), error: `unblocked fire for ${ticket} not queued: ${messageOf(error)}` });
      }
    }
    deps.log('dispatch-unblocked', { repo: fireRepo(), closed: freed, reason, pr: pr?.number ?? null, queued, passedOver: skipped });
    return { kind: invocation.kind, freed, queued, passedOver: skipped, ...(unqueued.length === 0 ? {} : { unread: unqueued }) };
  }

  /** @type {TurnContext} */
  const ctx = {
    readerFor,
    configOf,
    served,
    bare,
    prompts,
    delivery,
    state: deps.state.table,
    start,
    ...lastRun(deps, login),
    stopped: sessionStopped(deps, login),
    claims: deps.task.claims ?? new Set(),
    beats,
    now: deps.time.now,
    log: deps.log,
    sleep: deps.time.sleep,
    cap: deps.limits.cap,
    findAuthor,
    findEditor,
    findCloser,
  };
  /** The plan a kind's planner returned. @type {Plan | undefined} */
  let planned;
  if (invocation.kind === 'schedule') {
    planned = await planSweep(invocation, ctx);
  } else if (invocation.kind === 'hook') {
    planned = await planHook(invocation, ctx);
  } else if (invocation.kind === 'periodics') {
    planned = await planPeriodics(invocation, ctx);
  } else if (invocation.kind === 'unblocked') {
    planned = await planUnblocked(invocation, ctx);
  } else if (invocation.kind === 'ticket') {
    planned = await planTicket(invocation, ctx);
  } else if (invocation.kind === 'closingPr') {
    planned = await planClosingPr(invocation, ctx);
  } else if (invocation.kind === 'offer') {
    planned = await planOffer(invocation, ctx);
  } else if (invocation.kind === 'prEdit') {
    planned = await planPrEdit(invocation, ctx, { closing: planClosingPr });
  } else if (invocation.kind === 'author') {
    planned = await planAuthor(invocation, ctx);
  } else if (invocation.kind === 'dispatch') {
    planned = await planDispatch(invocation, ctx);
  }
  if (planned !== undefined && 'answer' in planned) return planned.answer;
  // The plan's launches: claims, the clock, markers and releases.
  const ran = await launchPlan(planned ?? { launches: [], unread: [] }, ctx, clockOf(deps));
  const failed = planned?.unread ?? [];
  /** @type {Dispatched[]} */
  const dispatched = ran.map(({ repo, issue, outcome, sessionUrl }) => ({ repo, issue, outcome, sessionUrl }));
  return { kind: invocation.kind, heartbeat: false, ...planned?.result, dispatched, ...(failed.length === 0 ? {} : { unread: failed }) };
};

// ── The real I/O ────────────────────────────────────────────────────────────

export { LAUNCH_TIMEOUT_MS } from './clock.mjs';

/**
 * One message send's own limit (`claude -p --cloud <session>`): a send
 * that has not answered by then is stopped and counts as failed, so one
 * hung send cannot hold up the messages queued after it.
 */
export const MESSAGE_TIMEOUT_MS = 2 * 60 * 1000;

/**
 * One delivery's budget: its send and a fallback launch together. A
 * quick send leaves the launch its full budget; a slow one cuts
 * it short, and a launch cut short is a thrown turn with the login stored.
 */
export const DELIVER_BUDGET_MS = DELIVER_LAUNCHES * LAUNCH_TIMEOUT_MS;

/**
 * @typedef {{ label: string | null, tickets: Array<{ ticket: number, prs: number[] }>, reason: string | null, range: import('./coverage.mjs').Range | null }} LabelPlan
 */

/**
 * The label a shipping job that succeeded on main adds, and the tickets it
 * adds it to, or why none, read off what the job covers
 * (dispatch/coverage.mjs): each ticket a merged PR its paths pick closes,
 * as GitHub reads the PR body (a `Closes #N` at the top or in prose). A run
 * fire names no label: a run earns none, its shipping jobs do. Labels are
 * only added; nothing is backfilled.
 *
 * @param {import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire} invocation
 * @param {import('./coverage.mjs').Coverage} coverage
 * @returns {LabelPlan}
 */
export const ticketsOf = (invocation, coverage) => {
  if (invocation.kind !== 'job') return { label: null, tickets: [], reason: `${invocation.name} run ${invocation.runId} ended ${invocation.conclusion}: a run earns no label, its shipping jobs do`, range: null };
  const { workflow: name, runId, label } = invocation;
  const { range } = coverage;
  if (coverage.reason !== null || range === null) return { label, tickets: [], reason: coverage.reason, range };
  // A label needs a merge to close a ticket.
  if (coverage.merges.length === 0) return { label, tickets: [], reason: `${name} run ${runId} shipped no merge since run ${range.baseline.id}`, range };
  /** @type {Map<number, number[]>} */
  const tickets = new Map();
  for (const pr of coverage.picked) {
    for (const ticket of coverage.closes.get(pr.number) ?? []) tickets.set(ticket, [...(tickets.get(ticket) ?? []), pr.number]);
  }
  return {
    label,
    tickets: [...tickets].map(([ticket, prs]) => ({ ticket, prs })),
    reason: tickets.size === 0 ? `${name} run ${runId}: no merge it shipped closes a ticket its paths pick` : null,
    range,
  };
};

/**
 * The tickets a shipping job on main shipped get the label its name carries
 * ({@link ticketsOf}). A `dispatch-labels` line says what was added, or why
 * nothing was. A write that failed is kept, not thrown: the job's messages
 * are still to send, and the turn's exit code reports it
 * (dispatch/cli.mjs).
 *
 * @param {import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire} invocation
 * @param {Reader} reader
 * @param {import('./coverage.mjs').Coverage} coverage
 * @param {{ log: (event: string, context?: Record<string, unknown>) => void }} deps
 * @param {Record<string, unknown>} about
 * @returns {Promise<{ label: string, added: number[], failed: Array<{ ticket: number, error: string }>, commented: Commented[] } | null>}
 *   `commented`: each ticket the turn commented on, as read before its label.
 */
const labelTickets = async (invocation, reader, coverage, deps, about) => {
  const plan = ticketsOf(invocation, coverage);
  if (plan.label === null || plan.tickets.length === 0) {
    if (invocation.kind === 'job') deps.log('dispatch-labels', { ...about, label: plan.label, ...(plan.range ?? {}), reason: plan.reason });
    return null;
  }
  const target = deployedTarget(plan.label);
  // The one comment each newly labelled ticket gets; a label that names no
  // target, or a run, gets none.
  const note = target !== null && invocation.kind === 'job' ? deployedComment({ target, workflow: invocation.workflow, url: invocation.url, commit: invocation.commit }) : null;
  const added = [];
  /** @type {Commented[]} */
  const commented = [];
  const failed = [];
  for (const { ticket, prs } of plan.tickets) {
    // Whether the ticket had the label before this turn: one that did was
    // told already, by the turn that added it.
    /** @type {boolean | null} */
    let had = null;
    /** @type {import('../scripts/lib/github-app.mjs').TicketRow | null} */
    let row = null;
    if (note !== null) {
      try {
        row = await reader.ticket(ticket);
        had = row.labels.includes(plan.label);
      } catch (error) {
        failed.push({ ticket, error: messageOf(error) });
        deps.log('dispatch-labels', { ...about, label: plan.label, ticket, prs, error: `could not read its labels, so no comment: ${messageOf(error)}` });
      }
    }
    try {
      await reader.addLabels(ticket, [plan.label]);
      added.push(ticket);
    } catch (error) {
      failed.push({ ticket, error: messageOf(error) });
      deps.log('dispatch-labels', { ...about, label: plan.label, ticket, prs, error: messageOf(error) });
      continue;
    }
    if (had !== false || note === null || row === null) continue;
    try {
      await reader.comment(ticket, note);
      commented.push({ ticket, prs, row });
    } catch (error) {
      failed.push({ ticket, error: messageOf(error) });
      deps.log('dispatch-labels', { ...about, label: plan.label, ticket, prs, error: `comment refused: ${messageOf(error)}` });
    }
  }
  deps.log('dispatch-labels', { ...about, label: plan.label, ...plan.range, added, commented: commented.map((c) => c.ticket) });
  return { label: plan.label, added, failed, commented };
};

/**
 * @typedef {{ ticket: number, prs: number[], row: import('../scripts/lib/github-app.mjs').TicketRow }} Commented
 *   A ticket a shipping job commented on, the PRs it shipped that close it,
 *   and the ticket as read before the turn labelled it.
 */

/**
 * The roles of each ticket a green deploy owes its news (`tickets`), found
 * as every path finds a ticket's roles (`rolesOf`, dispatch/roles.mjs): the
 * spec owner its body names, read under the repo's `trust.relay` with a
 * ticket governor's App filed let in as the receiver lets it in, and on a
 * claimed ticket each builder the one lookup finds. Each ticket is looked up once a turn. A ticket
 * the turn commented on is read as it was before its label; any other is
 * read again. A read that fails names nobody: it is returned as failed, so
 * the turn holds its cursor and the next turn looks again.
 *
 * @param {number[]} tickets
 * @param {{ invocation: import('./webhook/fire.mjs').WorkflowFire | import('./webhook/fire.mjs').JobFire, repo: string, coverage: import('./coverage.mjs').Coverage, commented: Commented[], reader: Reader, config: import('./repo-config.mjs').RepoConfig, ownerOf: (pr: number) => Promise<{ session: string | null }> }} ctx
 * @returns {Promise<{ found: import('./workflow.mjs').ShippedTicket[], failed: Array<{ ticket: number, error: string }>, skipped: number[] }>}
 *   `skipped`: each ticket no PR of the range closes, which names nobody.
 */
const shippedRolesOf = async (tickets, { invocation, repo, coverage, commented, reader, config, ownerOf }) => {
  /** @type {import('./workflow.mjs').ShippedTicket[]} */
  const found = [];
  /** @type {Array<{ ticket: number, error: string }>} */
  const failed = [];
  /** @type {number[]} */
  const skipped = [];
  if (tickets.length === 0) return { found, failed, skipped };
  const relay = relayOf(config);
  const { claim } = config.labels;
  const shipped = new Map(ticketsOf(invocation, coverage).tickets.map((t) => [t.ticket, t.prs]));
  for (const ticket of tickets) {
    const prs = shipped.get(ticket) ?? commented.find((c) => c.ticket === ticket)?.prs ?? [];
    if (prs.length === 0) {
      skipped.push(ticket);
      continue;
    }
    try {
      const row = commented.find((c) => c.ticket === ticket)?.row ?? await reader.ticket(ticket);
      const roles = await rolesOf({ issue: ticket, relay, claim, ticket: row, reader, ownerOf });
      found.push({ ticket, title: row.title, url: `https://github.com/${repo}/issues/${ticket}`, repo, prs, roles });
    } catch (error) {
      failed.push({ ticket, error: messageOf(error) });
    }
  }
  return { found, failed, skipped };
};

/**
 * How many turns may fail to send one session a range's news before the
 * range gives up on it and the cursor moves past: a session that
 * answers 5xx every time otherwise holds the cursor for good.
 */
export const WORKFLOW_SEND_TRIES = 3;


/**
 * What one PR's `governor` check may take besides a model run: the
 * mergeable reads, the upload and the check, a few calls with no limit of
 * their own. A review starts only while the turn's clock has a model run at
 * the launch budget and this left; a check on a PR the turn has no time to
 * review, only while it has this left.
 */
export const REVIEW_CHECK_MS = 4 * 60 * 1000;
