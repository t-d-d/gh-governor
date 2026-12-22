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
 * or a notice to its spec owner (dispatch/unblocked.mjs).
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
import { TokenRefused, turnLogin } from './turn-login.mjs';
import { deployTargets } from './merge-notice.mjs';
import { LAUNCH_TIMEOUT_MS, OutOfTime, turnClock } from './clock.mjs';
import { ARCHIVE_TIMEOUT_MS, SIGNOFF_PAGES, TRUSTED_DEVICE, awaitReplies, heldMessage, sweepSignoffs } from '../scripts/lib/session-signoff.mjs';
import { branchFinder, sessionRecord, sessionRow, sessionRows } from '../scripts/lib/session-branch.mjs';
import { STOPPED_EVENT, releaseStopped, stoppedOf } from './stopped.mjs';
import { waitPrompt } from './waits.mjs';
import { tellerFor } from './told.mjs';
import { hookFor, planHook } from './hooks.mjs';
import { planDispatch } from './dispatch-fire.mjs';
import { planUnblocked } from './unblocked-fire.mjs';
import { planClosingPr, planTicket } from './ticket-fire.mjs';
import { planOffer } from './offer.mjs';
import { planPrEdit } from './take.mjs';
import { searchEditor } from './editor.mjs';
import { planSweep } from './sweep.mjs';
import { planPeriodics } from './periodics-fire.mjs';
import { fireRepoOf, repoServed, servedRepos } from './repos.mjs';
import { filteredMeasures, limitedMeasures } from './periodics.mjs';
import { CONFIG_PATH, SWITCHES, runOf, switchesOf, turnsOn } from './repo-config.mjs';
import { handleWorkflow, workflowFaults } from './workflow-fire.mjs';
import { handleMessage, messageFaults } from './message-fire.mjs';
import { launchFaults, sendFaults } from './faults.mjs';
import { planBranchRun } from './branch-run.mjs';
import { checkConflicts } from './conflicts.mjs';
import { closingFires } from './unblocked.mjs';
import { cliJudge } from './checklist.mjs';
import { ownerMessageId, reviewPull } from './review.mjs';
import { reviewIssue, reviewLabelsOf } from './issue-review.mjs';
import { sessionId } from './webhook/subscribe.mjs';
import { DELIVER_BUDGET_MS, GITHUB_SOURCE, SESSION_STARTED, countAgainst, deliveries as turnDeliveries, readSend, sendRefused } from './deliveries.mjs';
import { HOOK_PER_HOUR, ownerListed, parseFire } from './webhook/fire.mjs';
import { SIGN_POSTS, ownLink } from './session-lines.mjs';
import { SESSION_RULES, blockIn, rulesFile } from './session-rules.mjs';
import { messageOf } from '../scripts/lib/error-message.mjs';
import { cliResult } from './cli-answer.mjs';
import { CONTINUE_TEXT, LOGIN_CONTINUE, LOGIN_PAUSED, LOGIN_PAUSED_WEEKLY, pauseFrom, pausedReason, stands } from './login-pause.mjs';
import { LOGIN_WAKE, wakeAt } from './wake.mjs';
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
 *   updateIssue: (n: number, change: { body: string }, options?: { resend?: boolean }) => Promise<void>,
 *   openPulls: () => Promise<import('../scripts/lib/github-app.mjs').OpenPullRow[]>,
 *   branchHead: (branch: string) => Promise<string>,
 *   openNaming: (session: string, relay: readonly string[], options?: { claim?: string, holding?: readonly string[] }) => Promise<OpenRow[]>,
 *   openClosing: (n: number) => Promise<Array<{ number: number, title: string, html_url: string }>>,
 *   openClaimed: (claim: string) => Promise<Array<{ number: number, title: string, labels: string[] }>>,
 *   commit: (sha: string) => Promise<{ sha: string, message: string, parents?: string[] }>,
 *   addLabels: (n: number, labels: string[], options?: { resend?: boolean }) => Promise<void>,
 *   removeLabel: (n: number, label: string) => Promise<void>,
 *   labelRemovals: (n: number) => Promise<Array<{ label: string, at: string, ours: boolean }>>,
 *   labelAdds: (n: number) => Promise<Array<{ label: string, at: string, actor: string, ours?: boolean }>>,
 *   repoOwnerType: () => Promise<string>,
 *   outsideCollaborators: () => Promise<string[]>,
 *   permissionOf: (login: string) => Promise<string>,
 *   ensureLabel: (name: string, description?: string) => Promise<void>,
 *   defaultBranch: () => Promise<string>,
 *   mergedSince: (base: string, since: string) => Promise<import('./periodics.mjs').Counted[]>,
 *   issuesOpenedSince: (since: string, by?: readonly string[]) => Promise<import('./periodics.mjs').Counted[]>,
 *   issuesClosedSince: (since: string, by?: readonly string[]) => Promise<import('./periodics.mjs').Counted[]>,
 *   pullsOpenedSince: (since: string, by?: readonly string[]) => Promise<import('./periodics.mjs').Counted[]>,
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
 *   environmentAliases: () => Promise<string>,
 * }} ParameterDeps
 *   What the operator writes by hand in Parameter Store, beyond the
 *   secrets. `environmentAliases`: the text of `/governor/environment-aliases`
 *   (scripts/lib/environment-aliases.mjs), empty where the operator wrote
 *   none; a read that fails throws.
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
 *   wake?: import('./wake.mjs').Wake | undefined,
 * }} LaneDeps
 *   `fires`: the fire lane (`sqsFires`, dispatch/real-deps.mjs); without
 *   it, a turn never waits for replies. `enqueue`: a fire onto that lane,
 *   deduplicated by the id given (`sqsEnqueue`): a close's `unblocked`
 *   fires. Without it, a close that blocked an open ticket fails. `wake`:
 *   one schedule fire at a set time, replacing any earlier one
 *   (`schedulerWake`, dispatch/wake.mjs), for the login's reset. Without
 *   it, the hourly fire alone ends a pause.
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
 *   parameters: ParameterDeps,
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
 * @typedef {RepoGithub & { fresh: () => Promise<Reader> }} TurnGithub
 *   One repo's GitHub for the turn ({@link githubFor}).
 *
 * @typedef {Omit<Deps, 'github'> & { github: Omit<GithubDeps, 'repo'> & { repo: (repo: string) => TurnGithub }, clock: import('./clock.mjs').Clock }} TurnDeps
 *   The deps with each repo's GitHub asked for once a turn, and the turn's
 *   clock, which {@link run} starts.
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
 * Each repo's GitHub, asked of `github` once a turn, its token minted once
 * and its reader made once: the turn's reads and writes in a repo go
 * through the one reader. `fresh` makes another reader under the same
 * token, for work that must not see what the turn's reader already read:
 * a reader keeps the repo's open list from its first read
 * (scripts/lib/github-app.mjs), and the sign-off sweep runs after the
 * replies wait, by when a session may have opened a PR.
 *
 * @param {GithubDeps} github
 * @returns {(repo: string) => TurnGithub}
 */
