/**
 * The fire: the one message the receiver queues and the dispatcher task
 * runs, and the vocabulary both ends read it in.
 *
 * The receiver (route.mjs, mention.mjs) builds every fire with
 * {@link build}; the task (dispatch/lane.mjs, dispatch/turn.mjs) and
 * scripts/run-turn.mjs read one with {@link parseFire}, which refuses
 * anything the receiver could
 * not have built: a session costs money and attention. The builders are
 * where a field is spelled, so a new kind of fire, or a new field, is one
 * edit here and one test.
 *
 * Thirteen kinds. A `schedule` fire (EventBridge, every hour) selects
 * ready work up to the cap; one naming an `issue` (an issue a person just
 * gave a label the repo's hook-table item lists as ready, or one the
 * receiver could not judge) selects that issue alone, if the label
 * is one of the repo's ready labels and the selection would; one naming a
 * `freed` issue (an issue just closed, or a closed one that just gained
 * the label it names as `carried`) selects nothing: its turn queues an
 * `unblocked` fire for each open ticket the issue blocked, in whichever
 * repo the ticket is (dispatch/unblocked.mjs). An `unblocked` fire names
 * that ticket, in its own repo, the blocker and the PR that closed it, and
 * the label it gained where that is what queued it; its
 * turn acts on the ticket under its own repo's config. A `dispatch` fire carries one prompt, for a mention of
 * @gov, a scheduled run gone red, a probe run or an operator's one-off. A
 * `probe` proves the runtime can hold a pseudo-terminal and starts nothing.
 * A `message` carries text into a cloud session that already exists (its id
 * or its claude.ai/code URL); one with a `fallback` names the prompt to
 * start a fresh session on, the name for it, and the PR it is on, should the
 * session refuse. An owner's names what it is `on`, the `event`,
 * a push's `commit`, and `closing` for a close. One on a PR whose body names
 * no session carries `byBranch` in place of the session, and the `poster` to
 * skip. A `workflow` names a red
 * run on the repo's default branch
 * (dispatch/workflow.mjs); a `job` a shipping job that succeeded there,
 * the one that earns a `deployed: ` label ({@link shippingJob});
 * a `branch-run` a finished run dispatched on another
 * branch (dispatch/branch-run.mjs); a `review` a PR and the head it was
 * queued for, a commit alone for each open PR at that head, or neither for
 * every open one (dispatch/review.mjs); a
 * `conflicts` a PR merged into the default branch and its merge commit
 * (dispatch/conflicts.mjs). Each of those names the default branch its
 * payload did: no fire takes it for `main`. A `periodics` fire names an
 * event a periodic counts as `counted`, and for a merge the default branch
 * as `base`: every such event queues one beside whatever else it queues,
 * and no other fire carries `counted` (dispatch/periodics.mjs). A `hook` names a hook in the
 * repo's config file that an outside system fired, the key version it was
 * signed with, when the receiver took it, and the caller's text: no prompt,
 * since the task reads the hook's from the file (route.mjs, dispatch/hooks.mjs).
 * An `issueReview` names
 * an issue opened, reopened, with its body edited, or with a label added or
 * removed that a review names, whose turn runs the repo's issue reviews on
 * it (dispatch/issue-review.mjs).
 *
 * Pure, importing only the measures table, itself a leaf: the Lambda
 * packages dispatch/webhook/ whole, and the task image copies both files
 * (dispatch/Dockerfile).
 */

import { measureNames, measureOf } from './measures.mjs';

// ── The vocabulary ───────────────────────────────────────────────────────

/**
 * What an owner can hear of. `comments` are issue comments and review
 * comments, `reviews` submitted reviews, `pushes` a PR's `synchronize`,
 * `close` a PR closed (merged or not) or an issue closed or reopened,
 * `labels` an issue labelled or unlabelled but for a `deployed: ` label
 * added, `ci` and `deploys` the runs on main after a PR merged
 * (dispatch/workflow.mjs). On an issue, `deploys` is a `deployed: ` label
 * added (`ticketsOf` in dispatch/workflow.mjs), which its owner does not hear
 * of here, as with `labels`. The names are the words a `governor:subscribe`
 * line once used, kept so a message queued under them still parses.
 */
export const SUBSCRIPTION_EVENTS = /** @type {const} */ (['comments', 'reviews', 'pushes', 'close', 'labels', 'ci', 'deploys']);

/** @typedef {typeof SUBSCRIPTION_EVENTS[number]} SubscriptionEvent */

const EVENTS = /** @type {ReadonlySet<string>} */ (new Set(SUBSCRIPTION_EVENTS));

/**
 * A measure a periodic can count, by its name in the measures table
 * (measures.mjs). Each event a measure wakes on queues a `periodics` fire
 * naming it as `counted`, whose turn plans the repo's due periodics,
 * unless the repo's hook-table item says no limit names that measure.
 *
 * @typedef {string} Count
 */

/** A run's conclusions that mean it went red; a cancelled one was stopped by someone. */
export const RED = new Set(['failure', 'timed_out', 'startup_failure']);

/** A job conclusion that failed the run; `cancelled` is a fail-fast's echo, not a cause. */
export const FAILED = new Set(['failure', 'timed_out']);

/** A workflow file's path as a run names it, which the task reads the ticket label from. */
export const WORKFLOW_PATH = /^\.github\/workflows\/[\w.-]+\.ya?ml$/;

/**
 * A cloud session's link as the CLI prints it and a body carries it: an
 * alphanumeric id. Unanchored and unflagged; a reader anchors it or bounds
 * it as it needs (subscribe.mjs).
 */
export const SESSION_LINK = /https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]{4,128}/;

/**
 * A message's session as a fire names it: a link subscribe.mjs reads out of
 * a body, or its bare id, which the operator's dispatch-task CLI takes.
 * Nothing narrower or wider, so the task parses only a fire the receiver
 * could have built.
 */
export const MESSAGE_SESSION = /^(https:\/\/claude\.ai\/code\/)?session_[A-Za-z0-9]{4,128}$/;

/** The family of labels the dispatcher adds as a ticket's change ships. */
export const LABEL_PREFIX = 'deployed: ';

/**
 * The target a `deployed: ` label names, or null for any other label.
 *
 * @param {unknown} name
 * @returns {string | null}
 */
export const deployedTarget = (name) => {
  const text = String(name ?? '');
  return text.startsWith(LABEL_PREFIX) && text.length > LABEL_PREFIX.length ? text.slice(LABEL_PREFIX.length) : null;
};

/**
 * The marker a shipping job carries at the end of its name:
 * ` · deployed: <target>` (U+00B7, one space each side), and before it,
 * optionally, ` at <sha>`, the commit it built. Read from the end: a
 * reusable workflow's job is named `<caller job> / <inner name>`.
 */
const SHIPPING_JOB = /(?: at ([0-9a-f]{7,40}))? \u00b7 (deployed: .+)$/;

/**
 * What a job's name says it shipped: the label it earns, the target that
 * label names, and the commit it built where the name carries one; null
 * for a job with no marker. The one reading of the marker: the receiver
 * fires on it (route.mjs), the turn's label write and messages read it
 * (dispatch/runs.mjs, dispatch/labels.mjs), and a fitness test holds the
 * workflow files to it.
 *
 * @param {unknown} name
 * @returns {{ label: string, target: string, commit?: string } | null}
 */
export const shippingJob = (name) => {
  const found = SHIPPING_JOB.exec(String(name ?? ''));
  if (found === null) return null;
  const label = /** @type {string} */ (found[2]).trim();
  const target = deployedTarget(label);
  if (target === null || label.includes('\u00b7')) return null;
  return { label, target, ...(found[1] === undefined ? {} : { commit: found[1] }) };
};

/** The author associations GitHub reports that carry a say in the repository. */
export const SUMMONERS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Every `author_association` GitHub reports on an issue or pull request. */
export const ASSOCIATIONS = /** @type {const} */ (['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN', 'NONE']);

/**
 * Whose tickets pickup starts where a repo's file sets no `trust.task`: the
 * authors with a say, so a stranger's ticket is not built even once someone
 * with a say readies it.
 *
 * @type {readonly string[]}
 */
export const PICKUP_BY = Object.freeze([...SUMMONERS]);

/**
 * A bot's login as a trust list names it: a GitHub App's slug, lower-case
 * letters, digits and inner hyphens, then `[bot]`, as in `dependabot[bot]`.
 * GitHub matches logins in any case, so a list names them in lower case
 * and {@link authorKind} lowers a bot's login to match.
 */
export const BOT_LOGIN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\[bot\]$/;

/**
 * What a receiver that could not read the repo's relay list lets in for
 * any bot, so it drops no bot's comment the file may name and the task
 * judges it against the file. No file can name it: it is no login.
 */
export const ANY_BOT = '*[bot]';

/**
 * Whether `kind` is a bot's, as {@link authorKind} gives it: it ends in
 * `[bot]`, which no person's login can.
 *
 * @param {string} kind
 */
export const isBotKind = (kind) => kind.endsWith('[bot]');

const ASSOCIATION_SET = /** @type {ReadonlySet<string>} */ (new Set(ASSOCIATIONS));

/**
 * Whether `value` is a trust value: an `author_association` kind, or a
 * bot's kind ({@link authorKind}). `BOT` passes too: a fire queued, or a
 * hook-table item written, before trust lists named bots by login carries
 * it, and no list the schema takes holds it, so it lets nothing in.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
export const isTrustValue = (value) => typeof value === 'string' && (ASSOCIATION_SET.has(value) || isBotKind(value) || value === 'BOT');

/**
 * The trust values a fire was judged by in the receiver (`authors`), which
 * every fire the receiver judges carries, refused where missing or not
 * trust values.
 *
 * @param {Record<string, unknown> | null} e
 * @param {string} what
 * @returns {string[]}
 */
const authorsOf = (e, what) => {
  const authors = e?.authors;
  if (!(Array.isArray(authors) && authors.every(isTrustValue))) throw new Error(`${what}'s authors must be trust values, got: ${JSON.stringify(authors)}`);
  return [...authors];
};

/**
 * Whose text may reach a session that is already running where a repo's
 * file sets no `trust.relay`: the authors with a say. A repo names each bot
 * whose comments it wants relayed.
 *
 * @type {readonly string[]}
 */
export const RELAY = Object.freeze([...SUMMONERS]);

/**
 * The author of an issue, a PR or a remark, as a trust list judges it:
 * `author`, its login; `association`, its `author_association`; `bot`,
 * whether GitHub marks its account as a bot (its user's `type`); `own`,
 * whether governor's own App wrote it, which every list lets in.
 *
 * @typedef {{ author?: string, association?: string, bot?: boolean, own?: boolean }} Author
 */

/**
 * What an author counts as in a trust list: for an account GitHub marks as
 * a bot (`bot`) or whose login ends in `[bot]`, as a GitHub App's does, its
 * login in lower case ending in `[bot]`, never its association; else its
 * `author_association`, `NONE` where none was read. A bot with no login
 * read is `[bot]`, which no list can name.
 *
 * @param {Author} row
 */
export const authorKind = ({ author, association, bot }) => {
  const login = String(author ?? '');
  if (bot === true || isBotKind(login)) return `${login.replace(/\[bot\]$/, '').toLowerCase()}[bot]`;
  return String(association ?? 'NONE');
};

/**
 * Whether `list` lets an author in. Governor's own App (`own`) is never
 * judged: every list lets it in. {@link ANY_BOT} lets in every bot.
 *
 * @param {readonly string[]} list
 * @param {Author} row
 */
export const lets = (list, row) => {
  if (row.own === true) return true;
  const kind = authorKind(row);
  return list.includes(kind) || (isBotKind(kind) && list.includes(ANY_BOT));
};

/**
 * Text from outside governor, quoted line by line with `>`, so nothing in it
 * can end the quote and read as governor's own lines. A line already quoted
 * gets one more `>`. A lone carriage return ends a line in Markdown too,
 * and a reader may break a line at a Unicode line or paragraph separator or
 * a next-line mark: split on every line ending, or a line after one would
 * sit outside the quote.
 *
 * @param {string} text
 */
export const quoted = (text) => text.split(/\r\n|[\r\n\u0085\u2028\u2029]/).map((line) => (line === '' ? '>' : `> ${line}`)).join('\n');

/** Dependabot's login: its bumps are reviewed by the Dependabot list, though it summons nothing, and no session owns them. */
export const DEPENDABOT = 'dependabot[bot]';

/**
 * The lane's one message group: FIFO within it is what serialises the
 * fires. The receiver queues on it, a turn queues a close's unblocked fires
 * on it, and so does a fire by hand (scripts/run-turn.mjs).
 */
export const LANE = 'dispatch';

/**
 * A fire's body on the lane: its JSON, with U+FFFE and U+FFFF written as
 * the escapes `\ufffe` and `\uffff`. SQS refuses either in a message body,
 * JSON.stringify writes both as they are, and anyone can put one in an
 * issue title or comment. JSON.parse reads the escapes back as the same
 * characters, so the task takes the fire unchanged. JSON.stringify already
 * escapes the control characters and lone surrogates SQS refuses.
 *
 * @param {unknown} message
 */