export const githubFor = (github) => {
  /** @type {Map<string, TurnGithub>} */
  const repos = new Map();
  return (repo) => {
    let held = repos.get(repo);
    if (held === undefined) {
      const own = github.repo(repo);
      /** @type {Promise<string> | null} */
      let token = null;
      /** @type {Promise<Reader> | null} */
      let reader = null;
      repos.set(repo, held = { token: () => (token ??= own.token()), reader: () => (reader ??= own.reader()), fresh: () => own.reader(), configFile: own.configFile });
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
 * open row holds the ask, as before. `rules` says the switch is on, so a
 * local session's own-link line names rule 1 (`ownLink`).
 *
 * @param {import('./repo-config.mjs').RepoConfig} config
 * @returns {{ holding?: string[], rules?: true }}
 */
const holdingOf = (config) => (turnsOn(config, 'sessionRules')
  ? { holding: [...config.labels.ready, config.labels.claim].filter((label) => label !== ''), rules: true }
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
      if (!(error instanceof TokenRefused)) refreshFailed = error;
      throw error;
    }
    return deps.anthropic.environments(token, await login.organization());
  })());
  /** The operator's environment aliases, read at most once a turn, and only for a file giving an alias. @type {Promise<string> | null} */
  let aliasesRead = null;
  const environmentAliases = () => (aliasesRead ??= deps.parameters.environmentAliases());
  const reads = { owners: deps.github.owners, token: tokenFor, config: (/** @type {string} */ repo, /** @type {string} */ _token, /** @type {string | undefined} */ path) => deps.github.repo(repo).configFile(path), environments, environmentAliases, log: deps.log };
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
  /** The fire the turn runs: another, where the kind's entry puts one in its place (a `prEdit` fire's closing check). @type {import('./webhook/fire.mjs').Fire} */
  let fire = invocation;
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
    // The first switch a fire needs that the file does not turn on: a
    // `prEdit` fire needs two (switchesOf).
    const offFor = (/** @type {import('./webhook/fire.mjs').Fire} */ needs) => switchesOf(needs, one.config.workflows).find((needed) => !turnsOn(one.config, needed)) ?? null;
    fire = kindOf(invocation).instead?.(invocation, offFor) ?? invocation;
    // The kind's own admission (FIRE_KINDS), or its switches alone. An
    // unblocked fire's switch is its ticket's state's (dispatch/unblocked.mjs):
    // with both off, no row acts, and its turn refuses (dispatch/unblocked-fire.mjs).
    const own = kindOf(fire);
    const admitted = own.admit === undefined ? switchedOff({ repo, config: one.config, off: offFor(fire), kind: invocation.kind }) : own.admit(fire, { repo, config: one.config, off: offFor(fire), kind: invocation.kind });
    if (admitted !== null) {
      deps.log(admitted.event, { ...admitted.context, reason: admitted.refusal });
      if (admitted.ends === true) return { kind: invocation.kind, refusal: admitted.refusal, signoffs: null, ...(unread.length === 0 ? {} : { unread }) };
      refusal = admitted.refusal;
    }
    served = [one];
  }
  // The login's pause, read only for a kind it holds (`pauses`): a turn
  // that only relays or calls GitHub goes on whatever it says.
  /** @type {Paused} */
  const paused = { holding: refusal === null && kindOf(fire).pauses === true ? await pauseFor(deps, bare) : null };
  /** The sessions this turn messaged, and when: a result from before is not the reply. @type {Map<string, number>} */
  const woken = new Map();
  /** One read of the sessions list a turn, per token. @type {Map<string, import('../scripts/lib/session-branch.mjs').FindOnBranch>} */
  const finders = new Map();
  /** @type {(token: string) => import('../scripts/lib/session-branch.mjs').FindOnBranch} */
  const finder = (token) => {
    let find = finders.get(token);
    // Only a fire naming its repo looks a session up by its branch.
    if (repo === undefined) throw new Error('the bare schedule fire names no repo to find a session in');
    if (find === undefined) {
      finders.set(token, find = branchFinder({
        list: (after) => deps.anthropic.sessions.list(token, after),
        get: async (id) => sessionRecord(await deps.anthropic.sessions.get(id, token)),
        // A session whose events the login may not read raised nothing
        // governor can see; any other refusal fails the lookup.
        events: async (id, cursor) => {
          try {
            return await deps.anthropic.sessions.events(id, token, cursor);
          } catch (error) {
            if (!TRUSTED_DEVICE.test(messageOf(error))) throw error;
            deps.log('dispatch-raised', { level: 'info', session: id, skipped: 'its events read was refused for a trusted device, so it is not looked at as the PR\'s owner' });
            return null;
          }
        },
      }, repo, { log: deps.log }));
    }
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
    turned = await turnFor(fire, {
      ...deps,
      cli: {
        ...deps.cli,
        secret,
        review: pausedReview(deps, paused, children.review),
        // The launcher in place of the CLI, so nothing below starts a session past it.
        launch: launches.start,
        message: async (message, limits) => {
          const session = sessionId(message.session);
          if (!woken.has(session)) woken.set(session, deps.time.now());
          const sent = await sendLimited(message, limits?.until);
          // A refused session, archived or kept for trusted devices, cannot
          // reply: neither wait for it nor defer it.
          // A resend counts too: the first send may have blipped.
          if (sendRefused(sent)) woken.delete(session);
          return sent;
        },
      },
    }, finder, { served, bare, refusal, repo, beats: turnBeats, start: launches.start, budgeted, reach, login, paused: paused.holding === null ? null : pausedReason(paused.holding) });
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
  // Both under the turn's login, which refreshes an expired token once a turn.
  const sweepToken = () => login.token('sweep the sessions for sign-offs');
  if (signing.length > 0) await awaitReplies({ fires: deps.lane.fires, woken, token: sweepToken, clock: clockOf(deps), now: deps.time.now, sleep: deps.time.sleep, log: deps.log, events });
  const signoffs = await sweepSignoffs({
    archive: deps.anthropic.archive,
    token: sweepToken,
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
  // A session the login's usage limit stopped sets the pause until its
  // reset, and the hourly fire after the reset sends it `continue`.
  if (signoffs.limited.length > 0) await afterLimits(deps, paused, signoffs.limited, bare, sendLimited);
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
 * @typedef {{ holding: import('./login-pause.mjs').Pause | null }} Paused
 *   The login's pause where it holds this turn, or null. A review the
 *   limit stops mid-turn sets it, so the turn's later reviews do not run.
 */

/**
 * The login's pause as it holds this turn (dispatch/login-pause.mjs), or
 * null. A missing item is no pause; a read that fails refuses the turn,
 * never reads as none. The hourly fire (`bare`) clears a pause whose reset
 * governor could not read, so it ends there: a clear that fails is logged
 * at error, and that pause lapses within the hour by itself. It also sets
 * again the wake for a pause whose reset governor read.
 *
 * @param {TurnDeps} deps
 * @param {boolean} bare
 * @returns {Promise<import('./login-pause.mjs').Pause | null>}
 */
const pauseFor = async (deps, bare) => {
  /** @type {import('./login-pause.mjs').Pause | null} */
  let read;
  try {
    read = await deps.state.table.loginPause();
  } catch (error) {
    throw new Error(`the login's pause could not be read, so the turn starts nothing and runs no review: ${messageOf(error)}`);
  }
  // The clock is read only for a pause: a turn with none reads nothing more.
  if (read === null) return null;
  const now = deps.time.now();
  if (bare && read.next && now < read.until) {
    try {
      const cleared = await deps.state.table.clearPause(read, now);
      deps.log(LOGIN_CONTINUE, { pause: cleared ? 'cleared' : 'moved by another turn', limit: read.limit, until: new Date(read.until).toISOString(), reason: 'the limit named no reset governor could read, so the hourly fire ends the pause' });
    } catch (error) {
      deps.log(LOGIN_CONTINUE, { level: 'error', pause: 'not cleared', limit: read.limit, until: new Date(read.until).toISOString(), error: messageOf(error), reason: 'other fires stay paused until its end, within the hour' });
    }
  }
  const holding = stands(read, now, bare) ? read : null;
  // The hourly fire sets the wake again, so one a turn could not set is
  // tried each hour until the reset. The same time again is no change.
  if (bare && holding !== null) await wakeFor(deps, holding);
  return holding;
};

/**
 * Puts the login's pause, and holds the rest of the turn by it where it
 * stands. One a later pause already outlasts is not written, and logs
 * nothing. A write that fails is logged at error: work starts again, and
 * the limit stops it again.
 *
 * @param {TurnDeps} deps
 * @param {Paused} paused
 * @param {import('./login-pause.mjs').Pause} pause
 * @param {number} at When the limit was met.
 * @param {Record<string, unknown>} about What set it, for the line.
 */
const notePause = async (deps, paused, pause, at, about) => {
  const event = pause.limit === 'weekly' ? LOGIN_PAUSED_WEEKLY : LOGIN_PAUSED;
  const line = { ...about, limit: pause.limit, until: new Date(pause.until).toISOString(), ...(pause.next ? { next: true } : {}) };
  if (stands(pause, deps.time.now(), false) && (paused.holding === null || paused.holding.until < pause.until)) paused.holding = pause;
  let written = false;
  try {
    written = await deps.state.table.recordPause(pause, { at, now: deps.time.now() });
    if (written) deps.log(event, { level: pause.limit === 'weekly' ? 'warn' : 'info', ...line, reason: pausedReason(pause) });
  } catch (error) {
    deps.log(event, { level: 'error', ...line, error: messageOf(error), reason: 'the pause could not be written: later fires start work, which the limit stops again' });
  }
  if (written) await wakeFor(deps, pause);
};

/**
 * Asks for a schedule fire just after the pause's reset
 * (dispatch/wake.mjs), for a pause the table took whose reset governor
 * read. A pause with no readable reset asks for none: the hourly fire ends
 * it. A wake that cannot be set is logged at warn and changes nothing else.
 *
 * @param {TurnDeps} deps
 * @param {import('./login-pause.mjs').Pause} pause
 */
const wakeFor = async (deps, pause) => {
  const wake = deps.lane.wake;
  if (wake === undefined || pause.next || pause.until <= deps.time.now()) return;
  const at = wakeAt(pause.until);
  const line = { limit: pause.limit, until: new Date(pause.until).toISOString(), at: new Date(at).toISOString() };
  try {
    deps.log(LOGIN_WAKE, { ...line, schedule: await wake(at) });
  } catch (error) {
    deps.log(LOGIN_WAKE, { level: 'warn', ...line, error: messageOf(error), reason: 'the wake could not be set: the hourly fire after the reset ends the pause' });
  }
};

/**
 * The turn's review runs under the login's pause: while it holds, a run
 * does not start and throws as the 5-hour limit does, so the review is
 * `limited` (dispatch/review.mjs, dispatch/issue-review.mjs). A run the
 * login's usage limit stopped, as its result line reads (`cliResult`,
 * dispatch/cli-answer.mjs), sets the pause until the reset its text names;
 * the review reads the same line for itself.
 *
 * @param {TurnDeps} deps
 * @param {Paused} paused
 * @param {CliDeps['review']} review
 * @returns {CliDeps['review']}
 */
const pausedReview = (deps, paused, review) => async (run) => {
  if (paused.holding !== null) throw Object.assign(new Error(`the review did not run: ${pausedReason(paused.holding)}`), { limit: 'session' });
  const ran = await review(run);
  try {
    cliResult(ran.output);
  } catch (error) {
    const limit = /** @type {{ limit?: unknown }} */ (error)?.limit;
    if (limit === 'session' || limit === 'weekly') {
      const at = deps.time.now();
      await notePause(deps, paused, pauseFrom({ limit, text: messageOf(error), at }), at, { from: 'review' });
    }
  }
  return ran;
};

/**
 * What the sweep found of sessions the login's usage limit stopped. One
 * whose reset is still to come sets the pause. The hourly fire (`bare`)
 * sends `continue` to each whose reset has passed, or whose text named
 * none governor could read, where governor started it and no pause still
 * holds the turn: a person's session
 * is theirs to continue. The send counts against the message ceiling, as
 * every message into a session does. A read of the session record that
 * fails sends nothing, logged at warn, and the next hourly fire tries
 * again.
 *
 * @param {TurnDeps} deps
 * @param {Paused} paused
 * @param {import('../scripts/lib/session-signoff.mjs').Limited[]} limited
 * @param {boolean} bare
 * @param {SendLimited} send
 */
const afterLimits = async (deps, paused, limited, bare, send) => {
  for (const met of limited) {
    const pause = pauseFrom(met);
    if (stands(pause, deps.time.now(), bare)) {
      await notePause(deps, paused, pause, met.at, { from: 'session', session: met.session });
      continue;
    }
    if (!bare) continue;
    // Another limit still standing holds every session: one continued now
    // would stop on it at once.
    if (paused.holding !== null && stands(paused.holding, deps.time.now(), bare)) {
      deps.log(LOGIN_CONTINUE, { session: met.session, continued: false, reason: pausedReason(paused.holding) });
      continue;
    }
    /** @type {boolean} */
    let started;
    try {
      started = await deps.state.table.startedSession(met.session);
    } catch (error) {
      deps.log(LOGIN_CONTINUE, { level: 'warn', session: met.session, continued: false, error: messageOf(error), reason: 'its session record could not be read: the next hourly fire tries again' });
      continue;
    }
    if (!started) {
      deps.log(LOGIN_CONTINUE, { session: met.session, continued: false, reason: 'a person started it: theirs to continue' });
      continue;
    }
    // Counted as every message into a session is, about no issue or PR.
    const capped = await countAgainst({ count: ({ subject, kind }) => deps.state.table.countMessage(met.session, subject, kind, deps.time.now(), deps.limits.messageCeiling), log: deps.log }, met.session, [], 'continue');
    if (capped !== null) {
      deps.log(LOGIN_CONTINUE, { session: met.session, continued: false, reason: capped });
      continue;
    }
    const sent = readSend(await send({ session: met.session, text: CONTINUE_TEXT }));
    deps.log(LOGIN_CONTINUE, { ...(sent.ok ? {} : { level: 'warn', error: sent.error }), session: met.session, continued: sent.ok, limit: met.limit });
  }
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
        // Read afresh: the sweep has just archived these sessions, after the replies wait.
        reader: await deps.github.repo(repo).fresh(),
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
 * It names each PR `owner/repo#n` where the session names more than one
 * served repo, and `#n` otherwise. It says governor will ask the session
 * to sign off only where governor started it. It puts the session's held record
 * first, only where none stands, and sends nothing where one did or the
 * put failed, so a session hears it once whatever it does next. The send ends by `until`, the sweep's own end,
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
  /** @type {Map<string, Promise<Reader>>} */
  const readers = new Map();
  /**
   * The sweep's own reader for a repo, made on its first use, under the
   * turn's token: a PR a session opened after the turn's own reader read
   * the open list still holds it.
   *
   * @param {string} repo The served repo's own spelling, so the turn's token for it is reused.
   */
  const readerOf = (repo) => {
    let reader = readers.get(repo);
    if (reader === undefined) readers.set(repo, reader = deps.github.repo(repo).fresh());
    return reader;
  };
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
    onHeld: async (session, prs, repos, { kind }) => {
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
      // A session that names more than one served repo hears each PR with
      // its repo, since a bare number reads as the repo it is working in.
      const qualified = new Set(repos.map((repo) => repo.toLowerCase())).size > 1;
      // A local session hears its own link, from the kind its row gives, as
      // every message to one ends (`ownLines`, dispatch/deliveries.mjs).
      const rules = repos.some((repo) => { const config = configIn(served, repo); return config !== undefined && turnsOn(config, 'sessionRules'); });
      const own = kind === 'bridge' ? `\n\n${ownLink(`https://claude.ai/code/${session}`, rules)}` : '';
      // Only a session governor started is ever asked to sign off
      // (dispatch/deliveries.mjs), so only it is told governor will ask. A
      // read that fails promises no ask.
      const started = await deps.state.table.startedSession(session).catch((error) => {
        deps.log(SESSION_STARTED, { level: 'warn', session, error: messageOf(error), outcome: 'held message sent with no promise of an ask' });
        return false;
      });
      const sent = readSend(await send({ session, text: `${heldMessage(prs, { deployMessages, qualified, started })}${own}` }, until));
      return sent.ok ? { told: true } : { told: false, error: sent.error };
    },
  };
};

/**
 * Why the file's `trust.relay` refuses a message fire, or null: the kinds
 * the receiver judged it by (`authors`) that `relay` does not list.
 *
 * @param {import('./webhook/fire.mjs').MessageFire | import('./webhook/fire.mjs').TicketFire | import('./webhook/fire.mjs').OfferFire | import('./webhook/fire.mjs').PrEditFire} fire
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

/** The longest a session kind read may take before its message goes without the own-link line. */
const KIND_READ_MS = 5000;

/**
 * A session's `environment_kind`, from its own record under the login's
 * token (`bridge` for a local session), or null where the record has none
 * or the API no longer has the session. The read is held to the turn's
 * clock, the delivery's `until` and KIND_READ_MS, though the token refresh
 * before it is not; a read past any of them rejects, and the delivery
 * sends without the line. A local session's message ends
 * with its own link, which nothing else tells it (`ownLines`,
 * dispatch/deliveries.mjs).
 *
 * @param {TurnDeps} deps
 * @param {import('./turn-login.mjs').TurnLogin} login
 * @returns {(session: string, until?: number) => Promise<string | null>}
 */
const sessionKind = (deps, login) => async (session, until) => {
  const id = /^session_([A-Za-z0-9]+)$/.exec(sessionId(session))?.[1];
  if (id === undefined) throw new Error(`the session a message goes to is not a session link: ${session}`);
  // The token first, outside the cap: the turn's one login refresh may run
  // here, on its own clock, and its time is not the read's.
  const token = await login.token('read the kind of session a message goes to');
  // The read on the turn's clock, by the delivery's `until` and capped:
  // the line is a footnote, and a slow API must not cost the message its
  // send or the turn its deadline.
  const record = /** @type {{ environment_kind?: unknown } | null | undefined} */ (sessionRecord(await clockOf(deps).within(() => deps.anthropic.sessions.get(`cse_${id}`, token), 'the session kind read', { maxMs: KIND_READ_MS, until })));
  return typeof record?.environment_kind === 'string' ? record.environment_kind : null;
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
 * What the planners of the fire kinds that start sessions read of the turn:
 * `turnFor` builds one from its closures and arguments, as part of the
 * {@link KindContext} every kind's handler in {@link FIRE_KINDS} is handed.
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
 *   paused?: string | null,
 *   enqueue: LaneDeps['enqueue'],
 *   findEditor: import('./editor.mjs').FindEditor,
 * }} TurnContext
 *   `readerFor`: a repo's reader, one a turn. `configOf`: a served repo's
 *   config. `prompts`: the fire's repo's, none for the bare schedule fire.
 *   `delivery`: whom a message reaches, and the send, in the fire's repo
 *   or the served repo named. `start`: the launcher's. `open`:
 *   whether a hook's last session is still open; `busy`: whether a
 *   periodic's is in the middle of a turn; both under the login's token,
 *   refreshed at most once a turn ({@link lastRun}). `claims`: the tickets the turn claimed that
 *   no marker covers yet ({@link Deps}). `beats`: where the bare fire adds
 *   its heartbeat lines, for `run` to write. `findEditor`: the search for
 *   who made a body edit on an issue in the fire's repo, its owner first
 *   (dispatch/editor.mjs). `paused`: why the login's pause holds the turn
 *   (dispatch/login-pause.mjs), its cap then 0; null or absent where it
 *   does not. `enqueue`: a fire onto the lane, if the turn has one.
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
 * @param {{ served: import('./repos.mjs').Served[], bare: boolean, refusal: string | null, repo: string | undefined, beats: RepoBeat[], start: import('./launcher.mjs').Launcher['start'], budgeted: import('./launcher.mjs').Budgeted, reach?: Reach, login: import('./turn-login.mjs').TurnLogin, paused: string | null }} scope
 *   `repo`: the fire's, none for the bare schedule fire. `beats`: where the
 *   bare fire adds what it changes in each repo's governor heartbeat block,
 *   for `run` to write, whether the turn returns or throws. `start`: the
 *   turn's launcher, through which every session it starts goes.
 *   `budgeted`: the turn's launch budget, which message sends and the PR
 *   review's model run share with the launcher. `reach`: where the turn
 *   puts the spec owner's teller for a served repo, for the release after
 *   the sign-off sweep. `login`: the turn's login (dispatch/turn-login.mjs),
 *   which restores, refreshes and stores it, so nothing here does.
 *   `paused`: why the login's pause holds the turn, or null: it starts
 *   nothing, as under a cap of 0, and says why in that reason.
 */
const turnFor = async (invocation, deps, finder, { served, bare, refusal, repo, beats, start, budgeted, reach, login, paused }) => {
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
   * The sessions API under the turn's login, which refreshes an expired
   * token once a turn. A token still expired after that, or a login missing
   * from disk or marked dead, throws, saying what the lookup was for.
   *
   * @param {string} asking What the lookup is for, for the error.
   */
  const sessionsFinder = async (asking) => finder(await login.token(`ask ${asking}`));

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
   * @param {Pick<import('./deliveries.mjs').DeliveryDeps, 'prompts' | 'signOff' | 'reader' | 'repo' | 'relay' | 'claim' | 'holding' | 'rules' | 'launch'>} own
   */
  const deliveriesOf = (own) => turnDeliveries({
    ...own,
    send: (message, until) => deps.cli.message(message, { until }),
    count: ({ session, subject, kind }) => deps.state.table.countMessage(session, subject, kind, deps.time.now(), deps.limits.messageCeiling),
    sessions: sessionsFinder,
    // A local session's message ends with its own link (`ownLines`).
    kindOf: sessionKind(deps, login),
    // Only a session governor started is asked to sign off.
    started: deps.state.table.startedSession,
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
    const token = await login.token('search the sessions for a body edit\'s editor');
    return {
      list: () => sessionRows((after) => deps.anthropic.sessions.list(token, after), { log: deps.log }),
      /** @param {string} id @param {string | undefined} [cursor] */
      events: (id, cursor) => deps.anthropic.sessions.events(id, token, cursor),
      repo: fireRepo(),
    };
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
   * A merge's deploys to come, by the repo's switches
   * (dispatch/merge-notice.mjs): null where none will come, so the merge is
   * closing and asks for the sign-off where nothing else holds it. That is
   * so with `deployMessages` off, and where it is on and governor reads no
   * deploy target a push to the branch the merge landed on starts. The
   * targets are read from the repo's workflows at the merge, or are null
   * where that read fails, logged at warn. A target whose push paths the
   * merged PR's changed files leave out is not named; where those files
   * cannot be read, logged at warn, the paths filter none out.
   *
   * @param {{ at: string, into?: string }} merge
   * @param {number | undefined} on
   * @returns {Promise<import('./message-text.mjs').Deploys | null>}
   */
  const deploysOf = async (merge, on) => {
    const config = configOf(/** @type {string} */ (repo));
    if (!turnsOn(config, 'deployMessages')) return null;
    /** @type {string[] | null} */
    let targets = null;
    /** @type {string[] | undefined} */
    let files;
    if (on !== undefined) {
      try {
        files = (await (await getReader()).pullFiles(on)).flatMap((f) => (f.previous === undefined ? [f.filename] : [f.filename, f.previous]));
      } catch (error) {
        deps.log('dispatch-merge-files', { level: 'warn', repo, on, error: messageOf(error) });
      }
    }
    try {
      targets = await deployTargets(await getReader(), merge.at, merge.into, files);
    } catch (error) {
      deps.log('dispatch-merge-targets', { level: 'warn', repo, on: on ?? null, error: messageOf(error) });
    }
    if (targets !== null && targets.length === 0) return null;
    return { deployedLabels: turnsOn(config, 'deployedLabels'), targets };
  };

  /** @type {KindContext} */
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
    // The login's pause starts nothing, as a cap of 0 does, and says why.
    cap: paused === null ? deps.limits.cap : 0,
    paused,
    findEditor,
    repo,
    fireRepo,
    reader: getReader,
    clock: clockOf(deps),
    budgeted,
    review: deps.cli.review,
    transcript: deps.cli.transcript,
    enqueue: deps.lane.enqueue,
    owners: deps.github.owners,
    deploysOf,
  };
  // The kind's own entry handles the fire, and says what in its result is a fault.
  const kind = kindOf(invocation);
  const result = /** @type {KindResult} */ (await kind.handle(invocation, ctx));
  const faults = kind.faults(result);
  return { ...result, ...(faults.length === 0 ? {} : { faults }) };
};

/**
 * A served repo's turn, as the kinds that start nothing read it: the
 * planners' {@link TurnContext}, and what the other handlers need besides.
 *
 * @typedef {TurnContext & {
 *   repo: string | undefined,
 *   fireRepo: () => string,
 *   reader: () => Promise<Reader>,
 *   clock: import('./clock.mjs').Clock,
 *   budgeted: import('./launcher.mjs').Budgeted,
 *   review: CliDeps['review'],
 *   transcript: CliDeps['transcript'],
 *   owners: readonly string[],
 *   deploysOf: (merge: { at: string, into?: string }, on: number | undefined) => Promise<import('./message-text.mjs').Deploys | null>,
 * }} KindContext
 *   `repo`: the fire's, none for the bare schedule fire. `fireRepo`: the
 *   fire's repo, which throws for the bare schedule fire. `reader`: the
 *   fire's repo's reader. `clock`: the turn's (dispatch/clock.mjs).
 *   `budgeted`: the turn's launch budget, which a model run shares with the
 *   launcher. `review` and `transcript`: the CLI's model run and the drop box
 *   for its transcript.
 *   `owners`: the stack's owner list. `deploysOf`: a merge's deploys to
 *   come, by the repo's switches.
 */

/**
 * A run dispatched on a branch, finished: the session that wrote the commit
 * it tested, or the newest live session holding the branch, hears it, with no
 * fallback (dispatch/branch-run.mjs). A `dispatch-branch-run` line says
 * whom, or why nobody.
 *
 * @param {import('./webhook/fire.mjs').BranchRunFire & { repo?: string }} invocation
 * @param {KindContext} ctx
 */
const handleBranchRun = async (invocation, ctx) => {
  /** @type {Array<{ prs: number[], session: string } & Omit<import('./deliveries.mjs').Delivery, 'sessionUrl' | 'dropped' | 'skipped' | 'relinked'>>} */
  const deliveries = [];
  /** @type {string | null} */
  let reason = null;
  const about = { name: invocation.name, runId: invocation.runId, branch: invocation.branch, conclusion: invocation.conclusion };
  const plan = await planBranchRun({ invocation, reader: await ctx.reader(), onBranch: ctx.delivery().onBranch });
  reason = plan.reason;
  ctx.log('dispatch-branch-run', { ...about, session: plan.session, reason });
  if (plan.session !== null && plan.text !== null) {
    const { ok, answered, refused, error, fallback, capped } = await ctx.delivery().deliver({ session: plan.session }, plan.text, { source: GITHUB_SOURCE, kind: 'branch-run' });
    deliveries.push({ prs: [], session: plan.session, ok, answered, refused, error, fallback, ...(capped ? { capped } : {}) });
  }
  return { kind: 'branch-run', reason, deliveries };
};

/**
 * A merge into the default branch: each open PR it left conflicted has its owner
 * session told, once per merge (dispatch/conflicts.mjs). Past the
 * time for a delivery, a PR is left unrecorded and the turn fails, as a workflow
 * turn's untold notes do.
 *
 * @param {import('./webhook/fire.mjs').ConflictsFire & { repo?: string }} invocation
 * @param {KindContext} ctx
 */
const handleConflicts = async (invocation, ctx) => {
  /** @type {string | null} */
  let head = null;
  /** @type {import('./conflicts.mjs').Checked[]} */
  let checks = [];
  ({ head, checks } = await checkConflicts({
    invocation,
    reader: await ctx.reader(),
    sleep: ctx.sleep,
    record: (pr) => ctx.state.recordConflict(ctx.fireRepo(), pr, invocation.sha),
    deliver: ctx.delivery().deliver,
    inTime: () => ctx.clock.canStart(DELIVER_BUDGET_MS),
    prompts: ctx.prompts,
    auto: autoOf(ctx.configOf(ctx.fireRepo())),
    run: runOf(ctx.configOf(ctx.fireRepo()), 'conflicts'),
  }));
  for (const check of checks) ctx.log('dispatch-conflicts', { merged: invocation.pr, sha: invocation.sha, head, ...check });
  return { kind: 'conflicts', head, checks };
};

/**
 * The PR review: one PR, the open PRs at one commit, or every open one, through the checklist. No
 * run but the CI workflow's at the PR's head holds a merge. Each run's transcript goes to the drop
 * box whatever it answered.
 *
 * @param {import('./webhook/fire.mjs').ReviewFire & { repo?: string }} invocation
 * @param {KindContext} ctx
 */
const handleReview = async (invocation, ctx) => {
  /** @type {import('./review.mjs').Reviewed[]} */
  const reviews = [];
  const started = ctx.now();
  const reader = await ctx.reader();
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
  const config = ctx.configOf(ctx.fireRepo());
  const { review, labels, workflows } = config;
  const trusted = reviewOf(config);
  // The schema holds a section wherever prReview is on, and the switch was checked.
  if (review === undefined) throw new Error(`${ctx.fireRepo()}'s ${CONFIG_PATH} has no prReview section with a prompt`);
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
    run: (request, pr) => ctx.budgeted(() => ctx.review({ ...request, ...runOf(config, 'prReview') }), `review #${pr}`),
    transcript: ctx.transcript,
    log: ctx.log,
    spent: (pr, usage) => { spent.set(pr, usage); },
  });
  // Each new comment's owner hears it from this turn, and so does the
  // owner of a comment edited in place at a new head or body that asks
  // for work or replaces an owed message: its message goes
  // onto the lane as a `message` fire, which runs as a turn of its own,
  // so the send and any takeover have their own deadline however late in
  // a sweep the comment was posted. The relay sends the comment itself
  // to nobody. With prMessages off, nobody is told, as before.
  /** @type {import('./review.mjs').Tell} */
  const tell = async (n, comment, message) => {
    if (!turnsOn(config, 'prMessages')) return `${ctx.fireRepo()}'s ${CONFIG_PATH} does not turn prMessages on: no session is told`;
    if (ctx.enqueue === undefined) throw new Error(`this turn has no fire lane to queue #${n}'s message to its owner on`);
    await ctx.enqueue({ fire: { ...message, repo: ctx.fireRepo() }, reason: `the PR review commented on ${ctx.fireRepo()}#${n}: its message to the PR's owner` }, ownerMessageId(ctx.fireRepo(), n, comment, started));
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
      return await ctx.delivery().nameFromBranch(n);
    } catch (error) {
      ctx.log('dispatch-review-owner', { level: 'warn', pr: n, error: messageOf(error), reason: 'the body is reviewed as it stands, and the owner\'s message looks the session up again' });
      return null;
    }
  };
  for (const [i, target] of targets.entries()) {
    // With no time for a whole review, none starts: each PR left gets a
    // `failure` check, through the review's usual skips, so a ruleset
    // requiring `governor` does not wait on one that never comes. With
    // no time for a check either, nothing more is written.
    const leftMs = ctx.clock.left();
    if (leftMs < REVIEW_CHECK_MS) {
      ctx.log('dispatch-review', { unreviewed: targets.slice(i).map((t) => t.number), reason: `out of time: another check, at up to ${REVIEW_CHECK_MS} ms, might outrun the deadline; each is reviewed on its next push or edit` });
      break;
    }
    const outOfTime = leftMs < LAUNCH_TIMEOUT_MS + REVIEW_CHECK_MS;
    const reviewed = await reviewPull({ ...target, reader: github, judge, sleep: ctx.sleep, review, labels, base, started: ctx.state.startedSession, verdicts: { read: (n) => ctx.state.verdict(ctx.fireRepo(), n), record: (n, read, verdict) => ctx.state.recordVerdict(ctx.fireRepo(), n, read, verdict) }, trusted, outOfTime, tell, ...(turnsOn(config, 'prMessages') ? { name } : {}), ...(workflows.ci === undefined || !review.waitForCi ? {} : { ci: workflows.ci }) });
    const usage = spent.get(reviewed.pr);
    // An owner's message the lane refused warns while a later review
    // turn will try it again, and is an error on its last try, which
    // fails the turn and drops it.
    const level = reviewed.untold !== undefined ? 'error' : reviewed.owed !== undefined ? 'warn' : undefined;
    ctx.log('dispatch-review', { ...(level === undefined ? {} : { level }), ...reviewed, ...(usage === undefined ? {} : { usage }) });
    reviews.push(reviewed);
  }
  return { kind: 'review', reviews };
};

/**
 * The issue reviews: each review the repo lists whose selector the
 * issue meets and whose marker its body has moved past, one `claude -p`
 * apiece with no tools (dispatch/issue-review.mjs).
 *
 * @param {import('./webhook/fire.mjs').IssueReviewFire & { repo?: string }} invocation
 * @param {KindContext} ctx
 */
const handleIssueReview = async (invocation, ctx) => {
  /** @type {{ reviews: import('./issue-review.mjs').Reviewed[], skipped?: string }} */
  let reviewed;
  reviewed = await reviewIssue({
    repo: ctx.fireRepo(),
    issue: invocation.issue,
    reader: await ctx.reader(),
    config: ctx.configOf(ctx.fireRepo()),
    run: (request, label) => ctx.budgeted(() => ctx.review(request), label),
    transcript: ctx.transcript,
    log: ctx.log,
    tell: tellerFor({ readerFor: () => ctx.reader(), configOf: ctx.configOf, delivery: () => ctx.delivery(), log: ctx.log }, ctx.fireRepo(), GITHUB_SOURCE),
  });
  return { kind: 'issueReview', issue: invocation.issue, ...reviewed };
};

/**
 * A close: one `unblocked` fire for each open ticket the issue blocked,
 * in whichever repo, for that repo's own turn (dispatch/unblocked.mjs).
 * A label added to the closed issue (`carried`) queues the same fires,
 * each carrying the label.
 * It starts nothing, so DispatchCap does not hold it, and calls GitHub
 * only under the closed issue's repo. No failed turn is tried again
 * (dispatch/lane.mjs), so a fire the lane refuses is logged at
 * error by its ticket, the rest still go, and the turn exits 1.
 *
 * @param {import('./webhook/fire.mjs').ScheduleFire & { freed: number } & { repo?: string }} invocation
 * @param {KindContext} ctx
 */