export const laneBody = (message) => JSON.stringify(message).replace(/[\uFFFE\uFFFF]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`);

// ── A ticket's wait ──────────────────────────────────────────────────────

/** A ticket's wait line: its body's first non-empty line, in any case. */
const WAIT_LINE = /^blocked until:\s*(.*)$/i;

/**
 * What follows `Blocked until:` on a body's first non-empty line, trimmed,
 * or null where that line is not a wait line. The reader parses its value
 * (`waitOf`, scripts/lib/ready-work.mjs).
 *
 * @param {string | null | undefined} body
 * @returns {string | null}
 */
export const waitLine = (body) => {
  const first = (body ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '');
  const match = first === undefined ? null : WAIT_LINE.exec(first);
  return match === null ? null : (match[1] ?? '').trim();
};

// ── The dispatch marker ──────────────────────────────────────────────────

/**
 * How the comment a dispatch leaves on its issue or PR starts: the receiver
 * keeps it off every owner, and the task reads the dispatch back by it.
 */
export const DISPATCH_MARKER = '<!-- governor:dispatched ';

const MARKER = /<!-- governor:dispatched (\S+) -->/;
const MARKED_SESSION = new RegExp(`Dispatched to (${SESSION_LINK.source})(?![A-Za-z0-9_-])`);

const DISPLACED = new RegExp(`It takes over from (${SESSION_LINK.source})(?![A-Za-z0-9_-])`);

/**
 * The comment governor leaves on a ticket whenever its builder changes:
 * pickup's launch, a takeover of a PR that closes it, and a PR by another
 * session that comes to close it. It carries the new builder's session URL
 * where the launcher printed one, and, where the change displaced a
 * builder, that builder's, so the receiver can tell it with no read.
 *
 * @param {{ at: string, sessionUrl: string | null, displaced?: string | null }} args
 * @returns {string}
 */
export const dispatchMarker = ({ at, sessionUrl, displaced = null }) =>
  [
    `${DISPATCH_MARKER}${at} -->`,
    sessionUrl
      ? `Dispatched to ${sessionUrl} at ${at}.`
      : `Dispatched to a cloud session at ${at}; the launcher printed no session id.`,
    ...(displaced === null ? [] : [`It takes over from ${displaced}, which no longer builds this ticket.`]),
  ].join('\n');

/**
 * The builder a dispatch comment names, and the builder it displaced, each
 * null where it names none. Read only from a comment governor's App posted.
 *
 * @param {string} body
 * @returns {{ builder: string | null, displaced: string | null }}
 */
export const dispatchedTo = (body) => ({
  builder: MARKED_SESSION.exec(body)?.[1] ?? null,
  displaced: DISPLACED.exec(body)?.[1] ?? null,
});

/**
 * The newest dispatch a comment records, by the time it carries, and the
 * session it went to where the launcher printed one; null when none did.
 * Where no open PR closes the ticket, it names the builder pickup started
 * (dispatch/builders.mjs). Nothing reads a marker's age, and no
 * message is forwarded by one: a PR's session is its body's link alone.
 *
 * Only a comment governor's App posted (`ours`) counts. Anyone who can
 * comment could copy a marker with a later time and another session's link,
 * and a builder named that way would hear what the ticket's builder should.
 *
 * @param {Array<{ body: string, ours?: boolean } & Record<string, unknown>>} comments
 * @returns {{ at: string, sessionUrl: string | null } | null}
 */
export const lastDispatch = (comments) => {
  /** @type {{ at: string, sessionUrl: string | null, stamped: number } | null} */
  let newest = null;
  for (const comment of comments) {
    if (comment.ours !== true) continue;
    const body = comment.body ?? '';
    const at = MARKER.exec(body)?.[1];
    if (!at) continue;
    const stamped = Date.parse(at);
    if (!Number.isFinite(stamped)) continue;
    if (newest === null || stamped > newest.stamped) {
      newest = { at, sessionUrl: MARKED_SESSION.exec(body)?.[1] ?? null, stamped };
    }
  }
  return newest && { at: newest.at, sessionUrl: newest.sessionUrl };
};

// ── The shape ────────────────────────────────────────────────────────────

/**
 * @typedef {{ kind: 'schedule', issue?: number, freed?: number, label?: string, carried?: string }} ScheduleFire
 *   `label`: the label just added to `issue`, or the ready label `issue`
 *   carries when a blocker was unlinked from it, in a repo whose ready labels
 *   the receiver may not know; the turn ends before the login unless it is
 *   one of them. `carried`: the label just added to `freed`, a closed
 *   issue, which a ticket it blocks may wait for on its `Blocked until:`
 *   line; with none, `freed` just closed.
 * @typedef {{ kind: 'probe' }} ProbeFire
 * @typedef {{ kind: 'dispatch', sessionName?: string, model?: string }
 *   & ({ prompt: string, summons?: undefined, scheduled?: undefined } & NotSummoned
 *     | { summons: Summons, on?: number, author?: string, writer?: string, assigner?: string, ticket?: SummonedTicket, prompt?: undefined, scheduled?: undefined }
 *     | { scheduled: ScheduledRun, prompt?: undefined, summons?: undefined } & NotSummoned)} DispatchFire
 *   A fire carries facts, and the task writes the session's prompt from
 *   them (dispatch/dispatch-fire.mjs). `prompt`: a fire sent by hand
 *   (scripts/run-turn.mjs), whose prompt is the operator's own text, as a
 *   hook's `text` is its caller's. The receiver never queues one.
 *   `summons`: what summoned the session, as facts ({@link Summons}).
 *   `scheduled`: the scheduled run gone red the session is for, and its
 *   facts (route.mjs). A fire carries exactly one of the three. A fire
 *   with a prompt and a summons's or a run's facts beside it is refused.
 *   `on`: the issue or PR a summons is on (mention.mjs). `author`: who opened
 *   it, as a trust value ({@link authorKind}), which the task judges by the
 *   repo's `trust.task` and refuses, with one comment on `on`, where it is
 *   left out; a summons on a PR a live session owns goes to that session
 *   and reads no `trust.task` (dispatch/dispatch-fire.mjs). A summons on what governor's own
 *   App opened carries none, as every list lets it in, and no other summons
 *   leaves it out. `writer`: the association of who wrote
 *   the summons, which the task judges by the repo's `trust.start`.
 *   `assigner`: the login that assigned the issue to the summons account,
 *   whose association the payload does not carry, so the task looks it up
 *   where `trust.start` is narrowed (dispatch/start.mjs). A summons
 *   carries at least one of the two, and one naming neither is refused.
 *   `ticket`: on a summons on an issue, the issue's state and labels and
 *   the spec owner its body names, read from the payload as a ticket fire's
 *   are, so the task finds the ticket's roles before it starts anyone
 *   (dispatch/dispatch-fire.mjs). A summons on a PR carries none. A fire
 *   with `ticket` but no `on`, or with `assigner` but no `ticket`, is
 *   refused.
 * @typedef {{ on?: undefined, author?: undefined, writer?: undefined, assigner?: undefined, ticket?: undefined }} NotSummoned
 *   What only a summons names, which no other dispatch fire carries.
 * @typedef {{ state: 'open' | 'closed', labels: string[], owner?: string }} SummonedTicket
 * @typedef {{ old: 'owned' | 'unsigned' | 'person', from?: string }} MovedLink
 *   A body edit that moved an issue's owner link to the session the new
 *   body names: what the old body was, a session's that named `from` as
 *   owner (`owned`), a session's unsigned post (`unsigned`), or a
 *   person's (`person`). `from` is there only for `owned`. Under
 *   `sessionRules` the task sends the edit's notice to `from` in place of
 *   the new owner, and confirms the take or writes the old link back
 *   (dispatch/take.mjs).
 * @typedef {{ at: string, url: string, words: string }} BodyEdit
 *   A body edit that left an issue's owner link in place: when it was
 *   made (`at`, the issue's `updated_at`), the issue's page, and the new
 *   body's words around the change (`editWords`,
 *   dispatch/webhook/mention.mjs), by which the task matches the tool call
 *   that made it (dispatch/editor.mjs).
 * @typedef {{ number?: number, title?: string, url?: string }} Ref
 *   The issue or PR a message is about, as its link names it: its number,
 *   title and page, each where the payload carries it.
 * @typedef {{ login?: string, kind: string }} Writer
 *   Who wrote a post: the login where GitHub names one, and the trust value
 *   the repo's `trust` lists read ({@link authorKind}).
 * @typedef {{ what: 'comment', ref: Ref, pr: boolean, open: boolean, url?: string, author: Writer, excerpt: string, unsigned?: true }
 *   | { what: 'review comment', ref: Ref, head?: string, url?: string, author: Writer, path: string, line?: number, excerpt: string, unsigned?: true }
 *   | { what: 'review', ref: Ref, head?: string, url?: string, author: Writer, state?: string, excerpt: string, unsigned?: true }
 *   | { what: 'push', ref: Ref, head?: string, by?: string, compare: string }
 *   | { what: 'close', ref: Ref, merged: boolean, by?: string, merge?: { at: string, into?: string } }
 *   | { what: 'issue', ref: Ref, action: IssueAction, label?: string, target?: string, reason?: string, by?: string, open: boolean }
 *   | { what: 'edit', ref: Ref, by?: string }} About
 *   What a message the receiver queues is about, as facts the task writes
 *   the message from (dispatch/message-text.mjs). A post's `excerpt` is the
 *   capped cut of its body the receiver makes, which the session reads, as
 *   the post's `url` says where the rest is; `unsigned`: a session posted it
 *   and named no session. `open`: the issue is open, as the role lines read
 *   it. `head`: a PR's head branch. `merge`: a merge into the default
 *   branch, the ref it landed at (`at`, its merge commit or its base
 *   branch), where the task reads the repo's deploy targets, and that branch
 *   (`into`) where the payload names it. A merge into another branch carries
 *   none, and is closing. `target`: the deploy a `deployed: ` label added
 *   names. `reason`: why an issue was closed, as GitHub words it.
 * @typedef {'labeled' | 'unlabeled' | 'closed' | 'reopened'} IssueAction
 * @typedef {{ sessionName?: string }} Takeover
 *   What a fresh session that takes a PR over is named, where its owner
 *   refuses as archived. The task writes its prompt from the message.
 * @typedef {{ kind: 'message', fallback?: Fallback, takeover?: Takeover, on?: number, event?: SubscriptionEvent, commit?: string, closing?: true, subscribed?: true, authors: string[], offer?: string, moved?: MovedLink, edited?: BodyEdit }
 *   & ({ text: string } | { about: About })
 *   & ({ session: string } | { byBranch: true, on: number, poster?: string })} MessageFire
 *   `session`, or `byBranch` for the live session on a PR's head branch, which the task finds.
 *   `about`: what happened, as facts ({@link About}), on a message the
 *   receiver queues; the task writes the message. `text`: a message the
 *   task wrote itself (the PR review's) or one sent by hand, with its
 *   `fallback`. A message carries one or the other. `takeover`: on a
 *   message `about` a remark, that a gone owner's PR is taken over
 *   ({@link Takeover}).
 *   `subscribed`: the session is an issue's filer, which the repo's
 *   subscribe-messages switch turns on; without it, it is the PR's owner,
 *   whose is the PR-messages switch (dispatch/repo-config.mjs). A message
 *   queued to a `governor:subscribe` line's session before governor stopped
 *   reading them carries it too.
 *   `authors`: what the receiver judged the fire by under the repo's
 *   `trust.relay`, each a trust value ({@link authorKind}): who wrote what
 *   it relays, and who opened the issue or PR whose body named the session
 *   or that an event is on. Governor's own App is never among them. The
 *   task judges them again from the file.
 *   `offer`: on an issue owner's message of a comment a session signed,
 *   that session. Where the owner refuses as archived, the task offers it
 *   the issue under `sessionRules` (dispatch/offer.mjs).
 *   `moved`: on an issue owner's message of a body edit that moved its
 *   owner link, where it was before ({@link MovedLink}). `session` is the
 *   session the new body names.
 *   `edited`: on an issue owner's message of a body edit, the edit
 *   ({@link BodyEdit}). The task searches for the session that made it,
 *   the owner first (dispatch/editor.mjs).
 *   A message carrying `merged`, `unsigned` or `closedAt` is refused: no
 *   receiver writes those marks any more.
 * @typedef {{ kind: 'offer', issue: number, session: string, authors: string[] }} OfferFire
 *   A session's signed comment on an issue whose body is a session's
 *   unsigned post, which names no owner: the task offers `session` the
 *   issue (dispatch/offer.mjs). `authors`: as a message fire's.
 * @typedef {{ kind: 'workflow', name: string, path?: string, branch: string, event?: string, runId: number, url: string, conclusion: string, headSha: string, runAttempt?: number }} WorkflowFire
 *   A run of any workflow on the default branch, `branch`, that ended red;
 *   `path`: its file, where the run named one; `event`: what started it.
 * @typedef {{ kind: 'branch-run', name: string, runId: number, url: string, conclusion: string, headSha: string, branch: string, runAttempt?: number }} BranchRunFire
 *   A run of any workflow dispatched on a branch other than the default, finished.
 * @typedef {{ kind: 'job', name: string, workflow: string, branch: string, runId: number, jobId: number, url: string, headSha: string, label: string, commit: string, runAttempt?: number }} JobFire
 *   A shipping job that succeeded on the default branch, `branch`: its name, carrying
 *   the marker; its workflow's name; its run and job ids; its page; the
 *   run's head; the label the marker names; and the commit it built, the
 *   one its name carries, else the head.
 * @typedef {{ kind: 'review', pr?: number, headSha?: string }} ReviewFire
 * @typedef {{ kind: 'conflicts', pr: number, sha: string, base: string }} ConflictsFire A PR merged into the default branch, `base`, and its merge commit.
 * @typedef {{ kind: 'periodics', counted: Count, base?: string }} PeriodicsFire An event a periodic counts:
 *   the turn plans the repo's periodics that count it (dispatch/periodics-fire.mjs).
 *   `base`: for a merge, the default branch it merged into.
 * @typedef {{ kind: 'hook', hook: string, keyVersion: number, text: string, at: string }} HookFire
 *   A hook an outside system fired: its name, the key version its request
 *   was signed with, the caller's text, and when the receiver took it.
 * @typedef {{ repo: string, number: number, title: string, reason?: string, closedAt?: string }} Blocker
 *   An issue that closed: its repo, number and title, GitHub's
 *   `state_reason` for the close where it gave one, and when it closed
 *   (`closed_at`).
 *   A close GitHub gives no time for, such as an issue reopened before the
 *   turn read it, names none.
 * @typedef {{ number: number, title: string, url: string }} ClosingPull The PR whose merge closed a blocker, in the blocker's repo.
 * @typedef {{ kind: 'issueReview', issue: number }} IssueReviewFire
 *   An issue opened or reopened, with its body edited by anyone but a
 *   bot, or with a label a review names added or removed by anyone: its
 *   turn runs each of the repo's issue reviews the issue now calls for.
 * @typedef {{ kind: 'unblocked', issue: number, blocker: Blocker, pr?: ClosingPull, carried?: string }} UnblockedFire
 *   A ticket of the fire's repo that `blocker` blocked, which just closed,
 *   by `pr` where a merge closed it, or, with `carried`, which is closed
 *   and just gained that label. No body or diff: the fire must fit
 *   the lane ({@link FIRE_BUDGET}).
 * @typedef {Extract<About, { what: 'comment', pr: boolean } | { what: 'issue' } | { what: 'edit' }>} TicketAbout
 *   What a ticket fire is about: a comment on the issue, the issue closed
 *   or reopened, or its body edited, as the facts a message carries
 *   ({@link About}). A comment's is on an issue, never a PR.
 * @typedef {{ kind: 'ticket', issue: number, about: TicketAbout, event: 'comments' | 'close' | 'edit', state: 'open' | 'closed', labels: string[], owner?: string, poster?: string, closing?: true, authors: string[], moved?: MovedLink, edited?: BodyEdit }} TicketFire
 *   A comment on an issue, the issue closed or reopened, or its body
 *   edited (`edit`), where the issue may be claimed: its spec owner and, on a claimed ticket, its builders
 *   hear it, each told which role it holds (dispatch/ticket-fire.mjs). The
 *   receiver holds no token, so it queues this fire in place of the spec
 *   owner's message wherever the ticket's labels hold the repo's claim
 *   label, or the hook table cannot say what that label is; the task finds
 *   the builders. `about`: what happened, as facts ({@link TicketAbout}),
 *   from which the task writes each role's message
 *   (dispatch/message-text.mjs). `state`: the issue's after the event. `labels`: its labels then, by
 *   which the task tells a claimed ticket with no read. `owner`: the
 *   session the body's owner link names, read under the repo's
 *   `trust.relay`, absent where it names none. `poster`: the session that
 *   signed the comment, which hears nothing of its own post. `closing`: as
 *   a message fire's. `authors`: as a message fire's.
 *   `moved`: on an `edit`, where the edit moved the owner link, where it
 *   was before ({@link MovedLink}); `owner` is the session the new body
 *   names.
 *   `edited`: on an `edit`, the edit ({@link BodyEdit}), as a message
 *   fire's. One carrying `unsigned` or `closedAt`, as a message's, is
 *   refused.
 * @typedef {{ kind: 'closingPr', pr: number }} ClosingPrFire
 *   A PR opened, reopened or edited so that its body may come to close a
 *   ticket. The task reads the PR and each ticket it closes, and where a
 *   claimed ticket's builder is not the PR's owner, posts the dispatch
 *   comment naming that owner (dispatch/ticket-fire.mjs).
 * @typedef {{ kind: 'prEdit', pr: number, from: string, to: string, authors: string[], closing?: true }} PrEditFire
 *   A PR body edit, by no bot, that moved the PR's session link from
 *   `from` to `to`, both read under the repo's `trust.relay`. Under
 *   `prMessages` and `sessionRules` the task sends `from` a notice and,
 *   where it takes it, writes its link back and tells `to` once
 *   (dispatch/take.mjs). `authors`: as a message fire's. `closing`: the
 *   same edit made the body close an issue its old body did not, so the
 *   turn runs the `closingPr` fire's check once the owner is settled, in
 *   place of a `closingPr` fire of its own.
 * @typedef {(ScheduleFire | ProbeFire | DispatchFire | MessageFire | WorkflowFire | BranchRunFire | JobFire | ReviewFire | ConflictsFire | PeriodicsFire | HookFire | UnblockedFire | IssueReviewFire | TicketFire | ClosingPrFire | OfferFire | PrEditFire) & { repo?: string }} Fire
 *   `repo`: the `owner/name` the fire is for. Every fire names
 *   one but a probe and the bare schedule fire; {@link parseFire} refuses
 *   any other without one: nothing falls back to a default repo.
 *
 * @typedef {{ workflowId: number, runId: number, branch: string, name: string, conclusion: string, url: string, commit: string, path?: string }} ScheduledRun
 *   A scheduled run on the default branch, `branch`, gone red, and its
 *   workflow: the workflow's name, how the run ended, its page, the first
 *   twelve characters of the commit it ran at, and its file where the run
 *   named one.
 * @typedef {Extract<About, { what: 'comment' } | { what: 'review comment' } | { what: 'review' }>
 *   | { what: 'body', ref: Ref, labels: string[], author: Writer, excerpt: string }} Summons
 *   What summoned a fresh session, as facts the task writes its prompt
 *   from (dispatch/message-text.mjs): a comment, a review comment or a
 *   review that mentioned @gov, as a message's facts name them
 *   ({@link About}), or an issue opened mentioning @gov or assigned to
 *   `claude` (`body`), with its labels and the excerpt of its body.
 * @typedef {{ prompt: string, sessionName?: string, issue?: number }} Fallback
 *   `issue`: the PR the remark is on, whose body's session link a takeover rewrites to its fresh session.
 *   A takeover's fresh session starts on that PR's head branch, which the delivery reads from the PR (dispatch/deliveries.mjs).
 *
 * @typedef {{ fire: Fire, reason: string, delivery?: string, github?: string, attempt?: number, retryOf?: string }} FireMessage
 *   One lane message: the fire, and why and for which delivery it was queued.
 */

/**
 * `fields` without the ones that are undefined, so a fire carries an absent
 * field as absent and the parser reads back what was built.
 *
 * @template {Record<string, unknown>} T
 * @param {T} fields
 * @returns {{ [K in keyof T]?: Exclude<T[K], undefined> }}
 */
const present = (fields) => /** @type {any} */ (Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)));

/**
 * The fires the receiver queues, one builder per kind.
 */
export const build = Object.freeze({
  /** @param {{ issue?: number | undefined, freed?: number | undefined, label?: string | undefined, carried?: string | undefined }} args @returns {ScheduleFire} */
  schedule: ({ issue, freed, label, carried }) => ({ kind: 'schedule', ...present({ issue, freed, label, carried }) }),

  /**
   * @param {{ summons: Summons, sessionName?: string | undefined, on?: number | undefined, author?: string | undefined, writer?: string | undefined, assigner?: string | undefined, ticket?: SummonedTicket | undefined }} args
   * @returns {DispatchFire}
   */
  summons: ({ summons, sessionName, on, author, writer, assigner, ticket }) => ({ kind: 'dispatch', summons, ...present({ sessionName, on, author, writer, assigner, ticket }) }),

  /**
   * @param {{ scheduled: ScheduledRun, sessionName?: string | undefined }} args
   * @returns {DispatchFire}
   */
  scheduled: ({ scheduled, sessionName }) => ({ kind: 'dispatch', scheduled, ...present({ sessionName }) }),

  /**
   * @param {({ session: string, byBranch?: undefined, poster?: undefined } | { session?: undefined, byBranch: true, poster?: string | undefined })
   *   & ({ text: string, about?: undefined, fallback?: Fallback | undefined, takeover?: undefined } | { text?: undefined, about: About, fallback?: undefined, takeover?: Takeover | undefined })
   *   & {
   *   on?: number | undefined, event?: SubscriptionEvent | undefined, commit?: string | undefined,
   *   closing?: boolean | undefined, subscribed?: boolean | undefined,
   *   authors: string[], offer?: string | null | undefined, moved?: MovedLink | undefined,
   *   edited?: BodyEdit | null | undefined,
   * }} args
   * @returns {MessageFire}
   */
  message: ({ session, byBranch, poster, text, about, on, event, commit, closing, subscribed, fallback, takeover, authors, offer, moved, edited }) => /** @type {MessageFire} */ ({
    kind: 'message',
    ...(byBranch === true ? { byBranch, ...present({ poster }) } : { session }),
    ...(about === undefined ? { text } : { about }),
    authors,
    ...present({
      on,
      event,
      commit,
      closing: closing === true ? /** @type {true} */ (true) : undefined,
      subscribed: subscribed === true ? /** @type {true} */ (true) : undefined,
      fallback: fallback && present(fallback),
      takeover: takeover && present(takeover),
      offer: offer ?? undefined,
      moved,
      edited: edited ?? undefined,
    }),
  }),

  /**
   * @param {Omit<WorkflowFire, 'kind' | 'path' | 'event' | 'runAttempt'> & { path?: string | undefined, event?: string | undefined, runAttempt?: number | undefined }} args
   * @returns {WorkflowFire}
   */
  workflow: ({ name, path, branch, event, runId, url, conclusion, headSha, runAttempt }) => ({ kind: 'workflow', name, ...present({ path }), branch, ...present({ event }), runId, url, conclusion, headSha, ...present({ runAttempt }) }),

  /**
   * @param {Omit<BranchRunFire, 'kind' | 'runAttempt'> & { runAttempt?: number | undefined }} args
   * @returns {BranchRunFire}
   */
  branchRun: ({ name, runId, url, conclusion, headSha, branch, runAttempt }) => ({ kind: 'branch-run', name, runId, url, conclusion, headSha, branch, ...present({ runAttempt }) }),

  /**
   * @param {Omit<JobFire, 'kind' | 'runAttempt'> & { runAttempt?: number | undefined }} args
   * @returns {JobFire}
   */
  job: ({ name, workflow, branch, runId, jobId, url, headSha, label, commit, runAttempt }) => ({ kind: 'job', name, workflow, branch, runId, jobId, url, headSha, label, commit, ...present({ runAttempt }) }),

  /** @param {{ pr?: number | undefined, headSha?: string | undefined }} args @returns {ReviewFire} */
  review: ({ pr, headSha }) => ({ kind: 'review', ...present({ pr, headSha }) }),

  /** @param {{ pr: number, sha: string, base: string }} args @returns {ConflictsFire} */
  conflicts: ({ pr, sha, base }) => ({ kind: 'conflicts', pr, sha, base }),

  /** @param {{ counted: Count, base?: string | undefined }} args @returns {PeriodicsFire} */
  periodics: ({ counted, base }) => ({ kind: 'periodics', counted, ...present({ base }) }),

  /** @param {Omit<HookFire, 'kind'>} args @returns {HookFire} */
  hook: ({ hook, keyVersion, text, at }) => ({ kind: 'hook', hook, keyVersion, text, at }),

  /** @param {{ issue: number }} args @returns {IssueReviewFire} */
  issueReview: ({ issue }) => ({ kind: 'issueReview', issue }),

  /**
   * @param {{
   *   issue: number, about: TicketAbout, event: 'comments' | 'close' | 'edit', state: 'open' | 'closed', labels: string[],
   *   owner?: string | null | undefined, poster?: string | null | undefined, closing?: boolean | undefined,
   *   authors: string[], moved?: MovedLink | undefined,
   *   edited?: BodyEdit | null | undefined,
   * }} args
   * @returns {TicketFire}
   */
  ticket: ({ issue, about, event, state, labels, owner, poster, closing, authors, moved, edited }) => ({
    kind: 'ticket',
    issue,
    about,
    event,
    state,
    labels,
    authors,
    ...present({
      owner: owner ?? undefined,
      poster: poster ?? undefined,
      closing: closing === true ? /** @type {true} */ (true) : undefined,
      moved,
      edited: edited ?? undefined,
    }),
  }),

  /** @param {{ issue: number, session: string, authors: string[] }} args @returns {OfferFire} */
  offer: ({ issue, session, authors }) => ({ kind: 'offer', issue, session, authors }),

  /** @param {{ pr: number }} args @returns {ClosingPrFire} */
  closingPr: ({ pr }) => ({ kind: 'closingPr', pr }),

  /** @param {{ pr: number, from: string, to: string, authors: string[], closing?: true | undefined }} args @returns {PrEditFire} */
  prEdit: ({ pr, from, to, authors, closing }) => ({ kind: 'prEdit', pr, from, to, authors, ...(closing === true ? { closing } : {}) }),

  /**
   * Each title on one line and at most {@link TITLE_LIMIT} characters, so
   * any title fits the lane.
   *
   * @param {{ issue: number, blocker: Omit<Blocker, 'reason' | 'closedAt'> & { reason?: string | null | undefined, closedAt?: string | null | undefined }, pr?: ClosingPull | null | undefined, carried?: string | undefined }} args
   * @returns {UnblockedFire}
   */
  unblocked: ({ issue, blocker, pr, carried }) => ({
    kind: 'unblocked',
    issue,
    blocker: { repo: blocker.repo, number: blocker.number, title: shortTitle(blocker.title), ...present({ reason: blocker.reason ?? undefined, closedAt: blocker.closedAt ?? undefined }) },
    ...(pr === undefined || pr === null ? {} : { pr: { number: pr.number, title: shortTitle(pr.title), url: pr.url } }),
    ...(carried === undefined ? {} : { carried }),
  }),
});

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * The longest run of whole graphemes at the start of `text` that fits in
 * `limit` UTF-16 units. A grapheme at the cut is dropped whole, so neither a
 * surrogate pair nor an emoji of several code points, such as a family
 * joined by zero-width joiners, a flag or a skin tone, is split. A grapheme
 * longer than `limit` would drop everything from it on, so it is cut on a
 * code point instead, one unit short where the cut would split a pair.
 *
 * @param {string} text
 * @param {number} limit
 */
export const upTo = (text, limit) => {
  if (text.length <= limit) return text;
  let end = 0;
  for (const { index, segment } of GRAPHEMES.segment(text)) {
    if (index + segment.length > limit) {
      if (segment.length <= limit) break;
      const high = text.charCodeAt(limit - 1);
      return text.slice(0, high >= 0xD800 && high <= 0xDBFF ? limit - 1 : limit);
    }
    end = index + segment.length;
  }
  return text.slice(0, end);
};

/**
 * How many characters `text` holds, counted in code points, so an emoji
 * outside the Basic Multilingual Plane counts once rather than as two
 * UTF-16 units. An emoji built of several code points, such as a flag or
 * a family joined by zero-width joiners, still counts once per code point.
 * The notes on a cut text report this count to a person.
 *
 * @param {string} text
 */
export const chars = (text) => [...text].length;

/** The most characters of a title an `unblocked` fire carries. */
export const TITLE_LIMIT = 200;

/** @param {unknown} title */
const shortTitle = (title) => {
  const flat = String(title ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= TITLE_LIMIT ? flat : `${upTo(flat, TITLE_LIMIT - 1)}\u2026`;
};

// ── The lane message and the container override ─────────────────────────

/**
 * What a fire may weigh on the lane ({@link fireWeight}): the queue takes a
 * message of 256 KiB, and the fire shares it with its reason and the
 * receiver's context. An owner's message fire carries its prompt twice
 * (the text, the fallback). The standing line the task appends is added
 * after the lane, and costs it nothing.
 */
export const FIRE_BUDGET = 200 * 1024;

/** A fire's weight on the lane: its JSON as the lane takes it ({@link laneBody}), in bytes. @param {unknown} fire */
export const fireWeight = (fire) => Buffer.byteLength(laneBody(fire));

/**
 * The queue attributes that count the fires on the lane: visible, and in
 * flight, since a fire a dying task received but never deleted comes back
 * once its visibility timeout ends. The starter (starter-handler.mjs) and a
 * turn's sign-off wait (dispatch/real-deps.mjs sqsFires) count the same way.
 */
export const LANE_COUNTS = /** @type {const} */ (['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible']);

/**
 * The fires on the lane, from a GetQueueAttributes answer for LANE_COUNTS.
 * An attribute missing or not a count is a throw, never a quiet lane.
 *
 * @param {Record<string, string> | undefined} attributes
 * @returns {number}
 */
export const laneCount = (attributes) => LANE_COUNTS.reduce((sum, name) => {
  const count = Number(attributes?.[name]);
  if (attributes?.[name] === undefined || !Number.isInteger(count)) throw new Error(`the fire lane did not say ${name}`);
  return sum + count;
}, 0);

/**
 * The task's environment variable a fire by hand rides in: a probe, which
 * scripts/run-turn.mjs starts beside the lane. dispatch/cli.mjs runs that
 * one fire; a task without it reads the lane.
 */
export const FIRE_VARIABLE = 'DISPATCH_EVENT';

/** What ECS takes of a RunTask's overrides, in characters of JSON. */
export const OVERRIDE_CAP = 8192;

/**
 * The RunTask overrides that carry `fire` to the task's container: a probe's
 * (scripts/run-turn.mjs).
 *
 * @param {string} containerName
 * @param {unknown} fire
 */
export const containerOverride = (containerName, fire) => ({
  containerOverrides: [{ name: containerName, environment: [{ name: FIRE_VARIABLE, value: JSON.stringify(fire) }] }],
});

// ── The parser ───────────────────────────────────────────────────────────

/** A fire's numbers (issue, PR, run) are positive integers. @param {unknown} v */
const isPositiveInt = (v) => Number.isInteger(v) && Number(v) > 0;

/**
 * A dispatch fire's `on`: the issue or PR a summons is on.
 *
 * @param {unknown} v
 */
const positiveOn = (v) => {
  if (!isPositiveInt(v)) throw new Error(`a dispatch invocation's on must be a positive integer, got: ${JSON.stringify(v)}`);
  return Number(v);
};