const handleFreed = async (invocation, ctx) => {
  const freed = invocation.freed;
  const reader = await ctx.reader();
  const rows = await reader.blocking(freed);
  if (!rows.some((r) => r.state === 'open' && ownerListed(ctx.owners, r.repo.split('/')[0] ?? ''))) {
    ctx.log('dispatch-unblocked', { repo: ctx.fireRepo(), closed: freed, queued: [], reason: `#${freed} blocked no open ticket in a listed owner's repo` });
    return { kind: invocation.kind, freed, queued: [], passedOver: [] };
  }
  const { title, reason, pr, closedAt } = await reader.closure(freed);
  const config = ctx.configOf(ctx.fireRepo());
  const { carried } = invocation;
  const { queue, skipped } = closingFires({
    closed: { repo: ctx.fireRepo(), number: freed, title, ...(reason === null ? {} : { reason }), ...(closedAt === undefined ? {} : { closedAt }) },
    pr,
    rows,
    owners: ctx.owners,
    ownOff: !turnsOn(config, 'pickup') && !turnsOn(config, 'unblocked'),
    carried,
  });
  const enqueue = ctx.enqueue;
  if (queue.length > 0 && enqueue === undefined) throw new Error(`#${freed} blocked open tickets, and this turn has no fire lane to queue them on`);
  /** @type {string[]} */
  const queued = [];
  /** @type {Array<{ repo: string, error: string }>} */
  const unqueued = [];
  for (const { fire, dedupId } of queue) {
    const ticket = `${fire.repo}#${fire.issue}`;
    try {
      await /** @type {NonNullable<LaneDeps['enqueue']>} */ (enqueue)({ fire, reason: carried === undefined ? `${ctx.fireRepo()}#${freed} closed, which blocked ${ticket}` : `${ctx.fireRepo()}#${freed}, which blocked ${ticket}, gained the label ${carried}` }, dedupId);
      queued.push(ticket);
    } catch (error) {
      ctx.log('dispatch-unblocked-unqueued', { level: 'error', repo: ctx.fireRepo(), closed: freed, ticket, error: messageOf(error), reason: 'its fire is lost: the ticket waits for its repo\'s sweep, or a fire by hand' });
      unqueued.push({ repo: ctx.fireRepo(), error: `unblocked fire for ${ticket} not queued: ${messageOf(error)}` });
    }
  }
  ctx.log('dispatch-unblocked', { repo: ctx.fireRepo(), closed: freed, reason, pr: pr?.number ?? null, ...(carried === undefined ? {} : { carried }), queued, passedOver: skipped });
  return { kind: invocation.kind, freed, queued, passedOver: skipped, ...(unqueued.length === 0 ? {} : { unread: unqueued }) };
};

/**
 * A planner's kind as a handler: the planner's plan, then its launches
 * through {@link launchPlan} (claims, the clock, markers and releases), or
 * the plan's own answer where the kind starts nothing.
 *
 * @template {import('./webhook/fire.mjs').Fire} F
 * @param {(fire: F, ctx: TurnContext) => Promise<Plan>} plan
 */
const planned = (plan) => async (/** @type {F} */ fire, /** @type {KindContext} */ ctx) => {
  const made = await plan(fire, ctx);
  if ('answer' in made) return made.answer;
  const ran = await launchPlan(made, ctx, ctx.clock);
  // Read after the launches: `started` and `done` may add to it.
  const failed = made.unread;
  /** @type {Dispatched[]} */
  const dispatched = ran.map(({ repo, issue, outcome, sessionUrl }) => ({ repo, issue, outcome, sessionUrl }));
  return { kind: fire.kind, heartbeat: false, ...made.result, dispatched, ...(failed.length === 0 ? {} : { unread: failed }) };
};

/**
 * @typedef {Awaited<ReturnType<(typeof FIRE_KINDS)[keyof typeof FIRE_KINDS]['handle']>>} KindResult
 *   What a kind's handler hands back: its own fields, which go on the
 *   result line.
 *
 * @typedef {{ refusal: string, event: string, context: Record<string, unknown>, ends?: true }} Admission
 *   Why a turn refuses its fire, and the line it logs, with the refusal as
 *   its `reason`. `ends`: the turn ends there, before the login and the
 *   sign-off sweep.
 *
 * @typedef {{ repo: string, config: import('./repo-config.mjs').RepoConfig, off: string | null, kind: import('./webhook/fire.mjs').Fire['kind'] }} Admitting
 *   What admission reads: the fire's repo, its config, the first switch the
 *   fire needs that the file does not turn on, and the kind fired, for the
 *   line.
 */