/**
 * A dispatch fire's `author` or `writer`: one trust value.
 *
 * @param {unknown} v
 * @param {string} [field]
 */
const trustValue = (v, field = 'author') => {
  if (!isTrustValue(v)) throw new Error(`a dispatch invocation's ${field} is a trust value, got: ${JSON.stringify(v)}`);
  return v;
};

/** A GitHub login, a bot's `[bot]` suffix included: one word. */
export const LOGIN = /^[\w.[\]-]+$/;

/**
 * A dispatch fire's `assigner`: a login ({@link LOGIN}).
 *
 * @param {unknown} v
 */
const login = (v) => {
  if (typeof v !== 'string' || !LOGIN.test(v)) throw new Error(`a dispatch invocation's assigner is a login, got: ${JSON.stringify(v)}`);
  return v;
};

/**
 * A dispatch fire's `ticket`, refused unless it names the issue's state and
 * labels, and any spec owner it names is a session.
 *
 * @param {unknown} v
 * @returns {SummonedTicket}
 */
const parseSummonedTicket = (v) => {
  const t = /** @type {Record<string, unknown> | null} */ (v);
  const refuse = (/** @type {string} */ what) => { throw new Error(`a dispatch invocation's ticket ${what}, got: ${JSON.stringify(v)?.slice(0, 300)}`); };
  if (t === null || typeof t !== 'object') return refuse('is an object');
  if (t.state !== 'open' && t.state !== 'closed') refuse('state must be open or closed');
  if (!Array.isArray(t.labels) || !t.labels.every((l) => typeof l === 'string')) refuse('labels must be label names');
  if (t.owner !== undefined && !(typeof t.owner === 'string' && MESSAGE_SESSION.test(t.owner))) refuse('owner must be a session id or claude.ai/code URL');
  return {
    state: /** @type {'open' | 'closed'} */ (t.state),
    labels: [.../** @type {string[]} */ (t.labels)],
    ...(t.owner === undefined ? {} : { owner: String(t.owner) }),
  };
};

/** A full commit id. @param {unknown} v @returns {v is string} */
export const isCommit = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);

/** A branch's name, as a payload names it: one line, not empty. @param {unknown} v @returns {v is string} */
export const isBranch = (v) => typeof v === 'string' && v !== '' && !/\s/.test(v);

/**
 * A dispatch fire's scheduled run: a positive workflow id and run id, and
 * the default branch it ran on.
 *
 * @param {unknown} value
 * @returns {ScheduledRun}
 */
const parseScheduled = (value) => {
  const v = /** @type {Record<string, unknown> | null} */ (value);
  if (!isPositiveInt(v?.workflowId) || !isPositiveInt(v?.runId) || !isBranch(v?.branch)) {
    throw new Error(`a dispatch invocation's scheduled names a positive workflowId and runId, and its branch, got: ${JSON.stringify(value)}`);
  }
  for (const key of ['name', 'conclusion', 'url', 'commit']) {
    if (typeof v?.[key] !== 'string') throw new Error(`a dispatch invocation's scheduled names the run's ${key}, got: ${JSON.stringify(value)?.slice(0, 300)}`);
  }
  if (v?.path !== undefined && typeof v.path !== 'string') throw new Error(`a dispatch invocation's scheduled path is a string, got: ${JSON.stringify(v.path)}`);
  return {
    workflowId: Number(v?.workflowId),
    runId: Number(v?.runId),
    branch: /** @type {string} */ (v?.branch),
    name: String(v?.name),
    conclusion: String(v?.conclusion),
    url: String(v?.url),
    commit: String(v?.commit),
    ...(typeof v?.path === 'string' ? { path: v.path } : {}),
  };
};

/**
 * The stack's owner list, off its comma-separated
 * `DISPATCH_OWNERS`; unset is no owner. The receiver's and the task's.
 *
 * @param {string | undefined} raw
 * @returns {string[]}
 */
export const ownersOf = (raw) => (raw ?? '').split(',').map((o) => o.trim()).filter((o) => o !== '');

/**
 * Whether `account` is on the owner list, in any case.
 *
 * @param {readonly string[]} owners
 * @param {string} account
 */
export const ownerListed = (owners, account) => owners.some((o) => o.toLowerCase() === account.toLowerCase());

/**
 * A hook's name, as the config file lists it and its URL path names it:
 * lower-case letters, digits and hyphens, safe in a path.
 */
export const HOOK_NAME = /^[a-z0-9-]{1,64}$/;

/**
 * The most fires a hook takes in a clock hour when its file sets no
 * `perHour`, and for a repo the hook table has no item for yet.
 */
export const HOOK_PER_HOUR = 20;

/**
 * The largest `perHour` a hook may set. An hour's count item holds each
 * signature it counted, 64 hex characters apiece, so this keeps the item
 * under 7 KB, and a count or a refusal at most 7 write units. Governor runs
 * about 100 fires an hour in all, so a larger cap buys nothing.
 */
export const HOOK_PER_HOUR_MAX = 100;

/** The event a fire signed with a stale key version logs, at error, at the receiver or the task; `governor-hook-key-stale` pages on it. */
export const HOOK_KEY_STALE = 'hook-key-stale';