/**
 * @template {import('./webhook/fire.mjs').Fire['kind']} K
 * @typedef {Extract<import('./webhook/fire.mjs').Fire, { kind: K }>} FireOf
 */

/**
 * @template {Exclude<import('./webhook/fire.mjs').Fire['kind'], 'probe'>} K
 * @typedef {{
 *   admit?: (fire: FireOf<K>, one: Admitting) => Admission | null,
 *   instead?: (fire: FireOf<K>, off: (fire: import('./webhook/fire.mjs').Fire) => string | null) => import('./webhook/fire.mjs').Fire | null,
 *   handle: (fire: FireOf<K>, ctx: KindContext) => Promise<{ kind: string }>,
 *   faults: (result: any) => import('./faults.mjs').Fault[],
 *   pauses?: true,
 * }} FireKind
 *   One fire kind. `admit`: whether the fire's repo takes it, past the
 *   switches its file turns on; with none, the switches alone. `instead`:
 *   another fire to run in its place. `handle`: the turn's work for it.
 *   `faults`: given what `handle` handed back, what in it the turn was asked to do and did not, which
 *   the exit code counts (dispatch/cli.mjs). `pauses`: the login's pause
 *   holds it (dispatch/login-pause.mjs), so its turn reads the pause, a
 *   read that fails refusing the turn.
 */

/**
 * The refusal of a fire whose switch the repo's file does not turn on, or
 * null where it turns them all on.
 *
 * @param {Admitting} one
 * @param {string} [level]
 * @returns {Admission | null}
 */
const switchedOff = (one, level = 'info') => (one.off === null ? null : {
  refusal: `${one.repo}'s ${CONFIG_PATH} does not turn ${one.off} on`,
  event: 'dispatch-refused',
  context: { level, repo: one.repo, kind: one.kind },
});

/**
 * A relayed fire's admission: its switches, then the file's `trust.relay`.
 * The receiver judged the fire by the repo's hook-table item, which may lag
 * the file, and dropped only an author outside the three. A refusal here is
 * as silent: no comment, no page.
 *
 * @template {import('./webhook/fire.mjs').MessageFire | import('./webhook/fire.mjs').TicketFire | import('./webhook/fire.mjs').OfferFire | import('./webhook/fire.mjs').PrEditFire} F
 * @param {(fire: F) => number | null} on The issue or PR the line names.
 * @returns {(fire: F, one: Admitting) => Admission | null}
 */
const relayed = (on) => (fire, one) => {
  const off = switchedOff(one);
  if (off !== null) return off;
  const unheard = unrelayed(fire, relayOf(one.config));
  return unheard === null ? null : { refusal: unheard, event: 'dispatch-refused', context: { level: 'info', repo: one.repo, kind: one.kind, session: 'session' in fire ? fire.session : null, on: on(fire) } };
};

/** A send's fault, or a launch's, as the kind's entry reads it. @param {{ messaged?: import('./faults.mjs').Send | null, dispatched?: Array<{ outcome: string }> }} result */
const messagedOrLaunched = (result) => (result.messaged != null ? sendFaults('the message', result.messaged) : launchFaults(result));

/**
 * A PR review's or an issue review's faults: a failed run, an answer outside
 * the checklist or the schema, a failed read, a merge GitHub refused or a
 * refused comment. A run the login's 5-hour usage limit stopped is none. A loop
 * guard's comment that did not post leaves the review standing, and the
 * operator is told; so does a PR review's message to the PR's owner that
 * could not be queued: its comment stands, and nobody heard it.
 *
 * @param {{ reviews?: unknown[] }} result
 */
const reviewFaults = (result) => (/** @type {Array<{ outcome: string, loop?: { error?: string }, untold?: string }>} */ (result.reviews ?? []))
  .filter((r) => r.outcome === 'failed' || r.loop?.error !== undefined || r.untold !== undefined)
  .map((r) => ({ reason: r.outcome === 'failed' ? 'a review failed' : r.untold !== undefined ? `a review's owner was not told: ${r.untold}` : `a loop guard's comment did not post: ${r.loop?.error}` }));