/** A repository's `owner/name`, as GitHub spells one. */
export const REPO_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * Read the fire off the raw event: a lane message's fire, a fire by hand, or
 * EventBridge's own scheduled event. Anything unrecognised is refused rather
 * than dispatched: a session costs money and attention. A fire's `repo` rides
 * along (a probe's is dropped: it touches no repo). Every fire but a probe
 * and the bare schedule fire names one, and is refused without: a
 * fire queued before the dispatcher served more than one repo is refused,
 * not read as the stack's.
 *
 * @param {unknown} event
 * @returns {Fire}
 */
export const parseFire = (event) => {
  const fire = parseKind(event);
  const { repo, counted } = /** @type {Record<string, unknown> | null} */ (event) ?? {};
  if (fire.kind === 'probe') return fire;
  if (repo === undefined) {
    if (fire.kind === 'schedule' && fire.issue === undefined && fire.freed === undefined && counted === undefined) return fire;
    throw new Error(`a ${fire.kind} fire names its repo, and this one names none: ${JSON.stringify(event)?.slice(0, 300)}`);
  }
  if (typeof repo !== 'string' || !REPO_NAME.test(repo)) throw new Error(`a fire's repo is an owner/name, got: ${JSON.stringify(repo)}`);
  // A fire of another kind may carry `counted` from a receiver that marked
  // the count on it: its own work runs, and the turn logs the mark ignored
  // (dispatch/turn.mjs).
  return { ...fire, repo };
};

/**
 * @param {unknown} event
 * @returns {Fire}
 */
const parseKind = (event) => {
  const e = /** @type {Record<string, unknown> | null} */ (event);
  if (e && e.source === 'aws.events') return { kind: 'schedule' };
  const kind = e?.kind;
  if (kind === 'probe') return { kind };
  if (kind === 'schedule') {
    if (e?.issue !== undefined && e?.freed !== undefined) {
      throw new Error(`a schedule fire names an issue or a freed one, not both: ${JSON.stringify(event)}`);
    }
    const positive = (/** @type {'issue' | 'freed'} */ key) => {
      if (!isPositiveInt(e?.[key])) {
        throw new Error(`a schedule fire's ${key} must be a positive integer, got: ${JSON.stringify(e?.[key])}`);
      }
      return Number(e?.[key]);
    };
    if (e?.label !== undefined && (e?.issue === undefined || typeof e.label !== 'string' || e.label.trim() === '')) {
      throw new Error(`a schedule fire's label names the label just added to its issue, got: ${JSON.stringify(e?.label)}`);
    }
    if (e?.carried !== undefined && (e?.freed === undefined || !isLabel(e.carried))) {
      throw new Error(`a schedule fire's carried names the label just added to its freed issue, got: ${JSON.stringify(e?.carried)}`);
    }
    if (e?.issue !== undefined) return { kind, issue: positive('issue'), ...(e?.label === undefined ? {} : { label: /** @type {string} */ (e.label) }) };
    if (e?.freed !== undefined) return { kind, freed: positive('freed'), ...(e?.carried === undefined ? {} : { carried: /** @type {string} */ (e.carried) }) };
    return { kind };
  }
  if (kind === 'dispatch') return parseDispatch(e);
  if (kind === 'message') return parseMessage(e, event);
  if (kind === 'workflow') return parseWorkflow(e);
  if (kind === 'branch-run') return parseBranchRun(e);
  if (kind === 'job') return parseJob(e);
  if (kind === 'review') {
    if (e?.pr !== undefined && !isPositiveInt(e.pr)) {
      throw new Error(`a review invocation's pr must be a positive integer, got: ${JSON.stringify(e.pr)}`);
    }
    if (e?.headSha !== undefined && !isCommit(e.headSha)) {
      throw new Error(`a review invocation's headSha must be a commit id, got: ${JSON.stringify(e.headSha)}`);
    }
    return {
      kind,
      ...(e?.pr === undefined ? {} : { pr: Number(e.pr) }),
      ...(e?.headSha === undefined ? {} : { headSha: /** @type {string} */ (e.headSha) }),
    };
  }
  if (kind === 'periodics') {
    const counted = /** @type {Count} */ (e?.counted);
    const base = e?.base;
    if (typeof counted !== 'string' || measureOf(counted) === undefined) throw new Error(`a periodics fire's counted is one of ${measureNames().join(', ')}, got: ${JSON.stringify(counted)}`);
    if (base !== undefined && (typeof base !== 'string' || base === '')) throw new Error(`a periodics fire's base is a branch name, got: ${JSON.stringify(base)}`);
    return { kind, counted, ...(base === undefined ? {} : { base }) };
  }
  if (kind === 'hook') return parseHook(e);
  if (kind === 'unblocked') return parseUnblocked(e);
  if (kind === 'ticket') return parseTicket(e);
  if (kind === 'offer') {
    if (!isPositiveInt(e?.issue)) throw new Error(`an offer invocation's issue must be a positive integer, got: ${JSON.stringify(e?.issue)}`);
    if (!(typeof e?.session === 'string' && MESSAGE_SESSION.test(e.session))) throw new Error(`an offer invocation's session must be a session id or claude.ai/code URL, got: ${JSON.stringify(e?.session)}`);
    return { kind, issue: Number(e?.issue), session: e.session, authors: authorsOf(e, 'an offer invocation') };
  }
  if (kind === 'prEdit') {
    if (!isPositiveInt(e?.pr)) throw new Error(`a prEdit invocation's pr must be a positive integer, got: ${JSON.stringify(e?.pr)}`);
    for (const key of ['from', 'to']) {
      // A URL, not a bare id: `from` is written into the PR body as its link.
      const value = e?.[key];
      if (!(typeof value === 'string' && value.startsWith('https://claude.ai/code/') && MESSAGE_SESSION.test(value))) throw new Error(`a prEdit invocation's ${key} must be a claude.ai/code session URL, got: ${JSON.stringify(e?.[key])}`);
    }
    const authors = authorsOf(e, 'a prEdit invocation');
    if (e?.closing !== undefined && e.closing !== true) throw new Error(`a prEdit invocation's closing is true or absent, got: ${JSON.stringify(e.closing)}`);
    return { kind, pr: Number(e?.pr), from: String(e?.from), to: String(e?.to), authors, ...(e?.closing === true ? { closing: /** @type {const} */ (true) } : {}) };
  }
  if (kind === 'closingPr') {
    if (!isPositiveInt(e?.pr)) throw new Error(`a closingPr invocation's pr must be a positive integer, got: ${JSON.stringify(e?.pr)}`);
    return { kind, pr: Number(e?.pr) };
  }
  // `ticketReview` is the kind's name before the feature took GitHub's
  // word: a fire queued before the deploy is read as the new kind, not
  // dead-lettered.
  if (kind === 'issueReview' || kind === 'ticketReview') {
    if (!isPositiveInt(e?.issue)) throw new Error(`an issueReview invocation's issue must be a positive integer, got: ${JSON.stringify(e?.issue)}`);
    return { kind: 'issueReview', issue: Number(e?.issue) };
  }
  if (kind === 'conflicts') {
    if (!isPositiveInt(e?.pr)) {
      throw new Error(`a conflicts invocation's pr must be a positive integer, got: ${JSON.stringify(e?.pr)}`);
    }
    if (!isCommit(e?.sha)) {
      throw new Error(`a conflicts invocation's sha must be a commit id, got: ${JSON.stringify(e?.sha)}`);
    }
    if (!isBranch(e?.base)) {
      throw new Error(`a conflicts invocation's base must name the default branch, got: ${JSON.stringify(e?.base)}`);
    }
    return { kind, pr: Number(e?.pr), sha: /** @type {string} */ (e?.sha), base: /** @type {string} */ (e?.base) };
  }
  throw new Error(`invocation has no recognised kind: ${JSON.stringify(event)}`);
};

/**
 * A dispatch fire ({@link DispatchFire}): exactly one of a prompt sent by
 * hand, a summons's facts or a red scheduled run's. The facts a summons
 * names beside it, who opened what it is on and who set it going, go only
 * with a summons.
 *
 * @param {any} e
 * @returns {DispatchFire}
 */
const parseDispatch = (e) => {
  const named = ['prompt', 'summons', 'scheduled'].filter((k) => e?.[k] !== undefined);
  if (named.length !== 1) throw new Error(`a dispatch invocation carries one of a prompt, a summons or a scheduled run, got: ${named.join(', ') || 'none'}`);
  const common = {
    kind: /** @type {const} */ ('dispatch'),
    ...(typeof e.sessionName === 'string' ? { sessionName: e.sessionName } : {}),
    ...(typeof e.model === 'string' ? { model: e.model } : {}),
  };
  const summoned = ['on', 'author', 'writer', 'assigner', 'ticket'].filter((k) => e[k] !== undefined);
  if (e.summons === undefined) {
    if (summoned.length > 0) throw new Error(`a dispatch invocation names ${summoned.join(', ')} only with a summons`);
    if (e.scheduled !== undefined) return { ...common, scheduled: parseScheduled(e.scheduled) };
    if (typeof e.prompt !== 'string' || e.prompt.trim() === '') throw new Error('a dispatch invocation\'s prompt must be text');
    return { ...common, prompt: e.prompt };
  }
  if (e.writer === undefined && e.assigner === undefined) throw new Error('a dispatch invocation\'s summons names its writer or its assigner: someone set it going');
  // Only a summons on an issue names an assigner or its ticket, and it names both the issue and its ticket.
  if (e.assigner !== undefined && e.ticket === undefined) throw new Error('a dispatch invocation\'s assigner goes only with the ticket it assigned');
  if (e.ticket !== undefined && e.on === undefined) throw new Error('a dispatch invocation\'s ticket goes only with the issue it is on');
  return {
    ...common,
    summons: /** @type {Summons} */ (parseAbout(e.summons, 'a dispatch invocation\'s summons', true)),
    ...(e.on === undefined ? {} : { on: positiveOn(e.on) }),
    ...(e.author === undefined ? {} : { author: trustValue(e.author) }),
    ...(e.writer === undefined ? {} : { writer: trustValue(e.writer, 'writer') }),
    ...(e.assigner === undefined ? {} : { assigner: login(e.assigner) }),
    ...(e.ticket === undefined ? {} : { ticket: parseSummonedTicket(e.ticket) }),
  };
};

/**
 * A message fire, refused unless it names a session it could have read out
 * of a body (or byBranch and the PR it is on), and either its text or what
 * it is about ({@link parseAbout}).
 *
 * @param {Record<string, unknown> | null} e
 * @param {unknown} event
 * @returns {MessageFire}
 */
const parseMessage = (e, event) => {
  if (e?.byBranch !== undefined) {
    if (e.byBranch !== true || e.session !== undefined) {
      throw new Error(`a message invocation names a session or byBranch: true, not both: ${JSON.stringify(event).slice(0, 300)}`);
    }
    if (!isPositiveInt(e.on)) throw new Error(`a byBranch message invocation needs the PR it is on, got: ${JSON.stringify(e.on)}`);
    if (e.poster !== undefined && !(typeof e.poster === 'string' && MESSAGE_SESSION.test(e.poster))) {
      throw new Error(`a message invocation's poster must be a session id or claude.ai/code URL, got: ${JSON.stringify(e.poster)}`);
    }
  } else if (typeof e?.session !== 'string' || !MESSAGE_SESSION.test(e.session)) {
    throw new Error(`a message invocation needs a session id or claude.ai/code URL, got: ${JSON.stringify(e?.session)}`);
  }
  if ((e?.text === undefined) === (e?.about === undefined)) throw new Error('a message invocation needs text or what it is about, not both');
  if (e.text !== undefined && (typeof e.text !== 'string' || e.text.trim() === '')) throw new Error('a message invocation needs text');
  if (e.about !== undefined && e.fallback !== undefined) throw new Error('a message invocation about an event carries a takeover, not a fallback: the task writes its prompt');
  if (e.text !== undefined && e.takeover !== undefined) throw new Error('a message invocation with its own text carries a fallback, not a takeover');
  const about = e.about === undefined ? undefined : /** @type {About} */ (parseAbout(e.about));
  if (e.on !== undefined && !isPositiveInt(e.on)) {
    throw new Error(`a message invocation's on must be a positive integer, got: ${JSON.stringify(e.on)}`);
  }
  if (e.event !== undefined && !EVENTS.has(String(e.event))) {
    throw new Error(`a message invocation's event is not one an owner hears of: ${JSON.stringify(e.event)}`);
  }
  if (e.commit !== undefined && !isCommit(e.commit)) {
    throw new Error(`a message invocation's commit must be a commit id, got: ${JSON.stringify(e.commit)}`);
  }
  if (e.closing !== undefined && e.closing !== true) {
    throw new Error(`a message invocation's closing is true or absent, got: ${JSON.stringify(e.closing)}`);
  }
  if (e.subscribed !== undefined && e.subscribed !== true) {
    throw new Error(`a message invocation's subscribed is true or absent, got: ${JSON.stringify(e.subscribed)}`);
  }
  const stale = ['merged', 'unsigned', 'closedAt'].filter((k) => e[k] !== undefined);
  if (stale.length > 0) throw new Error(`a message invocation no longer carries ${stale.join(', ')}`);
  const authors = authorsOf(e, 'a message invocation');
  if (e.offer !== undefined && !(typeof e.offer === 'string' && MESSAGE_SESSION.test(e.offer))) {
    throw new Error(`a message invocation's offer must be a session id or claude.ai/code URL, got: ${JSON.stringify(e.offer)}`);
  }
  const moved = e.moved === undefined ? undefined : parseMoved(e.moved, 'a message invocation');
  const edited = e.edited === undefined ? undefined : parseEdit(e.edited, 'a message invocation\'s edit');
  const to = e.byBranch === true
    ? { byBranch: /** @type {true} */ (true), on: Number(e.on), ...(typeof e.poster === 'string' ? { poster: e.poster } : {}) }
    : { session: /** @type {string} */ (e.session) };
  return {
    kind: 'message',
    ...to,
    ...(about === undefined ? { text: /** @type {string} */ (e.text) } : { about }),
    authors,
    ...(e.fallback === undefined ? {} : { fallback: parseFallback(e.fallback) }),
    ...(e.takeover === undefined ? {} : { takeover: parseTakeover(e.takeover) }),
    ...(e.on === undefined ? {} : { on: Number(e.on) }),
    ...(e.event === undefined ? {} : { event: /** @type {SubscriptionEvent} */ (e.event) }),
    ...(e.commit === undefined ? {} : { commit: e.commit }),
    ...(e.closing === true ? { closing: /** @type {true} */ (true) } : {}),
    ...(e.subscribed === true ? { subscribed: /** @type {true} */ (true) } : {}),
    ...(e.offer === undefined ? {} : { offer: /** @type {string} */ (e.offer) }),
    ...(moved === undefined ? {} : { moved }),
    ...(edited === undefined ? {} : { edited }),
  };
};

/** The most a post's first words run to, so a fire carrying them fits the lane. */
export const POST_WORDS_CHARS = 400;

/**
 * A post's first {@link POST_WORDS} words, or as many of them as fit in
 * {@link POST_WORDS_CHARS}, lower-cased, letters and digits only, joined by
 * single spaces. Quoting, markdown and a shell's escaping
 * fall away, so the words a session handed a tool call read the same as
 * the post GitHub sends back.
 *
 * @param {unknown} text
 * @param {number} [count]
 * @returns {string}
 */
export const postWords = (text, count = POST_WORDS) => wordsUpTo(wordsOf(text).slice(0, count));

/**
 * `words` joined by single spaces, as many whole words as fit in
 * {@link POST_WORDS_CHARS}. A word cut in half matches no post, since a
 * post's words are looked for with a space on each side. Where even the
 * first word does not fit, it is cut on a character: an empty string would
 * match every post.
 *
 * @param {string[]} words
 * @returns {string}
 */
export const wordsUpTo = (words) => {
  let length = -1;
  let n = 0;
  for (const word of words) {
    if (length + 1 + word.length > POST_WORDS_CHARS) break;
    length += 1 + word.length;
    n += 1;
  }
  return n === 0 ? upTo(words.join(' '), POST_WORDS_CHARS) : words.slice(0, n).join(' ');
};

/** How many of a post's first words a fire carries. */
export const POST_WORDS = 16;

/**
 * Every word of `text`, lower-cased, letters and digits only.
 *
 * @param {unknown} text
 * @returns {string[]}
 */
export const wordsOf = (text) => String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * A fire's `edited`, refused unless it names when the edit was made, its
 * github.com page, and its words.
 *
 * @param {unknown} raw
 * @param {string} what the fire, for the error
 * @returns {BodyEdit}
 */
const parseEdit = (raw, what) => {
  const u = /** @type {Record<string, unknown> | null} */ (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null);
  if (!(typeof u?.at === 'string' && u.at.length <= 40 && Number.isFinite(Date.parse(u.at)))) throw new Error(`${what} must say when it was made, got: ${JSON.stringify(raw)?.slice(0, 300)}`);
  if (!(typeof u.url === 'string' && u.url.length <= 300 && /^https:\/\/github\.com\/\S+$/.test(u.url))) throw new Error(`${what} must name its github.com page, got: ${JSON.stringify(u.url)?.slice(0, 300)}`);
  if (!(typeof u.words === 'string' && u.words.length <= POST_WORDS_CHARS && /^[\p{L}\p{N} ]*$/u.test(u.words))) throw new Error(`${what} must carry its words, letters and digits only`);
  return { at: u.at, url: u.url, words: u.words };
};

/**
 * A fire's `moved`, refused unless it says what the old body was, and
 * names the old owner where, and only where, a session owned it.
 *
 * @param {unknown} raw
 * @param {string} what the fire, for the error
 * @returns {MovedLink}
 */
const parseMoved = (raw, what) => {
  const m = /** @type {Record<string, unknown> | null} */ (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : null);
  if (m?.old !== 'owned' && m?.old !== 'unsigned' && m?.old !== 'person') throw new Error(`${what}'s moved must say whether the old body was owned, unsigned or a person's, got: ${JSON.stringify(raw)}`);
  if (m.old === 'owned' ? !(typeof m.from === 'string' && MESSAGE_SESSION.test(m.from)) : m.from !== undefined) {
    throw new Error(`${what}'s moved names the old owner as a session where, and only where, the old body was owned, got: ${JSON.stringify(raw)}`);
  }
  return m.old === 'owned' ? { old: 'owned', from: String(m.from) } : { old: m.old };
};

/**
 * A workflow fire, refused unless it names a workflow and the run whole:
 * the turn reads the jobs by the id, the PRs by the commit, and the ticket
 * label from the file at `path`.
 *
 * @param {Record<string, unknown> | null} e
 * @returns {WorkflowFire}
 */
const parseWorkflow = (e) => {
  const name = e?.name;
  if (typeof name !== 'string' || name.trim() === '') {
    throw new Error(`a workflow invocation must name its workflow, got: ${JSON.stringify(name)}`);
  }
  if (e?.path !== undefined && !(typeof e.path === 'string' && WORKFLOW_PATH.test(e.path))) {
    throw new Error(`a workflow invocation's path must be a file under .github/workflows, got: ${JSON.stringify(e.path)}`);
  }
  if (!isPositiveInt(e?.runId)) throw new Error(`a workflow invocation's runId must be a positive integer, got: ${JSON.stringify(e?.runId)}`);
  if (typeof e?.url !== 'string' || !e.url.startsWith('https://')) throw new Error(`a workflow invocation needs the run's url, got: ${JSON.stringify(e?.url)}`);
  if (typeof e?.conclusion !== 'string' || e.conclusion === '') throw new Error(`a workflow invocation needs the run's conclusion, got: ${JSON.stringify(e?.conclusion)}`);
  if (!isCommit(e?.headSha)) throw new Error(`a workflow invocation's headSha must be a commit id, got: ${JSON.stringify(e?.headSha)}`);
  if (!isBranch(e?.branch)) throw new Error(`a workflow invocation's branch must name the default branch, got: ${JSON.stringify(e?.branch)}`);
  if (e.event !== undefined && !(typeof e.event === 'string' && e.event !== '')) throw new Error(`a workflow invocation's event must name what started the run, got: ${JSON.stringify(e.event)}`);
  if (e.runAttempt !== undefined && !isPositiveInt(e.runAttempt)) {
    throw new Error(`a workflow invocation's runAttempt must be a positive integer, got: ${JSON.stringify(e.runAttempt)}`);
  }
  return {
    kind: 'workflow',
    name,
    ...(e.path === undefined ? {} : { path: /** @type {string} */ (e.path) }),
    branch: /** @type {string} */ (e.branch),
    ...(e.event === undefined ? {} : { event: /** @type {string} */ (e.event) }),
    runId: Number(e.runId),
    url: e.url,
    conclusion: e.conclusion,
    headSha: e.headSha,
    ...(e.runAttempt === undefined ? {} : { runAttempt: Number(e.runAttempt) }),
  };
};

/**
 * A branch-run fire, refused unless it names the run whole and a branch
 * other than main: the turn reads the jobs by the id and the session by the
 * commit.
 *
 * @param {Record<string, unknown> | null} e
 * @returns {BranchRunFire}
 */
const parseBranchRun = (e) => {
  const refuse = (/** @type {string} */ what) => { throw new Error(`a branch-run invocation's ${what}, got: ${JSON.stringify(e)?.slice(0, 300)}`); };
  if (typeof e?.name !== 'string' || e.name.trim() === '') refuse('name must name the workflow');
  if (!isPositiveInt(e?.runId)) refuse('runId must be a positive integer');
  if (typeof e?.url !== 'string' || !e.url.startsWith('https://')) refuse("url must be the run's");
  if (typeof e?.conclusion !== 'string' || e.conclusion === '') refuse("conclusion must be the run's");
  if (!isCommit(e?.headSha)) refuse('headSha must be a commit id');
  if (!isBranch(e?.branch)) refuse('branch must name it');
  if (e?.runAttempt !== undefined && !isPositiveInt(e.runAttempt)) refuse('runAttempt must be a positive integer');
  return {
    kind: 'branch-run',
    name: /** @type {string} */ (e?.name),
    runId: Number(e?.runId),
    url: /** @type {string} */ (e?.url),
    conclusion: /** @type {string} */ (e?.conclusion),
    headSha: /** @type {string} */ (e?.headSha),
    branch: /** @type {string} */ (e?.branch),
    ...(e?.runAttempt === undefined ? {} : { runAttempt: Number(e.runAttempt) }),
  };
};

/**
 * A job fire, refused unless it names the job whole and its name carries
 * the marker for the label it claims: the turn reads the run by the id for
 * its workflow file, the range by the commit, and the label is what it
 * writes.
 *
 * @param {Record<string, unknown> | null} e
 * @returns {JobFire}
 */
const parseJob = (e) => {
  const refuse = (/** @type {string} */ what) => { throw new Error(`a job invocation's ${what}, got: ${JSON.stringify(e)?.slice(0, 300)}`); };
  if (typeof e?.name !== 'string' || e.name.trim() === '') refuse('name must name the job');
  if (typeof e?.workflow !== 'string' || e.workflow.trim() === '') refuse('workflow must name the workflow');
  if (!isBranch(e?.branch)) refuse('branch must name the default branch');
  if (!isPositiveInt(e?.runId)) refuse('runId must be a positive integer');
  if (!isPositiveInt(e?.jobId)) refuse('jobId must be a positive integer');
  if (typeof e?.url !== 'string' || !e.url.startsWith('https://')) refuse("url must be the job's");
  if (!isCommit(e?.headSha)) refuse('headSha must be a commit id');
  if (!isCommit(e?.commit)) refuse('commit must be a commit id');
  if (typeof e?.label !== 'string' || shippingJob(e?.name)?.label !== e.label) refuse('label must be the one its name carries');
  if (e?.runAttempt !== undefined && !isPositiveInt(e.runAttempt)) refuse('runAttempt must be a positive integer');
  return {
    kind: 'job',
    name: /** @type {string} */ (e?.name),
    workflow: /** @type {string} */ (e?.workflow),
    branch: /** @type {string} */ (e?.branch),
    runId: Number(e?.runId),
    jobId: Number(e?.jobId),
    url: /** @type {string} */ (e?.url),
    headSha: /** @type {string} */ (e?.headSha),
    label: /** @type {string} */ (e?.label),
    commit: /** @type {string} */ (e?.commit),
    ...(e?.runAttempt === undefined ? {} : { runAttempt: Number(e.runAttempt) }),
  };
};

/**
 * A hook fire, refused unless it names a hook the file could list, a
 * positive key version, the caller's text and when it was taken. One that
 * carries a prompt is refused: the prompt is the file's, never the caller's.
 *
 * @param {Record<string, unknown> | null} e
 * @returns {HookFire}
 */
const parseHook = (e) => {
  const refuse = (/** @type {string} */ what) => { throw new Error(`a hook invocation's ${what}, got: ${JSON.stringify({ ...e, text: undefined })?.slice(0, 300)}`); };
  if (e?.prompt !== undefined) refuse('prompt is the config file\'s, so it carries none');
  if (typeof e?.hook !== 'string' || !HOOK_NAME.test(e.hook)) refuse('hook must be a hook name');
  if (!isPositiveInt(e?.keyVersion)) refuse('keyVersion must be a positive integer');
  if (typeof e?.text !== 'string' || e.text.trim() === '') refuse('text must be the caller\'s');
  if (typeof e?.at !== 'string' || !Number.isFinite(Date.parse(e.at))) refuse('at must be when the receiver took it');
  return { kind: 'hook', hook: /** @type {string} */ (e?.hook), keyVersion: Number(e?.keyVersion), text: /** @type {string} */ (e?.text), at: /** @type {string} */ (e?.at) };
};

/** A title an `unblocked` fire carries: one line, not empty, short. @param {unknown} v @returns {v is string} */
const isTitle = (v) => typeof v === 'string' && v.trim() !== '' && v.length <= TITLE_LIMIT && !/[\r\n]/.test(v);

/** The longest label name a fire carries: GitHub's own limit is 50. */
const LABEL_LIMIT = 100;

/** Whether `v` is a label name a fire may carry: text on one line, not blank. @param {unknown} v */
const isLabel = (v) => typeof v === 'string' && v.trim() !== '' && v.length <= LABEL_LIMIT && !/[\r\n]/.test(v);

/**
 * An unblocked fire, refused unless it names the ticket and the blocker
 * whole, and the closing PR whole where it names one.
 *
 * @param {Record<string, unknown> | null} e
 * @returns {UnblockedFire}
 */
const parseUnblocked = (e) => {
  const refuse = (/** @type {string} */ what) => { throw new Error(`an unblocked invocation's ${what}, got: ${JSON.stringify(e)?.slice(0, 300)}`); };
  if (!isPositiveInt(e?.issue)) refuse('issue must be a positive integer');
  const b = /** @type {Record<string, unknown> | null} */ (e?.blocker ?? null);
  if (b === null || typeof b !== 'object' || typeof b.repo !== 'string' || !REPO_NAME.test(b.repo) || !isPositiveInt(b.number) || !isTitle(b.title)) refuse('blocker must name its repo, number and title');
  if (b?.reason !== undefined && !(typeof b.reason === 'string' && /^[a-z_]{1,40}$/.test(b.reason))) refuse('blocker reason must be a close reason');
  if (b?.closedAt !== undefined && !(typeof b.closedAt === 'string' && b.closedAt.length <= 40 && Number.isFinite(Date.parse(b.closedAt)))) refuse('blocker closedAt must be when it closed');
  const p = /** @type {Record<string, unknown> | null | undefined} */ (e?.pr);
  if (p !== undefined && (p === null || typeof p !== 'object' || !isPositiveInt(p.number) || !isTitle(p.title) || typeof p.url !== 'string' || !/^https:\/\/github\.com\/\S+$/.test(p.url))) refuse('pr must name its number, title and github.com url');
  if (e?.carried !== undefined && !isLabel(e.carried)) refuse('carried must name a label');
  const blocker = /** @type {Record<string, unknown>} */ (b);
  return {
    kind: 'unblocked',
    issue: Number(e?.issue),
    blocker: { repo: String(blocker.repo), number: Number(blocker.number), title: String(blocker.title), ...(blocker.reason === undefined ? {} : { reason: String(blocker.reason) }), ...(blocker.closedAt === undefined ? {} : { closedAt: String(blocker.closedAt) }) },
    ...(p === undefined ? {} : { pr: { number: Number(p?.number), title: String(p?.title), url: String(p?.url) } }),
    ...(e?.carried === undefined ? {} : { carried: String(e.carried) }),
  };
};

/**
 * A ticket fire, refused unless it names the issue, the text, the event and
 * the issue's state and labels, and each session it names is a session.
 *
 * @param {Record<string, unknown> | null} e
 * @returns {TicketFire}
 */
const parseTicket = (e) => {
  const refuse = (/** @type {string} */ what) => { throw new Error(`a ticket invocation's ${what}, got: ${JSON.stringify(e)?.slice(0, 300)}`); };
  if (!isPositiveInt(e?.issue)) refuse('issue must be a positive integer');
  if (e?.event !== 'comments' && e?.event !== 'close' && e?.event !== 'edit') refuse('event must be comments, close or edit');
  if (e?.text !== undefined) refuse('text goes on no ticket fire: it carries what happened as facts');
  const about = /** @type {About} */ (parseAbout(e?.about, 'a ticket invocation\'s about'));
  if (!TICKET_ABOUT[/** @type {'comments' | 'close' | 'edit'} */ (e?.event)](about)) refuse(`about must tell of its event, ${e?.event}, on an issue`);
  // The roles are found for `issue`, so the facts they read name it too.
  if (about.ref.number !== undefined && about.ref.number !== Number(e?.issue)) refuse(`about must name its issue, ${e?.issue}`);
  if (e?.state !== 'open' && e?.state !== 'closed') refuse('state must be open or closed');
  if (!Array.isArray(e?.labels) || !e.labels.every((l) => typeof l === 'string')) refuse('labels must be label names');
  for (const key of /** @type {const} */ (['builder', 'displaced'])) {
    if (e?.[key] !== undefined) refuse(`${key} goes on no ticket fire`);
  }
  for (const key of /** @type {const} */ (['unsigned', 'closedAt'])) {
    if (e?.[key] !== undefined) refuse(`${key} no longer goes on a ticket fire`);
  }
  for (const key of /** @type {const} */ (['owner', 'poster'])) {
    if (e?.[key] !== undefined && !(typeof e[key] === 'string' && MESSAGE_SESSION.test(e[key]))) refuse(`${key} must be a session id or claude.ai/code URL`);
  }
  if (e?.closing !== undefined && e.closing !== true) refuse('closing must be true or absent');
  const authors = authorsOf(e, 'a ticket invocation');
  if (e?.moved !== undefined && e.event !== 'edit') refuse('moved goes only on an edit');
  const moved = e?.moved === undefined ? undefined : parseMoved(e.moved, 'a ticket invocation');
  if (e?.edited !== undefined && e.event !== 'edit') refuse('edited goes only on an edit');
  const edited = e?.edited === undefined ? undefined : parseEdit(e.edited, 'a ticket invocation\'s edit');
  const t = /** @type {Record<string, unknown>} */ (e);
  return {
    kind: 'ticket',
    issue: Number(t.issue),
    about: /** @type {TicketAbout} */ (about),
    event: /** @type {'comments' | 'close' | 'edit'} */ (t.event),
    state: /** @type {'open' | 'closed'} */ (t.state),
    labels: [.../** @type {string[]} */ (t.labels)],
    authors,
    ...(t.owner === undefined ? {} : { owner: String(t.owner) }),
    ...(t.poster === undefined ? {} : { poster: String(t.poster) }),
    ...(t.closing === true ? { closing: /** @type {true} */ (true) } : {}),
    ...(moved === undefined ? {} : { moved }),
    ...(edited === undefined ? {} : { edited }),
  };
};

/**
 * Whether a ticket fire's facts tell of its event: a comment on an issue,
 * the issue closed or reopened, or its body edited.
 *
 * @type {Record<'comments' | 'close' | 'edit', (about: About) => boolean>}
 */
const TICKET_ABOUT = {
  comments: (a) => a.what === 'comment' && !a.pr,
  close: (a) => a.what === 'issue' && (a.action === 'closed' || a.action === 'reopened'),
  edit: (a) => a.what === 'edit',
};

/** What an `issues` delivery a message is about may be. */
const ISSUE_ACTIONS = new Set(['labeled', 'unlabeled', 'closed', 'reopened']);

/**
 * A record of `raw`, or null where it is not one.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
const recordOf = (raw) => (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, unknown>} */ (raw) : null);