/**
 * Each fire kind but the probe, which `run` answers: its admission, its
 * handler and its faults, in one place.
 *
 * @satisfies {{ [K in Exclude<import('./webhook/fire.mjs').Fire['kind'], 'probe'>]: FireKind<K> }}
 */
export const FIRE_KINDS = {
  // A selection fire, or the bare sweep, or a close (`freed`), which starts
  // nothing and queues an `unblocked` fire for each ticket it blocked. A
  // label the receiver could not judge, not one of the repo's ready labels,
  // ends the fire before the login and the sweep.
  schedule: {
    admit: (fire, one) => {
      if (fire.label === undefined || carries(one.config.labels.ready, fire.label)) return switchedOff(one);
      return { refusal: `${fire.label} is not one of ${one.repo}'s ready labels (${one.config.labels.ready.join(', ')})`, event: 'dispatch-refused', context: { level: 'info', repo: one.repo, kind: one.kind, issue: fire.issue }, ends: true };
    },
    handle: (fire, ctx) => (fire.freed === undefined ? planned(planSweep)(fire, ctx) : handleFreed({ ...fire, freed: fire.freed }, ctx)),
    faults: launchFaults,
    pauses: true,
  },
  // A hook fired into a repo that turned hooks off is a caller someone
  // forgot: worth a look, not a page. The receiver read no file: a hook it
  // lists no more, or a key version it has moved past, is refused here
  // (dispatch/hooks.mjs). A hook fire sent into its open session: the send
  // is the turn, and a refusal is a fault.
  hook: {
    admit: (fire, one) => {
      const off = switchedOff(one, 'warn');
      if (off !== null) return off;
      const found = hookFor(one.config, fire);
      return 'refusal' in found ? { refusal: found.refusal, event: found.event, context: { level: found.level, repo: one.repo, kind: one.kind, hook: fire.hook, keyVersion: fire.keyVersion } } : null;
    },
    handle: planned(planHook),
    faults: (result) => {
      if (result.messaged == null) return launchFaults(result);
      return result.messaged.ok || result.messaged.capped === true ? [] : [{ reason: 'the send into the hook\'s open session did not land' }];
    },
  },
  // A periodics fire's launches are one repo's, and a failed one holds the
  // rest: it fails the turn even after another started.
  periodics: {
    handle: planned(planPeriodics),
    faults: (result) => (/** @type {Dispatched[]} */ (result.dispatched ?? [])).filter((d) => d.outcome === 'failed').map(() => ({ reason: 'a periodic\'s launch failed' })),
    pauses: true,
  },
  // An unblocked fire's message to a claimed ticket's session, or to a
  // not-ready ticket's owner: a gone session is told enough, unless the spec
  // session in its place started nothing. With no message, its launches.
  unblocked: { handle: planned(planUnblocked), faults: messagedOrLaunched, pauses: true },
  // A ticket fire's messages to a claimed ticket's spec owner and builders:
  // the planner hands back a send that faulted where one did, so the turn
  // fails on it, and a gone session is told enough.
  ticket: { admit: relayed((fire) => fire.issue), handle: planned(planTicket), faults: messagedOrLaunched },
  closingPr: { handle: planned(planClosingPr), faults: launchFaults },
  // The offer of an ownerless issue to the session that commented on it: a
  // send that faulted fails the turn, and a gone session is told enough.
  offer: { admit: relayed((fire) => fire.issue), handle: planned(planOffer), faults: (result) => sendFaults('the offer', result.messaged) },
  // A PR body edit that moved its session link: the owner's notice or the
  // editor's correction that faulted fails the turn, and a gone session is
  // told enough. A fire marked `closing` carries the edit's closing check in
  // place of its own `closingPr` fire: where the file turns a switch the
  // `prEdit` fire needs off, that check runs as the `closingPr` fire would
  // have, under its own switch.
  prEdit: {
    instead: (fire, off) => (fire.closing === true && off(fire) !== null ? { kind: 'closingPr', pr: fire.pr, ...(fire.repo === undefined ? {} : { repo: fire.repo }) } : null),
    admit: relayed((fire) => fire.pr),
    handle: planned((/** @type {import('./webhook/fire.mjs').PrEditFire & { repo?: string }} */ fire, /** @type {TurnContext} */ ctx) => planPrEdit(fire, ctx, { closing: planClosingPr })),
    faults: (result) => sendFaults('the notice or correction', result.messaged),
  },
  // A summons sent to the live session that owns its PR: a send that
  // faulted, or a lookup that failed, fails the turn, as a message's does.
  // No live owner is no fault: the summons was judged as before.
  dispatch: {
    handle: planned(planDispatch),
    faults: (result) => [...(result.messaged != null && result.messaged.skipped == null ? sendFaults('the summons sent to its PR\'s session', result.messaged) : []), ...launchFaults(result)],
  },
  message: { admit: relayed((fire) => fire.on ?? null), handle: handleMessage, faults: messageFaults },
  workflow: { handle: handleWorkflow, faults: workflowFaults, pauses: true },
  job: { handle: handleWorkflow, faults: workflowFaults, pauses: true },
  'branch-run': { handle: handleBranchRun, faults: workflowFaults },
  // A conflicts check fails on each PR it could not check.
  conflicts: {
    handle: handleConflicts,
    faults: (result) => (/** @type {Array<{ outcome: string, pr?: number }>} */ (result.checks ?? [])).filter((c) => c.outcome === 'failed').map((c) => ({ reason: `PR #${c.pr ?? '?'} was not checked` })),
  },
  review: { handle: handleReview, faults: reviewFaults, pauses: true },
  issueReview: { handle: handleIssueReview, faults: reviewFaults, pauses: true },
};

/**
 * A fire's entry in {@link FIRE_KINDS}. A probe has none: `run` answers it.
 *
 * @param {import('./webhook/fire.mjs').Fire} fire
 * @returns {FireKind<any>}
 */
const kindOf = (fire) => {
  const kind = /** @type {Record<string, FireKind<any>>} */ (FIRE_KINDS)[fire.kind];
  if (kind === undefined) throw new Error(`a ${fire.kind} fire is not a turn: run answers it`);
  return kind;
};

// ── The real I/O ────────────────────────────────────────────────────────────

export { LAUNCH_TIMEOUT_MS } from './clock.mjs';

/**
 * One message send's own limit (`claude -p --cloud <session>`): a send
 * that has not answered by then is stopped and counts as failed, so one
 * hung send cannot hold up the messages queued after it.
 */
export const MESSAGE_TIMEOUT_MS = 2 * 60 * 1000;

/** One delivery's budget lives with the deliveries (dispatch/deliveries.mjs). */
export { DELIVER_BUDGET_MS };



/**
 * What one PR's `governor` check may take besides a model run: the
 * mergeable reads, the merge's tries, the upload and the check, a few
 * calls with no limit of their own. A review starts only while the turn's clock has a model run at
 * the launch budget and this left; a check on a PR the turn has no time to
 * review, only while it has this left.
 */
export const REVIEW_CHECK_MS = 4 * 60 * 1000;