/**
 * The fields of `r` named in `keys` that are strings, each refused where it
 * is present and not one.
 *
 * @param {Record<string, unknown>} r
 * @param {readonly string[]} keys
 * @param {string} what
 * @returns {Record<string, string>}
 */
const stringsOf = (r, keys, what) => Object.fromEntries(keys.filter((k) => r[k] !== undefined).map((k) => {
  if (typeof r[k] !== 'string') throw new Error(`${what}'s ${k} must be a string, got: ${JSON.stringify(r[k])?.slice(0, 300)}`);
  return [k, /** @type {string} */ (r[k])];
}));

/**
 * `r[key]`, refused unless it is true or false.
 *
 * @param {Record<string, unknown>} r
 * @param {string} key
 * @param {string} what
 */
const flagOf = (r, key, what) => {
  if (typeof r[key] !== 'boolean') throw new Error(`${what}'s ${key} must be true or false, got: ${JSON.stringify(r[key])}`);
  return /** @type {boolean} */ (r[key]);
};

/**
 * What a message is about ({@link About}), refused unless each fact its
 * kind needs is there and of its type.
 *
 * @param {unknown} raw
 * @param {string} [what] the fire's field, as a refusal names it
 * @param {boolean} [summons] what summoned a session ({@link Summons}),
 *   which only a written post or an issue's body (`body`) does
 * @returns {About | Summons}
 */
const parseAbout = (raw, what = 'a message invocation\'s about', summons = false) => {
  const a = recordOf(raw);
  if (a === null) throw new Error(`${what} must be a record, got: ${JSON.stringify(raw)?.slice(0, 300)}`);
  const r = recordOf(a.ref);
  if (r === null) throw new Error(`${what} must name the issue or PR it is on, got: ${JSON.stringify(a.ref)?.slice(0, 300)}`);
  if (r.number !== undefined && !isPositiveInt(r.number)) throw new Error(`${what}'s ref number must be a positive integer, got: ${JSON.stringify(r.number)}`);
  const ref = { ...(r.number === undefined ? {} : { number: Number(r.number) }), ...stringsOf(r, ['title', 'url'], `${what}'s ref`) };
  if (a.unsigned !== undefined && a.unsigned !== true) throw new Error(`${what}'s unsigned is true or absent, got: ${JSON.stringify(a.unsigned)}`);
  const unsigned = a.unsigned === true ? { unsigned: /** @type {true} */ (true) } : {};
  /** The post's author, its URL and the excerpt of it the receiver cut. */
  const post = () => {
    const w = recordOf(a.author);
    if (w === null || !isTrustValue(w.kind)) throw new Error(`${what}'s author must carry a trust value, got: ${JSON.stringify(a.author)?.slice(0, 300)}`);
    if (typeof a.excerpt !== 'string') throw new Error(`${what}'s excerpt must be a string, got: ${JSON.stringify(a.excerpt)?.slice(0, 300)}`);
    return { ...stringsOf(a, ['url'], what), author: { ...stringsOf(w, ['login'], `${what}'s author`), kind: w.kind }, excerpt: a.excerpt, ...unsigned };
  };
  if (summons && !SUMMONED.has(String(a.what))) throw new Error(`${what} is not a post that summons a session: ${JSON.stringify(a.what)}`);
  switch (a.what) {
    case 'body': {
      if (!summons) break;
      const labels = a.labels;
      if (!Array.isArray(labels) || !labels.every((l) => typeof l === 'string')) throw new Error(`${what}'s labels must be a list of names, got: ${JSON.stringify(labels)?.slice(0, 300)}`);
      return { what: 'body', ref, labels: /** @type {string[]} */ (labels), ...post() };
    }
    case 'comment':
      return { what: 'comment', ref, pr: flagOf(a, 'pr', what), open: flagOf(a, 'open', what), ...post() };
    case 'review comment':
      if (typeof a.path !== 'string') throw new Error(`${what}'s path must be a string, got: ${JSON.stringify(a.path)}`);
      if (a.line !== undefined && !isPositiveInt(a.line)) throw new Error(`${what}'s line must be a positive integer, got: ${JSON.stringify(a.line)}`);
      return { what: 'review comment', ref, ...stringsOf(a, ['head'], what), path: a.path, ...(a.line === undefined ? {} : { line: Number(a.line) }), ...post() };
    case 'review':
      return { what: 'review', ref, ...stringsOf(a, ['head', 'state'], what), ...post() };
    case 'push':
      if (typeof a.compare !== 'string') throw new Error(`${what}'s compare must be a string, got: ${JSON.stringify(a.compare)}`);
      return { what: 'push', ref, ...stringsOf(a, ['head', 'by'], what), compare: a.compare };
    case 'close': {
      const m = a.merge === undefined ? undefined : recordOf(a.merge);
      if (m === null || (m !== undefined && (!isBranch(m.at) || (m.into !== undefined && !isBranch(m.into))))) {
        throw new Error(`${what}'s merge must name the commit or branch it landed at, and the branch it landed on where it names one, got: ${JSON.stringify(a.merge)?.slice(0, 300)}`);
      }
      const merged = flagOf(a, 'merged', what);
      if (m !== undefined && !merged) throw new Error(`${what} carries a merge only where the PR merged`);
      return {
        what: 'close', ref, merged, ...stringsOf(a, ['by'], what),
        ...(m === undefined ? {} : { merge: { at: /** @type {string} */ (m.at), ...(m.into === undefined ? {} : { into: /** @type {string} */ (m.into) }) } }),
      };
    }
    case 'issue':
      if (!ISSUE_ACTIONS.has(String(a.action))) throw new Error(`${what}'s action is not one an issue's owner hears of: ${JSON.stringify(a.action)}`);
      return { what: 'issue', ref, action: /** @type {IssueAction} */ (a.action), ...stringsOf(a, ['label', 'target', 'reason', 'by'], what), open: flagOf(a, 'open', what) };
    case 'edit':
      return { what: 'edit', ref, ...stringsOf(a, ['by'], what) };
  }
  throw new Error(`${what} is not an event a message tells of: ${JSON.stringify(a.what)}`);
};

/** What may summon a session ({@link Summons}). */
const SUMMONED = new Set(['comment', 'review comment', 'review', 'body']);

/**
 * A message's takeover ({@link Takeover}).
 *
 * @param {unknown} raw
 * @returns {Takeover}
 */
const parseTakeover = (raw) => {
  const t = recordOf(raw);
  if (t === null) throw new Error(`a message invocation's takeover must be a record, got: ${JSON.stringify(raw)?.slice(0, 300)}`);
  return stringsOf(t, ['sessionName'], 'a message invocation\'s takeover');
};

/**
 * A message's fallback, refused unless it names a prompt: a fallback with
 * nothing to start would report a refused message as answered.
 *
 * @param {unknown} raw
 * @returns {Fallback}
 */
const parseFallback = (raw) => {
  const f = /** @type {Record<string, unknown> | null} */ (raw);
  if (!f || typeof f !== 'object' || typeof f.prompt !== 'string' || f.prompt.trim() === '') {
    throw new Error(`a message invocation's fallback needs a prompt, got: ${JSON.stringify(raw)}`);
  }
  if (f.issue !== undefined && !isPositiveInt(f.issue)) {
    throw new Error(`a message invocation's fallback names an issue that is not a positive integer: ${JSON.stringify(f.issue)}`);
  }
  return {
    prompt: f.prompt,
    ...(typeof f.sessionName === 'string' ? { sessionName: f.sessionName } : {}),
    ...(f.issue === undefined ? {} : { issue: Number(f.issue) }),
  };
};
