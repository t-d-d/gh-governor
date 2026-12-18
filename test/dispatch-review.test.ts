/**
 * The PR review: the task's `review` turn runs the `pr-review`
 * skill over a PR, through `claude -p` under the stored login, and acts on
 * the answer: a pass merges, a conflict and a fail comment. The verdict in
 * the state table names the head and the body just reviewed, so the same PR
 * is not read twice, and a fail on the same test, or a conflict after a conflict,
 * edits the last comment instead of posting again.
 *
 * Every I/O is injected: GitHub, the CLI, the drop box, the clock.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DEADLINE_MS, exitCodeFor } from '../dispatch/cli.mjs';
import { LAUNCH_TIMEOUT_MS, MESSAGE_CEILING, MESSAGE_TIMEOUT_MS, REVIEW_CHECK_MS, run as runNamed } from '../dispatch/turn.mjs';
import { redactTranscript } from '../dispatch/real-deps.mjs';
import { RESERVE_MS, latestStart } from '../dispatch/clock.mjs';
import { CONFIG_PATH, readConfig, resolveFiles } from '../dispatch/repo-config.mjs';
import { standingLine } from '../dispatch/deliveries.mjs';
import { ANSWER_SCHEMA, PR_FRAME, parseReview, readDigest } from '../dispatch/checklist.mjs';
import { bodyDigest, reviewMarker } from '../dispatch/pr-body.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { asksOwner, commentKey, commentText, mergeConflictText } from '../dispatch/webhook/review-comment.mjs';
import { routeEvent } from '../dispatch/webhook/route.mjs';
import { markOwnerUnknown, relinkSession, sessionNamedIn } from '../dispatch/webhook/subscribe.mjs';
import { subscribeLine } from './helpers/subscribe-line.ts';
import { FIRE_BUDGET, fireWeight } from '../dispatch/webhook/fire.mjs';
import { ownerMessage, proseDigest } from '../dispatch/review.mjs';
import { APP_ID, BODY, DEPENDABOT_COMMIT, FILES, HEAD, IAM, MERGE_BASE, PASS, REPO, SKILL, cliOutput, dependabotRow, pullRow } from './helpers/dispatch-review-fixtures.ts';
import type { Answer, FileRow, Pull, PullCommit, TicketRow } from './helpers/dispatch-review-fixtures.ts';
import { factoryFile } from './helpers/factory.ts';
import type { PathDeps } from './helpers/test-deps.ts';
import { switched } from './helpers/governor-file.ts';
import { githubReader } from '../scripts/lib/github-app.mjs';
import { REVIEW, authorKind, lets } from '../dispatch/trust.mjs';

const NOW = Date.parse('2026-09-26T12:00:00Z');
const MOVED = 'ffffffffffffffffffffffffffffffffffffffff';

const LOGIN = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'sk-ant-oat01-a',
    refreshToken: 'sk-ant-ort01-r',
    expiresAt: NOW + 3_600_000,
    refreshTokenExpiresAt: NOW + 30 * 86_400_000,
    scopes: ['user:profile', 'user:inference', 'user:sessions:claude_code'],
  },
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const COSTS: Answer = { conclusion: 'failure', test: 3, reason: 'the description names no cost for the new module' };

/** A neutral naming a doubt and no failed test, as this repo's checklist concludes for a change that is neither a simplification nor a correction. */
const DOUBT: Answer = { conclusion: 'neutral', reason: 'the description says the change alters how a review is answered, so it is neither a simplification nor a correction' };

type Thread = { id: number; body: string; created_at: string; ours: boolean };

/** A PR's verdict item in the state table, as the review reads it. */
type Verdict = { headSha: string, bodySha: string, readSha: string | null, pass: { reason: string, at: string } | null, again: boolean, at: string, owed?: Owed | null, proseSha?: string };

/** An owner's message a review could not queue, kept on its verdict for the next review turn. */
type Owed = { comment: string, message: { kind: string, text: string, on: number, fallback?: unknown }, tries: number };

/**
 * The item a review put in the state table beside its comment, over
 * `over`: the head and the body it read, no read digest and no pass. A test
 * that seeds a thread with governor's comment seeds this beside it, as the
 * review reads its verdict from the table and never from the comment.
 */
const itemAt = (head = HEAD, over: Partial<Verdict> = {}): Verdict => ({ headSha: head, bodySha: sha256(BODY), readSha: null, pass: null, again: false, at: '2026-09-26T11:00:00.000Z', ...over });

/** The item the last review in `h` wrote, as a later turn reads it back. */
const writtenBy = (h: { verdictWrites: Array<{ verdict: Omit<Verdict, 'at'> }> }): Verdict => ({ ...h.verdictWrites.at(-1)!.verdict, at: '2026-09-26T11:00:00.000Z' });

/** The factory's CI workflow, as its file's `workflows.ci` names it. */
const CI = '.github/workflows/ci.yml';
type CiRun = { id: number, path: string, status: string, conclusion: string | null, event: string, head_branch: string | null, head_sha: string, html_url: string, created_at: string };
/** A run of the factory's CI at the PR's head, ended green, over `over`. */
const ciRun = (over: Partial<CiRun> = {}): CiRun => ({
  id: 900, path: CI, status: 'completed', conclusion: 'success', event: 'pull_request', head_branch: 'claude/x', head_sha: HEAD, html_url: `https://github.com/${REPO}/actions/runs/900`, created_at: '2026-09-26T11:00:00Z', ...over,
});

type CheckRow = { name: string, state: 'red' | 'green' | 'pending', app?: string };
type ListedEntry = string | { name: string, app: string };
const entryName = (entry: ListedEntry): string => (typeof entry === 'string' ? entry : entry.name);
/** The checks the factory's `prReview.requireChecks` lists, each green. */
const LISTED: CheckRow[] = (JSON.parse(factoryFile(CONFIG_PATH)).prReview.requireChecks as ListedEntry[])
  .map((entry) => (typeof entry === 'string' ? { name: entry, state: 'green' as const } : { name: entry.name, state: 'green' as const, app: entry.app }));
/**
 * The factory's listed checks that `config` still lists, posted green at
 * every head unless a test names a check of the same name, so a review over
 * the factory's own file is not held waiting for them. A repo whose file
 * does not list them gets none, so a test of a check not posted there is
 * not met by a green one it never wrote.
 */
const listedIn = (config: string): CheckRow[] => {
  const entries = (JSON.parse(config).prReview?.requireChecks ?? []) as ListedEntry[];
  return LISTED.filter((l) => entries.some((e) => entryName(e) === l.name));
};
const withListed = (checks: CheckRow[], listed: CheckRow[]): CheckRow[] => [...checks, ...listed.filter((l) => !checks.some((c) => c.name === l.name))];

const harness = (over: {
  pulls?: Record<number, Pull | Pull[]>,
  open?: Array<{ number: number, draft: boolean, body?: string, headSha?: string }>,
  thread?: Thread[],
  /** Each PR's own thread, over `thread`. */
  threads?: Record<number, Thread[]>,
  answers?: Answer[] | ((prompt: string) => string),
  merge?: () => Promise<{ merged: boolean, sha: string }>,
  now?: () => number,
  /** What `claude -p --cloud` prints for a send into a session. */
  sent?: string,
  /** The send rejects: a spawn that never started, or one past its budget. */
  sendThrows?: boolean,
  launched?: number,
  files?: FileRow[],
  /** The PR's commits, oldest first. */
  commits?: PullCommit[],
  /** A ticket's fields over the default open `mode: afk` one, null for an issue that does not exist, or the HTTP status its read fails with. */
  tickets?: Record<number, Partial<TicketRow> | null | number>,
  /** Each file's text by `<commit>:<path>`; a read of any other fails, as GitHub's 404 does. */
  texts?: Record<string, string>,
  /** The repo's config file, the factory's by default; its checklist file reads as SKILL. */
  config?: string,
  /** The repo's default branch, `main` by default. */
  base?: string,
  /** The checks the base requires, and the checks at the head. */
  required?: string[],
  checks?: CheckRow[],
  /** The checks at each head, over `checks`. */
  checksAt?: (sha: string) => CheckRow[],
  /** Governor's own latest `governor` run at the head, with its title: none by default. */
  own?: { state: 'red' | 'green' | 'pending', title: string } | null,
  /** The runs the CI workflow's list answers at the head: one green run of the factory's `ci.yml` at HEAD by default. */
  ciRuns?: CiRun[],
  /** The check write: GitHub's refusal, for one that throws. */
  checkRun?: (run: { name: string, sha: string, state: string, title: string, summary: string, url: string }) => Promise<void>,
  /** The comment write: GitHub's refusal, for one that throws. */
  comment?: () => Promise<void>,
  /** The sessions the state table says governor started; a string is the error its read fails with. */
  started?: string[] | string,
  /**
   * Each PR's verdict item in the state table, null for none. A PR not
   * named has the item the review that wrote its thread's last marker
   * comment would have put. A string is the error the read fails with.
   */
  verdicts?: Record<number, Verdict | null> | string,
  /** The error the verdict's write fails with. */
  verdictWrite?: string,
  /**
   * The fire lane's refusal, for an enqueue that throws; null for a turn
   * with no lane. A list answers each enqueue in turn: a string refuses it,
   * undefined queues it.
   */
  enqueue?: string | null | Array<string | undefined>,
  /** The sessions list's rows, none by default: no session holds any branch. A string is the error the list fails with. */
  rows?: unknown[] | string,
  /** The PR body write: GitHub's refusal, for one that throws. */
  updatePull?: () => Promise<void>,
} = {}) => {
  const checkRuns: Array<{ name: string, sha: string, state: string, title: string, summary: string, url: string }> = [];
  /** How many enqueues the turn has made, to answer a list of refusals in order. */
  let enqueues = 0;
  /** The review's writes in the order made: each check by its state, the merge, the comment. */
  const writes: string[] = [];
  const comments: Array<{ issue: number, body: string }> = [];
  const commentEdits: Array<{ id: number, body: string }> = [];
  const merges: Array<{ pr: number, sha: string }> = [];
  const judged: Array<{ system: string, prompt: string, schema: unknown, model?: string, effort?: string }> = [];
  const transcripts: Array<{ sessionId: string, pr: number }> = [];
  const messages: unknown[] = [];
  const launches: unknown[] = [];
  /** The fires the turn queued on its lane, with their deduplication ids. */
  const queued: Array<{ message: { fire: Fire & { repo?: string, byBranch?: true, authors?: string[] }, reason: string }, dedupId: string }> = [];
  const logged: Array<{ event: string, [key: string]: unknown }> = [];
  const reads: number[] = [];
  const requiredReads: string[] = [];
  const baseReads: Array<[string, string]> = [];
  const fileReads: string[] = [];
  const readerRepos: string[] = [];
  const sessionsRead: string[] = [];
  const threadReads: number[] = [];
  const verdictWrites: Array<{ repo: string, pr: number, read: Verdict | null, verdict: Omit<Verdict, 'at'> }> = [];
  const ciReads: Array<[string, string]> = [];
  /** Each PR body governor wrote, in order. */
  const bodyWrites: Array<{ pr: number, body: string }> = [];
  /** Each PR's body as the last write left it, over its row's. */
  const bodies = new Map<number, string>();
  const pulls = over.pulls ?? { 767: pullRow() };
  const answers = over.answers ?? [PASS];
  let judgedCount = 0;
  const reader = {
    // No run but the CI workflow's at the head holds a merge, so the review reads no runs list.
    workflowRuns: async (file: string) => { throw new Error(`the review read the runs of ${file}: only the CI workflow's run at the head holds a merge`); },
    ciRuns: async (path: string, sha: string) => { ciReads.push([path, sha]); return over.ciRuns ?? [ciRun()]; },
    openPulls: async () => over.open ?? [],
    defaultBranch: async () => over.base ?? 'main',
    requiredChecks: async (branch: string) => { requiredReads.push(branch); return over.required ?? []; },
    checksAt: async (sha: string) => withListed(over.checksAt?.(sha) ?? over.checks ?? [], listedIn(over.config ?? factoryFile(CONFIG_PATH))),
    ownCheck: async () => over.own ?? null,
    checkRun: async (run: { name: string, sha: string, state: string, title: string, summary: string, url: string }) => {
      if (over.checkRun) await over.checkRun(run);
      checkRuns.push(run);
      writes.push(`check ${run.state}`);
    },
    pullRequest: async (n: number) => {
      reads.push(n);
      const rows = pulls[n];
      if (rows === undefined) throw Object.assign(new Error(`GET /pulls/${n} failed: 404`), { status: 404 });
      const written = bodies.get(n);
      if (!Array.isArray(rows)) return written === undefined ? rows : { ...rows, body: written };
      // Each read the next row, the last one for good: GitHub computing mergeable.
      const seen = reads.filter((r) => r === n).length;
      const row = rows[Math.min(seen - 1, rows.length - 1)]!;
      return written === undefined ? row : { ...row, body: written };
    },
    pullFiles: async () => over.files ?? FILES,
    pullCommits: async () => over.commits ?? [DEPENDABOT_COMMIT],
    mergeBase: async (base: string, head: string) => { baseReads.push([base, head]); return MERGE_BASE; },
    fileAt: async (path: string, ref: string) => {
      fileReads.push(`${ref}:${path}`);
      const text = over.texts?.[`${ref}:${path}`];
      if (text === undefined) throw Object.assign(new Error(`GET /contents/${path}?ref=${ref} failed: 404`), { status: 404 });
      return text;
    },
    ticket: async (n: number) => {
      const row = over.tickets?.[n];
      if (row === null || typeof row === 'number') {
        const status = row ?? 404;
        throw Object.assign(new Error(`GET /issues/${n} failed: ${status}`), { status });
      }
      return { number: n, title: `Ticket ${n}`, body: '## Acceptance criteria\n\n- It reviews.', state: 'open', labels: ['mode: afk', 'type: nfr', 'workflow: under development'], pull: false, association: 'MEMBER', ...row };
    },
    allComments: async (n: number) => { threadReads.push(n); return over.threads?.[n] ?? over.thread ?? []; },
    comment: async (issue: number, body: string) => { if (over.comment) await over.comment(); comments.push({ issue, body }); writes.push('comment'); },
    updateComment: async (id: number, body: string) => { commentEdits.push({ id, body }); },
    // The send path's reads: the standing line, a fallback's marker and relink.
    openNaming: async () => [],
    comments: async () => [],
    pull: async (n: number) => {
      const rows = pulls[n];
      const row = Array.isArray(rows) ? rows.at(-1) : rows;
      return { number: n, body: bodies.get(n) ?? row?.body ?? BODY, head: 'claude/x', defaultBranch: 'main', open: true, author: 'tdickinson', association: 'OWNER', bot: false };
    },
    updatePull: async (n: number, { body }: { body: string }) => {
      if (over.updatePull) await over.updatePull();
      bodyWrites.push({ pr: n, body });
      bodies.set(n, body);
    },
    merge: async (pr: number, { sha }: { sha: string }) => {
      merges.push({ pr, sha });
      writes.push('merge');
      return over.merge ? over.merge() : { merged: true, sha: 'm' };
    },
  };
  const deps: PathDeps = {
    github: {
      owners: ['acme'],
      installations: async () => [{ account: 'acme', repos: [REPO] }],
      repo: (repo: string) => ({
        token: async () => 'ghs_t',
        reader: async () => { readerRepos.push(repo); return reader; },
        configFile: async (path = CONFIG_PATH) => (path === CONFIG_PATH ? over.config ?? factoryFile(CONFIG_PATH) : SKILL),
      }),
    },
    anthropic: {
      sessions: {
        list: async () => {
          if (typeof over.rows === 'string') throw new Error(over.rows);
          return { data: over.rows ?? [] };
        },
        get: async () => null,
      },
    },
    parameters: {},
    cli: {
      secret: { get: async () => LOGIN, put: async () => {} },
      workspace: { prepare: () => {}, writeLogin: () => {}, readLogin: () => LOGIN, useAccount: () => {} },
      launch: async (l: unknown) => { launches.push(l); return { status: over.launched ?? 0, output: 'https://claude.ai/code/session_01FRESH' }; },
      probe: async () => ({ ok: true, detail: '' }),
      message: async (m: unknown) => { messages.push(m); if (over.sendThrows) throw new Error('the launcher for session_01OWNER ran past 360000 ms'); return { status: 0, output: over.sent ?? '{"ok":true,"session_id":"session_01OWNER","url":"https://claude.ai/code/session_01OWNER"}' }; },
      review: async (r: { system: string, prompt: string, schema: unknown, model?: string, effort?: string }) => {
        judged.push(r);
        judgedCount += 1;
        if (typeof answers === 'function') return { status: 0, output: answers(r.prompt) };
        const answer = answers[Math.min(judgedCount - 1, answers.length - 1)]!;
        return { status: 0, output: cliOutput(answer, `sess-${judgedCount}`) };
      },
      transcript: async (t: { sessionId: string, pr: number }) => { transcripts.push(t); return { key: `drop/dispatch/2026-09-26/pr-review-${t.pr}-${t.sessionId}.jsonl.gz` }; },
    },
    state: {
      table: {
        startedSession: async (session: string) => {
          sessionsRead.push(session);
          if (typeof over.started === 'string') throw new Error(over.started);
          return (over.started ?? []).includes(session);
        },
        verdict: async (_repo: string, pr: number) => {
          if (typeof over.verdicts === 'string') throw new Error(over.verdicts);
          // A verdict this turn wrote is the one a later read in it finds.
          const written = verdictWrites.filter((w) => w.pr === pr).at(-1);
          if (written !== undefined) return { ...written.verdict, at: `written-${verdictWrites.length}` };
          if (over.verdicts !== undefined && pr in over.verdicts) return over.verdicts[pr] ?? null;
          return null;
        },
        recordVerdict: async (repo: string, pr: number, read: Verdict | null, verdict: Omit<Verdict, 'at'>) => {
          if (over.verdictWrite !== undefined) throw new Error(over.verdictWrite);
          verdictWrites.push({ repo, pr, read, verdict });
          return true;
        },
      },
      // Every turn writes its repo's hooks for the receiver; a failed write fails the turn.
      hooks: { publish: async () => true },
    },
    lane: {
      enqueue: over.enqueue === null ? undefined : async (message: never, dedupId: string) => {
        const refusal = Array.isArray(over.enqueue) ? over.enqueue[enqueues] : over.enqueue;
        enqueues += 1;
        if (typeof refusal === 'string') throw new Error(refusal);
        queued.push({ message, dedupId });
        return `m-${queued.length}`;
      },
    },
    task: {},
    time: {
      now: over.now ?? (() => NOW),
      sleep: async () => {},
      launchTimeoutMs: LAUNCH_TIMEOUT_MS,
      messageTimeoutMs: MESSAGE_TIMEOUT_MS,
    },
    limits: { cap: 2, messageCeiling: MESSAGE_CEILING },
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
  };
  return { deps, bodyWrites, bodies, sessionsRead, threadReads, verdictWrites, ciReads, checkRuns, writes, comments, commentEdits, merges, judged, transcripts, messages, launches, queued, logged, reads, requiredReads, baseReads, fileReads, readerRepos };
};

type Review = { pr: number, outcome: string, reason?: string | null, error?: string | null, test?: number };
type ReviewTurn = { kind: 'review', reviews: Review[] };

/** A fire these tests write naming no repo is the factory's: every review fire is (dispatch/repo-config.mjs). */
const run = (event: unknown, deps: Record<string, unknown>) =>
  runNamed('repo' in (event as object) ? event : { ...(event as object), repo: 'acme/factory' }, deps as never);

const review = async (event: unknown, h: ReturnType<typeof harness>) => (await run(event, h.deps as never)) as unknown as ReviewTurn;

/** The comment text for a test answer, which is looser than the module's type. */
const textOf = (answer: Answer, conflict = false) => commentText(answer as Parameters<typeof commentText>[0], { conflict });

const marked = (text: string, head = HEAD, body = BODY) => `${text}\n\n${reviewMarker(head, bodyDigest(body))}`;

/** A comment's text without its marker, as the owner's message carries it. */
const withoutMarker = (body: string) => body.replace(/\n\n<!-- governor:pr-review [^>]* -->$/, '');

/** The digest of what the model reads for the harness's PR as it stands by default: its body, its files, ticket #748 and the checklist. */
const READ = readDigest({
  pull: pullRow() as never,
  files: FILES as never,
  tickets: [{ number: 748, title: 'Ticket 748', body: '## Acceptance criteria\n\n- It reviews.', state: 'open', labels: ['mode: afk', 'type: nfr', 'workflow: under development'], pull: false }] as never,
}, SKILL);

/** A comment as a review that asked the model about the default PR writes it: its marker names what the model read. */
const asked = (text: string, head = HEAD, body = BODY) => `${text}\n\n${reviewMarker(head, bodyDigest(body), READ)}`;

type Fire = { kind: string, session?: string, text?: string, on?: number, fallback?: { prompt: string, sessionName: string, issue?: number } };

/** What the receiver queues for a comment the review posted on #767, or edited with `action` `edited`. */
const receiverFires = (comment: string, body = BODY, action = 'created') => routeEvent({
  event: 'issue_comment',
  owners: ['acme'],
  appId: APP_ID,
  payload: {
    action,
    issue: { number: 767, user: { login: 'tdickinson', type: 'User' }, author_association: 'OWNER', title: 'Run the PR review from the dispatcher', html_url: `https://github.com/${REPO}/pull/767`, body, pull_request: { url: 'p' } },
    comment: { id: 1, body: comment, html_url: 'c', user: { login: 'governor-app[bot]', type: 'Bot' }, author_association: 'NONE', performed_via_github_app: { id: APP_ID } },
    repository: { full_name: REPO },
  },
}).fires.map((f) => f.fire as Fire);

/** The fires the review turn queued for a PR's owner. */
const ownerFires = (h: ReturnType<typeof harness>) => h.queued.map((q) => q.message.fire);

describe('run — a review fire, end to end', () => {
  test('a PR the checklist passes is merged with a merge commit pinned to the head reviewed, then commented on', async () => {
    const h = harness();
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'merged']]);
    assert.equal(h.comments.length, 1);
    assert.equal(h.comments[0]!.issue, 767);
    assert.equal(h.comments[0]!.body, `Passes the PR review: ${PASS.reason}.\n\n<!-- governor:pr-review ${HEAD} ${sha256(BODY)} ${READ} -->`);
    assert.deepEqual(h.merges, [{ pr: 767, sha: HEAD }]);
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('the skill is the system prompt, the PR the prompt, the answer held to the schema, and a pass starts or messages no session', async () => {
    const h = harness();
    await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1);
    assert.ok(h.judged[0]!.system.startsWith(`${PR_FRAME}\n\n${SKILL}`));
    assert.deepEqual(h.judged[0]!.schema, ANSWER_SCHEMA);
    for (const fact of ['#767', 'Run the PR review from the dispatcher', 'Adds the review fire.', 'src/voices.ts', '#748', 'Ticket 748', 'mode: afk', 'It reviews.']) {
      assert.ok(h.judged[0]!.prompt.includes(fact), `the prompt carries ${fact}`);
    }
    assert.deepEqual(h.launches, []);
    assert.deepEqual(h.messages, []);
  });

  test('the run\'s transcript goes to the drop box, named for the PR it reviewed', async () => {
    const h = harness();
    await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(h.transcripts, [{ sessionId: 'sess-1', pr: 767 }]);
  });

  test('a fail the author session can meet by an edit is one comment naming the test and the sentence, and no merge', async () => {
    const h = harness({ answers: [COSTS] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.merges, []);
    assert.match(h.comments[0]!.body, /test 3/);
    assert.match(h.comments[0]!.body, /the description names no cost for the new module/);
    assert.doesNotMatch(h.comments[0]!.body, /A person merges it/);
  });

  test('a check title cut at 200 characters keeps no lone surrogate when the cut falls inside a pair', async () => {
    const prefix = 'Waits for a description edit: ';
    // The cut at 199 units falls between the halves of the emoji.
    const reason = `${'r'.repeat(199 - prefix.length - 1)}😀 and more`;
    const h = harness({ answers: [{ ...COSTS, reason }] });
    await review({ kind: 'review', pr: 767 }, h);
    const title = h.checkRuns[0]!.title;
    assert.doesNotMatch(title, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    assert.equal(title, `${prefix}${'r'.repeat(199 - prefix.length - 1)}…`);
  });

  test('a fail no edit can meet says a person merges it', async () => {
    const h = harness({ answers: [IAM] });
    await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.comments[0]!.body, asked('Waits for a person: the change adds an IAM grant (test 3). No edit to the description makes it pass. A person merges it.'));
  });

  test('no comment it posts carries the Claude Code footer: the receiver would drop it as the author session\'s own', async () => {
    for (const answer of [PASS, IAM, COSTS]) {
      const h = harness({ answers: [answer] });
      await review({ kind: 'review', pr: 767 }, h);
      for (const { body } of h.comments) {
        assert.doesNotMatch(body, /Generated (by|with) \[Claude Code\]/);
        assert.doesNotMatch(body, /claude\.ai\/code\/session_/);
      }
    }
  });
});

describe('run: the governor check\'s Details link', () => {
  // With no details_url, GitHub links a check run to the App's homepage,
  // which can name a repo the reader cannot open.
  test('every check the review writes links to the pull request it reviews', async () => {
    const opened = JSON.parse(factoryFile(CONFIG_PATH));
    const owners = JSON.stringify({ ...opened, trust: { ...opened.trust, task: ['OWNER'], review: ['OWNER'] } });
    const url = `https://github.com/${REPO}/pull/767`;
    const cases = [
      harness(),
      harness({ answers: [IAM] }),
      harness({ answers: [COSTS] }),
      harness({ config: owners }),
      harness({ required: ['gate'], checks: [{ name: 'gate', state: 'pending' }] }),
      harness({ merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed: Required status check "gate" is in progress.'), { status: 405 }); } }),
    ];
    for (const h of cases) await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(
      cases.map((h) => h.checkRuns.map((c) => [c.state, c.url])),
      [[['success', url]], [['neutral', url]], [['failure', url]], [['neutral', url]], [['in_progress', url]], [['success', url], ['failure', url]]],
    );
  });
});

describe('run: the model and effort the review\'s run uses', () => {
  const file = JSON.parse(factoryFile(CONFIG_PATH)) as { prReview: Record<string, unknown> } & Record<string, unknown>;

  test('with neither set, the run is handed governor\'s built-in model and no effort', async () => {
    const { runsOn: _runsOn, ...prReview } = file.prReview;
    const h = harness({ config: JSON.stringify({ ...file, prReview }) });
    await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(h.judged.map((r) => [r.model, 'effort' in r]), [['claude-opus-5-5', false]]);
  });

  test('the run is handed prReview\'s own model and effort, then the file\'s', async () => {
    const { runsOn: _runsOn, ...prReview } = file.prReview;
    const runsOn = { ...(file.runsOn as object), model: 'file-model', effort: 'medium' };
    const whole = harness({ config: JSON.stringify({ ...file, runsOn, prReview }) });
    await review({ kind: 'review', pr: 767 }, whole);
    assert.deepEqual(whole.judged.map((r) => [r.model, r.effort]), [['file-model', 'medium']]);
    const own = harness({ config: JSON.stringify({ ...file, runsOn, prReview: { ...prReview, runsOn: { model: 'review-model', effort: 'low' } } }) });
    await review({ kind: 'review', pr: 767 }, own);
    assert.deepEqual(own.judged.map((r) => [r.model, r.effort]), [['review-model', 'low']]);
    assert.ok(own.judged[0]!.system.startsWith(`${PR_FRAME}\n\n${SKILL}`), 'still the frame and the skill, and nothing else changed');
  });
});

describe('run — a human-only path a ticket\'s mode label waives', () => {
  const OWNER = 'https://claude.ai/code/session_01OWNER';
  const hitl = { 748: { labels: ['mode: hitl', 'type: bug', 'workflow: under development'] } };
  const files = [{ filename: 'CLAUDE.md', status: 'modified' }];

  test('from a session a person started, the label waives it and the PR merges', async () => {
    const h = harness({ tickets: hitl, files });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.sessionsRead, [OWNER]);
  });

  test('from a session governor started, it waits for a person and nothing merges', async () => {
    const h = harness({ tickets: hitl, files, started: [OWNER] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.judged, []);
    assert.match(h.comments[0]!.body, /^Waits for a person: `CLAUDE\.md` is on the human-only list[\s\S]*\(test 7\)/);
  });

  test('a record that cannot be read fails the review: nothing merges and nothing is said', async () => {
    const h = harness({ tickets: hitl, files, started: 'AccessDeniedException: dynamodb:GetItem' });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => [r.outcome, r.error]), [['failed', 'AccessDeniedException: dynamodb:GetItem']]);
    assert.deepEqual([h.merges, h.comments], [[], []]);
  });
});

/**
 * The review turn messages the PR's owner itself, from its own verdict: it
 * queues one `message` fire on the lane for the owner, found when the fire
 * runs as `ownerOf` finds it (dispatch/deliveries.mjs), carrying the
 * comment's text and no marker. Only a verdict that asks the session for
 * work, a fail an edit, a claim or a push meets and a conflict, carries the
 * fallback that takes a gone session's PR over. The fire runs in its own
 * turn, so the send and its fallback have their own deadline, however late
 * in the review turn (a sweep of every open PR included) the comment was
 * posted. The comment itself reaches nobody through the relay.
 */
describe('run — what reaches the owner session', () => {
  const REVIEWER = 'https://claude.ai/code/session_01REVIEWER';

  test('the review turn sends into no session and starts none itself: it queues the owner\'s fire', async () => {
    for (const h of [harness({ answers: [PASS] }), harness({ answers: [IAM] }), harness({ answers: [COSTS] }), harness({ pulls: { 767: pullRow({ mergeable: false }) } })]) {
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.equal(h.comments.length, 1);
      assert.deepEqual(h.messages, []);
      assert.deepEqual(h.launches, []);
      assert.equal(h.queued.length, 1);
      assert.equal(exitCodeFor(result as never), 0);
    }
  });

  test('every new review comment is one fire for the PR\'s owner, with the comment\'s text and no marker, and the receiver relays the comment to nobody', async () => {
    const body = `${BODY}\n\n${subscribeLine(REVIEWER, ['comments'])}`;
    const at = (over: Parameters<typeof harness>[0]) => ({ ...over, pulls: { 767: pullRow({ body, ...(over?.pulls?.[767] as Partial<Pull> | undefined) }) } });
    for (const [name, h, go] of [
      ['a pass that merges', harness(at({ answers: [PASS] })), (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767 }, h)],
      ['a pass the owner merges', tagalong(at({})), reviewTagalong],
      ['a conflict', harness(at({ pulls: { 767: pullRow({ mergeable: false }) } })), (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767 }, h)],
      ['an edit', harness(at({ answers: [COSTS] })), (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767 }, h)],
      ['a person', harness(at({ answers: [IAM] })), (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767 }, h)],
    ] as const) {
      await go(h);
      const fires = ownerFires(h);
      assert.deepEqual(fires.map((f) => [f.kind, f.byBranch, f.on, f.session]), [['message', true, 767, undefined]], `${name}: the PR's owner, as ownerOf finds it when the fire runs`);
      assert.ok(fires[0]!.text!.includes(withoutMarker(h.comments[0]!.body)), `${name}: the comment's text`);
      assert.doesNotMatch(fires[0]!.text!, /governor:pr-review/, `${name}: the marker is governor's to read`);
      assert.deepEqual(fires[0]!.authors, [], `${name}: governor's own text, judged by no author`);
      assert.equal(h.queued[0]!.message.fire.repo, name === 'a pass the owner merges' ? TAGALONG : REPO);
      assert.deepEqual(receiverFires(h.comments[0]!.body, body), [], `${name}: the relay sends the comment to nobody, owner or a session a leftover line names`);
    }
  });

  test('a pass, or a fail only a person meets: the owner\'s fire carries no fallback, so an archived owner starts nobody', async () => {
    const merged = harness({ answers: [PASS] });
    const result = await review({ kind: 'review', pr: 767 }, merged);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    const passed = tagalong();
    await reviewTagalong(passed);
    const person = harness({ answers: [IAM] });
    await review({ kind: 'review', pr: 767 }, person);
    for (const h of [merged, passed, person]) {
      const fires = ownerFires(h);
      assert.equal(fires.length, 1, h.comments[0]!.body);
      assert.equal(fires[0]!.fallback, undefined, h.comments[0]!.body);
      assert.match(fires[0]!.text!, /asks nothing of you/, 'a notice says it asks for nothing');
    }
  });

  test('a fail an edit meets: the owner\'s fire carries the comment\'s text and the fallback that takes the PR over', async () => {
    const h = harness({ answers: [COSTS] });
    await review({ kind: 'review', pr: 767 }, h);
    const fires = ownerFires(h);
    assert.deepEqual(fires.map((f) => [f.kind, f.on]), [['message', 767]]);
    assert.ok(fires[0]!.text!.includes(withoutMarker(h.comments[0]!.body)), 'the comment\'s text');
    assert.match(fires[0]!.text!, /Do not open a new branch or PR/);
    assert.ok(fires[0]!.fallback, 'the owner is answered either way');
    assert.match(fires[0]!.fallback!.prompt, /the PR is yours/);
    assert.ok(fires[0]!.fallback!.prompt.includes(withoutMarker(h.comments[0]!.body)));
    assert.doesNotMatch(fires[0]!.fallback!.prompt, /governor:pr-review/);
    assert.equal(fires[0]!.fallback!.issue, 767);
    assert.match(fires[0]!.fallback!.sessionName, /#767/);
  });

  test('a conflict: the owner\'s fire tells the session the base merge is its to push, with the fallback', async () => {
    const h = harness({ pulls: { 767: pullRow({ mergeable: false }) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['conflict']);
    const fires = ownerFires(h);
    assert.equal(fires.length, 1);
    assert.ok(fires[0]!.text!.includes(withoutMarker(h.comments[0]!.body)));
    assert.ok(fires[0]!.fallback);
  });

  test('a fail said already at a new head is an edit in place, which tells the owner the comment as it now reads', async () => {
    const h = harness({ answers: [{ ...COSTS, reason: 'no cost is named for the module' }], thread: [{ id: 41, body: marked(textOf(COSTS), MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(h.comments, []);
    assert.equal(h.commentEdits.length, 1);
    const fires = ownerFires(h);
    assert.equal(fires.length, 1);
    assert.ok(fires[0]!.text!.includes(withoutMarker(h.commentEdits[0]!.body)));
  });

  test('with prMessages off, the comment and the check stand and no fire is queued, as the receiver\'s fire was refused before', async () => {
    const h = tagalong({ answers: [COSTS] }, {}, { prReview: true, prMessages: false });
    const result = await reviewTagalong(h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(h.comments.length, 1);
    assert.deepEqual(h.checkRuns.map((c) => c.state), ['failure']);
    assert.deepEqual(h.queued, []);
    assert.ok(h.logged.some((l) => l.event === 'dispatch-review' && /prMessages/.test(String(l.told))), JSON.stringify(h.logged));
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('a fire the lane refuses: the comment stands, the verdict owes the message, and the turn does not fail', async () => {
    for (const h of [harness({ answers: [COSTS], enqueue: 'SQS refused it' }), harness({ answers: [COSTS], enqueue: null })]) {
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
      assert.equal(h.comments.length, 1);
      assert.equal(h.verdictWrites.length, 1);
      const owed = h.verdictWrites[0]!.verdict.owed!;
      assert.equal(owed.tries, 1);
      assert.equal(owed.comment, h.comments[0]!.body);
      assert.equal(owed.message.kind, 'message');
      assert.ok(owed.message.text.includes(withoutMarker(h.comments[0]!.body)), 'the comment\'s text');
      assert.ok(owed.message.fallback, 'the fallback the review chose');
      assert.match(String((result.reviews[0] as { owed?: string }).owed), /SQS refused it|no fire lane/);
      assert.equal((result.reviews[0] as { untold?: string }).untold, undefined);
      assert.ok(h.logged.some((l) => l.event === 'dispatch-review' && l.level === 'warn'), JSON.stringify(h.logged));
      assert.equal(exitCodeFor(result as never), 0);
    }
  });

  test('a comment longer than a lane message holds is cut to fit, its fallback and its ask kept', () => {
    const pull = { number: 767, title: 'Run the PR review from the dispatcher', html_url: `https://github.com/${REPO}/pull/767` };
    const text = `Waits for a description edit: ${'界'.repeat(65000)} (test 3).`;
    const fire = ownerMessage({ pull, text, acts: true });
    assert.ok(fireWeight(fire) <= FIRE_BUDGET, `${fireWeight(fire)} bytes`);
    assert.match(fire.text, /^Governor's PR review commented on your pull request\.\n\n\[#767 Run the PR review from the dispatcher\]\(https:\/\/github\.com\/acme\/factory\/pull\/767\)/);
    assert.match(fire.text, /Waits for a description edit: 界/);
    assert.match(fire.text, /the review asks this of you/);
    assert.match(fire.fallback!.prompt, /the PR is yours/);
    const short = ownerMessage({ pull, text: 'Waits for a description edit: name the cost (test 3).', acts: true });
    assert.ok(short.text.includes('Waits for a description edit: name the cost (test 3).'), 'a comment that fits is sent whole');
  });

  test('a comment cut to fit is cut on a character, and the note counts an emoji once', () => {
    const pull = { number: 767, title: 'Run the PR review from the dispatcher', html_url: `https://github.com/${REPO}/pull/767` };
    // One unit before the emoji puts the first halved cut between the two halves of a pair.
    const text = `a${'😀'.repeat(40000)}`;
    const fire = ownerMessage({ pull, text, acts: true });
    assert.ok(fireWeight(fire) <= FIRE_BUDGET, `${fireWeight(fire)} bytes`);
    assert.doesNotMatch(fire.text, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, 'no lone surrogate');
    const kept = [...(fire.text.match(/a(😀*)…/u)?.[1] ?? '')].length;
    assert.ok(kept > 0, 'some of the comment is kept');
    assert.match(fire.text, new RegExp(`… \\[${40000 - kept} more characters in the comment on the PR\\]`));
  });

  test('a comment cut to fit counts the whitespace it trims from the kept part in its note', () => {
    const pull = { number: 767, title: 'Run the PR review from the dispatcher', html_url: `https://github.com/${REPO}/pull/767` };
    // Every cut lands beside a run of spaces, which the kept part drops.
    const text = `${'界     '.repeat(30000)}`;
    const fire = ownerMessage({ pull, text, acts: true });
    assert.ok(fireWeight(fire) <= FIRE_BUDGET, `${fireWeight(fire)} bytes`);
    const start = fire.text.indexOf('界');
    const end = fire.text.indexOf('… [', start);
    const shown = fire.text.slice(start, end);
    assert.ok(shown.length > 0 && !/\s$/.test(shown), 'the kept part is trimmed');
    const counted = Number(fire.text.slice(end).match(/\[(\d+) more characters/)?.[1]);
    assert.equal([...shown].length + counted, [...text].length, 'kept plus counted is the whole comment');
  });

  test('the dedup id is the comment\'s and its turn\'s: another comment, or the same one posted later, queues again', async () => {
    const a = harness({ answers: [COSTS] });
    await review({ kind: 'review', pr: 767 }, a);
    const b = harness({ answers: [COSTS] });
    await review({ kind: 'review', pr: 767 }, b);
    const c = harness({ answers: [IAM] });
    await review({ kind: 'review', pr: 767 }, c);
    assert.equal(a.queued[0]!.dedupId, b.queued[0]!.dedupId);
    assert.notEqual(a.queued[0]!.dedupId, c.queued[0]!.dedupId);
    const later = harness({ answers: [COSTS], now: () => NOW + 60_000 });
    await review({ kind: 'review', pr: 767 }, later);
    assert.equal(later.comments[0]!.body, a.comments[0]!.body);
    assert.notEqual(later.queued[0]!.dedupId, a.queued[0]!.dedupId, 'the same words and marker posted again later are a new message, not one SQS drops');
    assert.ok(a.queued[0]!.dedupId.length <= 128);
  });

  test('late in a sweep: the last PR\'s fire still carries the owner\'s fallback, and nothing is logged untold', async () => {
    let t = NOW;
    const h = harness({
      answers: [COSTS],
      // A minute a read: the turn's clock counts from its start, so the first review starts four minutes in.
      now: () => { const at = t; t += 60 * 1000; return at; },
      open: [{ number: 767, draft: false }, { number: 773, draft: false }],
      pulls: { 767: pullRow(), 773: pullRow({ number: 773, html_url: `https://github.com/${REPO}/pull/773` }) },
    });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'commented'], [773, 'commented']]);
    assert.ok(!h.logged.some((l) => 'untold' in l), JSON.stringify(h.logged));
    assert.deepEqual(ownerFires(h).map((f) => [f.on, Boolean(f.fallback)]), [[767, true], [773, true]], 'each comment\'s fire carries the fallback');
  });

  // A check run or a status names a commit, and a fork's PR is not listed on
  // a run's payload, so the receiver's fire carries the commit alone.
  test('a review fire carrying a commit reviews each open PR whose head is that commit, at that head, and nothing else', async () => {
    const OTHER = 'c'.repeat(40);
    const h = harness({
      open: [
        { number: 767, draft: false, headSha: HEAD },
        { number: 773, draft: false, headSha: OTHER },
        { number: 774, draft: false, headSha: HEAD },
      ],
      pulls: { 767: pullRow(), 774: pullRow({ number: 774, html_url: `https://github.com/${REPO}/pull/774` }) },
    });
    const result = await review({ kind: 'review', headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.pr), [767, 774]);
    assert.ok(!h.reads.includes(773), 'a PR at another head is not read');
    assert.equal(exitCodeFor(result as never), 0);
  });

  // The push's own fire posted the `neutral` check at this head: one per
  // check that ends would pile up a check run each.
  test('a review fire carrying a commit posts no second neutral check on a PR whose author may not summon governor', async () => {
    const h = harness({ open: [{ number: 767, draft: false, headSha: HEAD }], pulls: { 767: pullRow({ association: 'CONTRIBUTOR' }) } });
    const result = await review({ kind: 'review', headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'skipped']]);
    assert.match(String(result.reviews[0]!.reason), /CONTRIBUTOR/);
    assert.deepEqual(h.checkRuns, []);
    const named = harness({ pulls: { 767: pullRow({ association: 'CONTRIBUTOR' }) } });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, named);
    assert.deepEqual(named.checkRuns.map((c) => c.state), ['neutral'], 'a fire naming the PR still posts it');
  });

  test('a review fire carrying a commit no open PR is at reviews nothing', async () => {
    const h = harness({ open: [{ number: 767, draft: false, headSha: 'c'.repeat(40) }] });
    const result = await review({ kind: 'review', headSha: HEAD }, h);
    assert.deepEqual(result.reviews, []);
    assert.deepEqual(h.reads, []);
    assert.deepEqual(h.checkRuns, []);
    assert.deepEqual(h.comments, []);
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('the owner\'s fire, the owner live: it takes the message, and nothing starts', async () => {
    const h = harness({ answers: [COSTS] });
    await review({ kind: 'review', pr: 767 }, h);
    const [queued] = h.queued;
    const live = harness();
    const told = await run(queued!.message.fire, live.deps as never);
    assert.equal(live.messages.length, 1);
    assert.match((live.messages[0] as { session: string }).session, /session_01OWNER/);
    assert.ok((live.messages[0] as { text: string }).text.includes(withoutMarker(h.comments[0]!.body)));
    assert.deepEqual(live.launches, []);
    assert.equal(exitCodeFor(told as never), 0);
  });

  test('the owner\'s fire, refused, starts the fallback in its own turn: a fresh session told to take the PR over', async () => {
    const h = harness({ answers: [COSTS] });
    await review({ kind: 'review', pr: 767 }, h);
    const [queued] = h.queued;
    const refused = harness({ sent: '{"ok":false,"error":"cloud session session_01OLD is archived and cannot accept new messages"}' });
    // No live session holds the PR's head branch, so the takeover starts one.
    Object.assign(refused.deps.anthropic, { sessions: { list: async () => ({ data: [] }), get: async () => null } });
    const told = await run(queued!.message.fire, refused.deps as never);
    assert.equal(refused.launches.length, 1);
    const launch = refused.launches[0] as { prompt: string, sessionName: string };
    assert.ok(launch.prompt.includes(withoutMarker(h.comments[0]!.body)));
    assert.match(launch.prompt, /the PR is yours/);
    assert.match(launch.sessionName, /#767/);
    assert.equal(exitCodeFor(told as never), 0);
    const sentText = (refused.messages[0] as { text: string }).text;
    assert.ok(!sentText.includes(standingLine([], { repo: REPO, closing: false })), 'a review comment closes nothing, so no standing line');
    assert.doesNotMatch(sentText, /names you|naming you/, 'no standing line in any form');
  });

  test('a pass\'s fire, refused, with no live session on the branch: nobody starts', async () => {
    const h = harness({ answers: [PASS] });
    await review({ kind: 'review', pr: 767 }, h);
    const [queued] = h.queued;
    const refused = harness({ sent: '{"ok":false,"error":"cloud session session_01OLD is archived and cannot accept new messages"}' });
    Object.assign(refused.deps.anthropic, { sessions: { list: async () => ({ data: [] }), get: async () => null } });
    const told = await run(queued!.message.fire, refused.deps as never);
    assert.equal(refused.messages.length, 1);
    assert.deepEqual(refused.launches, []);
    assert.equal((told as { archived?: boolean }).archived, true, 'a gone owner, which the task reads as no failure of its own');
  });
});

/**
 * A PR opened naming no session, whose head branch a live session holds:
 * the review turn writes that session's link into the body before it reads
 * the body, so the body it reviews is the one governor leaves. The body
 * edit's own review fire then finds the verdict at the same head and body,
 * and the owner's message finds the link, so neither writes or asks again.
 */
describe('run: the owner named before the body is read', () => {
  const UNNAMED = BODY.replace(/\n\nhttps:\/\/claude\.ai\/code\/session_01OWNER$/, '');
  const BRANCH_SESSION = 'https://claude.ai/code/session_01BRANCH';
  const onBranch = [{ id: 'cse_01BRANCH', session_status: 'SESSION_STATUS_IDLE', environment_kind: 'remote', updated_at: new Date(NOW - 60_000).toISOString(), external_metadata: { current_branches: { '': 'claude/x' } } }];
  const unnamed = (over: Parameters<typeof harness>[0] = {}) => harness({ pulls: { 767: pullRow({ body: UNNAMED }) }, answers: [COSTS], rows: onBranch, ...over });

  test('one model run, one comment and one message, and the body ends naming the session on the head branch', async () => {
    const h = unnamed();
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(h.bodyWrites.length, 1);
    const written = h.bodyWrites[0]!.body;
    assert.equal(sessionNamedIn(written), BRANCH_SESSION);
    assert.ok(written.trimEnd().endsWith(BRANCH_SESSION), written);
    assert.equal(h.judged.length, 1);
    assert.ok(h.judged[0]!.prompt.includes(BRANCH_SESSION), 'the model reads the body governor left');
    assert.equal(h.comments.length, 1);
    assert.ok(h.comments[0]!.body.includes(` ${HEAD} ${sha256(written)} `), 'the marker names the body as governor left it');
    assert.equal(h.queued.length, 1);
    assert.ok(h.logged.some((l) => l.event === 'dispatch-relink' && l.level === 'info' && l.pr === 767), JSON.stringify(h.logged));
  });

  test('the review fire the link write queues runs no model and posts nothing', async () => {
    const h = unnamed();
    await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    const again = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(again.reviews.map((r) => r.outcome), ['skipped']);
    assert.match(String(again.reviews[0]!.reason), /already reviewed/);
    assert.equal(h.judged.length, 1);
    assert.equal(h.comments.length, 1);
    assert.equal(h.commentEdits.length, 0);
    assert.equal(h.queued.length, 1);
    assert.equal(h.bodyWrites.length, 1, 'the body is written once');
  });

  test('the owner\'s message finds the link, goes to that session, and writes the body no more', async () => {
    const h = unnamed();
    await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    const told = unnamed({ pulls: { 767: pullRow({ body: h.bodyWrites[0]!.body }) } });
    await run(h.queued[0]!.message.fire, told.deps as never);
    assert.equal(told.messages.length, 1);
    assert.match((told.messages[0] as { session: string }).session, /session_01BRANCH/);
    assert.deepEqual(told.bodyWrites, []);
  });

  test('a body edit by anyone else after it is reviewed again', async () => {
    const h = unnamed();
    await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    h.bodies.set(767, h.bodyWrites[0]!.body.replace('Adds the review fire.', 'Adds the review fire, and says what it costs.'));
    const again = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(again.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(h.judged.length, 2);
    assert.equal(h.bodyWrites.length, 1, 'the body names its owner already');
  });

  test('a PR whose head branch no live session holds is reviewed as now, and its body is not written', async () => {
    const h = unnamed({ rows: [] });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.bodyWrites, []);
    assert.equal(h.judged.length, 1);
    assert.ok(h.comments[0]!.body.includes(` ${HEAD} ${sha256(UNNAMED)} `));
  });

  test('a link write GitHub refuses leaves the review to run on the body as it stands, and is logged', async () => {
    const h = unnamed({ updatePull: async () => { throw Object.assign(new Error('PATCH /pulls/767 failed: 422'), { status: 422 }); } });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(h.judged.length, 1);
    assert.ok(h.comments[0]!.body.includes(` ${HEAD} ${sha256(UNNAMED)} `));
    assert.ok(h.logged.some((l) => l.event === 'dispatch-relink' && l.level === 'warn' && /422/.test(String(l.error))), JSON.stringify(h.logged));
  });

  test('a sessions list that cannot be read leaves the review to run on the body as it stands, and is logged', async () => {
    const h = unnamed({ rows: 'sessions list failed: 503' });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.bodyWrites, []);
    assert.equal(h.judged.length, 1);
    assert.ok(h.logged.some((l) => l.event === 'dispatch-review-owner' && l.level === 'warn' && /503/.test(String(l.error))), JSON.stringify(h.logged));
  });

  test('a PR already reviewed at its head and body is skipped, and its body is not written', async () => {
    const h = unnamed({ verdicts: { 767: itemAt(HEAD, { bodySha: sha256(UNNAMED) }) } });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.match(String(result.reviews[0]!.reason), /already reviewed/);
    assert.deepEqual(h.bodyWrites, []);
    assert.equal(h.judged.length, 0);
  });

  test('a PR the turn ran out of time for gets its check, and its body is not written', async () => {
    let t = NOW;
    const h = unnamed({
      open: [{ number: 767, draft: false }, { number: 780, draft: false }],
      pulls: { 767: pullRow({ body: UNNAMED }), 780: pullRow({ number: 780, body: UNNAMED }) },
      // Ninety seconds a read, counted on the turn's clock from its start: the first review starts six minutes in, the second finds too little left.
      now: () => { t += 90 * 1000; return t; },
    });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'commented'], [780, 'out-of-time']]);
    assert.deepEqual(h.bodyWrites.map((w) => w.pr), [767]);
  });

  test('a body that names a session already is not written', async () => {
    const h = harness({ answers: [COSTS], rows: onBranch });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(h.bodyWrites, []);
    assert.equal(h.judged.length, 1);
  });

  test('with prMessages off, no owner is told, so the body is not written either', async () => {
    const h = tagalong({ pulls: { 767: pullRow({ body: UNNAMED }) }, answers: [COSTS], rows: onBranch }, {}, { prReview: true, prMessages: false });
    await reviewTagalong(h);
    assert.deepEqual(h.bodyWrites, []);
    assert.equal(h.judged.length, 1);
  });
});

/**
 * The owner's message of a review comment is delivered at least once. A
 * message the lane refuses is kept on the verdict as owed, and the next
 * review fire at the same head and body sends it without asking the model
 * or commenting. It is tried on at most three review turns; the last
 * refusal drops it, logs at error and fails the turn.
 */
describe('run: an owner\'s message the lane refused is owed', () => {
  const owedVerdict = async () => {
    const first = harness({ answers: [COSTS], enqueue: 'SQS refused it' });
    await review({ kind: 'review', pr: 767 }, first);
    const written = first.verdictWrites[0]!.verdict;
    return { item: { ...written, at: '2026-09-26T11:00:00.000Z' } as Verdict, comment: first.comments[0]!.body };
  };

  test('the next review fire at the same head and body sends the owed message, asks no model, posts no comment, and clears it', async () => {
    const { item, comment } = await owedVerdict();
    const h = harness({ verdicts: { 767: item }, thread: [{ id: 41, body: comment, created_at: 't', ours: true }] });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(ownerFires(h), [{ ...item.owed!.message, repo: REPO }]);
    assert.deepEqual([h.judged.length, h.comments.length, h.commentEdits.length, h.merges.length, h.checkRuns.length], [0, 0, 0, 0, 0]);
    assert.equal(h.verdictWrites.length, 1);
    const { owed, at, ...kept } = item;
    assert.deepEqual(h.verdictWrites[0], { repo: REPO, pr: 767, read: item, verdict: kept }, 'the verdict stands, owing nothing');
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('a queued message is not queued again: the fire after the one that sent it queues nothing', async () => {
    const { item, comment } = await owedVerdict();
    const sent = harness({ verdicts: { 767: item } });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, sent);
    const after = harness({ verdicts: { 767: { ...sent.verdictWrites[0]!.verdict, at: 'later' } }, thread: [{ id: 41, body: comment, created_at: 't', ours: true }] });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, after);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(after.queued, []);
    assert.deepEqual(after.verdictWrites, []);
  });

  test('a review at a new head or body drops the older review\'s owed message: its own message replaces it', async () => {
    const { item } = await owedVerdict();
    const pushed = harness({ verdicts: { 767: { ...item, headSha: MOVED } }, answers: [IAM] });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, pushed);
    assert.equal(ownerFires(pushed).length, 1);
    assert.match(String(ownerFires(pushed)[0]!.text), /IAM grant/, 'only the new review\'s message');
    assert.equal(pushed.verdictWrites.at(-1)!.verdict.owed, undefined);
  });

  test('a review at a new head or body whose own new message the lane refuses owes that message in place of the older one', async () => {
    const { item } = await owedVerdict();
    const pushed = harness({ verdicts: { 767: { ...item, headSha: MOVED } }, answers: [IAM], enqueue: 'SQS refused it again' });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, pushed);
    const owed = pushed.verdictWrites.at(-1)!.verdict.owed!;
    assert.equal(owed.comment, pushed.comments[0]!.body, 'the newer message is owed, so the older is not lost unreplaced');
    assert.match(String(owed.message.text), /IAM grant/);
  });

  test('an edit in place at a new head or body, while a message is owed, sends the owner the comment as it now reads and clears the owed message', async () => {
    const { item, comment } = await owedVerdict();
    for (const at of [{ headSha: MOVED }, { bodySha: 'f'.repeat(64) }]) {
      const edited = harness({ verdicts: { 767: { ...item, ...at } }, answers: [{ ...COSTS, reason: 'no cost is named' }], thread: [{ id: 41, body: comment, created_at: 't', ours: true }] });
      const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, edited);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
      assert.equal(edited.commentEdits.length, 1);
      const fires = ownerFires(edited);
      assert.equal(fires.length, 1, JSON.stringify(at));
      assert.ok(fires[0]!.text!.includes(withoutMarker(edited.commentEdits[0]!.body)), 'the comment as it now reads');
      assert.ok(fires[0]!.text!.includes('no cost is named'));
      assert.ok(fires[0]!.fallback, 'the fallback the review chose');
      assert.equal(edited.verdictWrites.at(-1)!.verdict.owed, undefined);
      assert.match(String((result.reviews[0] as { told?: string }).told), /queued/);
      assert.equal(exitCodeFor(result as never), 0);
    }
  });

  test('an edit in place at a new head or body whose message the lane refuses keeps it owed, as the comment now reads, with its tries carried over', async () => {
    const { item, comment } = await owedVerdict();
    const edited = harness({ verdicts: { 767: { ...item, headSha: MOVED } }, answers: [{ ...COSTS, reason: 'no cost is named' }], thread: [{ id: 41, body: comment, created_at: 't', ours: true }], enqueue: 'SQS refused it again' });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, edited);
    const owed = edited.verdictWrites.at(-1)!.verdict.owed!;
    assert.equal(owed.tries, 2);
    assert.equal(owed.comment, edited.commentEdits[0]!.body);
    assert.ok(owed.message.text.includes('no cost is named'));
    assert.match(String((result.reviews[0] as { owed?: string }).owed), /refused it again/);
    assert.equal(exitCodeFor(result as never), 0);
    // On its last try a refusal drops it, logs at error and fails the turn.
    const last = harness({ verdicts: { 767: { ...item, headSha: MOVED, owed: { ...item.owed!, tries: 2 } } }, answers: [{ ...COSTS, reason: 'no cost is named' }], thread: [{ id: 41, body: comment, created_at: 't', ours: true }], enqueue: 'SQS refused it a third time' });
    const three = await review({ kind: 'review', pr: 767, headSha: HEAD }, last);
    assert.equal(last.verdictWrites.at(-1)!.verdict.owed, undefined);
    assert.match(String((three.reviews[0] as { untold?: string }).untold), /third time/);
    assert.equal(exitCodeFor(three as never), 1);
  });

  // The owner edited or pushed to meet the fail, and the rerun fails the
  // same test with a new ask: the owner waits on that verdict, so the
  // comment as it now reads is sent though no message was owed.
  const EDITED = BODY.replace('Adds the review fire.', 'Adds the review fire, and says what it costs.');
  const rerun = async (pull: Partial<Pull>, verdict: Partial<Verdict> = {}, { older = false } = {}) => {
    const first = harness({ answers: [COSTS] });
    await review({ kind: 'review', pr: 767 }, first);
    assert.equal(ownerFires(first).length, 1, 'the first comment told its owner');
    const { proseSha, ...written } = first.verdictWrites[0]!.verdict;
    const item = { ...written, ...(older ? {} : { proseSha }), at: '2026-09-26T11:00:00.000Z', ...verdict } as Verdict;
    const h = harness({ pulls: { 767: pullRow(pull) }, verdicts: { 767: item }, answers: [{ ...COSTS, reason: 'no cost is named' }], thread: [{ id: 41, body: first.comments[0]!.body, created_at: 't', ours: true }] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual([h.comments.length, h.commentEdits.length], [0, 1]);
    return { h, result };
  };
  for (const [what, pull, verdict] of [['body', { body: EDITED }, {}], ['head', {}, { headSha: MOVED }]] as const) {
    test(`a rerun at a new ${what} that fails the same test edits the comment and queues one message to the owner, with the comment as it now reads`, async () => {
      const { h, result } = await rerun(pull, verdict);
      const fires = ownerFires(h);
      assert.equal(fires.length, 1);
      assert.ok(fires[0]!.text!.includes(withoutMarker(h.commentEdits[0]!.body)), 'the comment as it now reads');
      assert.ok(fires[0]!.text!.includes('no cost is named'));
      assert.ok(fires[0]!.fallback, 'the fallback the review chose');
      assert.equal(h.verdictWrites.at(-1)!.verdict.owed, undefined);
      assert.match(String((result.reviews[0] as { told?: string }).told), /queued/);
      assert.equal(exitCodeFor(result as never), 0);
    });
  }

  test('a rerun at a body governor changed, by a session link written or an owner-unknown line, edits the comment and tells nobody: the owner has it already', async () => {
    const takenOver = relinkSession(BODY, 'https://claude.ai/code/session_01TAKER');
    for (const body of [takenOver, markOwnerUnknown(takenOver, '2026-09-26T12:00:00.000Z')]) {
      const { h } = await rerun({ body });
      assert.deepEqual(h.queued, [], body);
      assert.equal(h.verdictWrites.at(-1)!.verdict.proseSha, proseDigest(BODY), 'the prose read is the same');
    }
  });

  test('a verdict written before it kept the prose digest tells the owner on a rerun at a new body: what the owner read is not known', async () => {
    const { h } = await rerun({ body: relinkSession(BODY, 'https://claude.ai/code/session_01TAKER') }, {}, { older: true });
    assert.equal(ownerFires(h).length, 1);
  });

  test('a rerun at the same head and body that edits the comment in place queues nothing', async () => {
    const first = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await review({ kind: 'review', pr: 767 }, first);
    assert.equal(ownerFires(first).length, 1, 'the first comment told its owner');
    const item = { ...first.verdictWrites[0]!.verdict, at: '2026-09-26T11:00:00.000Z' } as Verdict;
    assert.equal(item.again, true);
    const thread = [{ id: 41, body: first.comments[0]!.body, created_at: 't', ours: true }];
    const still = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }], verdicts: { 767: item }, thread });
    const result = await review({ kind: 'review', pr: 767 }, still);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.equal(still.commentEdits.length, 1);
    assert.deepEqual(still.queued, []);
    assert.equal(still.verdictWrites.at(-1)!.verdict.owed, undefined);
  });

  test('a neutral at a new head that edits its comment in place, with no message owed, tells nobody: it asks the owner for nothing', async () => {
    const h = harness({ answers: [DOUBT], thread: [{ id: 41, body: marked(textOf(DOUBT), MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.equal(h.commentEdits.length, 1);
    assert.deepEqual(h.queued, []);
    assert.equal(h.verdictWrites.at(-1)!.verdict.owed, undefined);
  });

  test('a refusal before the last try logs at warn, counts the try and keeps the message; the third drops it, logs at error and fails the turn', async () => {
    const { item, comment } = await owedVerdict();
    const thread = [{ id: 41, body: comment, created_at: 't', ours: true }];
    const second = harness({ verdicts: { 767: item }, thread, enqueue: 'SQS refused it again' });
    const two = await review({ kind: 'review', pr: 767, headSha: HEAD }, second);
    assert.equal(second.verdictWrites[0]!.verdict.owed!.tries, 2);
    assert.match(String((two.reviews[0] as { owed?: string }).owed), /refused it again/);
    assert.ok(second.logged.some((l) => l.event === 'dispatch-review' && l.level === 'warn'), JSON.stringify(second.logged));
    assert.equal(exitCodeFor(two as never), 0);
    const third = harness({ verdicts: { 767: { ...second.verdictWrites[0]!.verdict, at: 'later' } }, thread, enqueue: 'SQS refused it a third time' });
    const three = await review({ kind: 'review', pr: 767, headSha: HEAD }, third);
    assert.equal(third.verdictWrites[0]!.verdict.owed, undefined, 'the message is dropped');
    assert.match(String((three.reviews[0] as { untold?: string }).untold), /third time/);
    assert.ok(third.logged.some((l) => l.event === 'dispatch-review' && l.level === 'error'), JSON.stringify(third.logged));
    assert.equal(exitCodeFor(three as never), 1);
    assert.deepEqual([third.judged.length, third.comments.length, third.commentEdits.length], [0, 0, 0]);
  });

  test('a test-8 fail read again at the same head sends its owed message first, then reviews as before', async () => {
    const first = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }], enqueue: 'SQS refused it' });
    await review({ kind: 'review', pr: 767 }, first);
    const item = { ...first.verdictWrites[0]!.verdict, at: '2026-09-26T11:00:00.000Z' } as Verdict;
    assert.equal(item.again, true);
    assert.equal(item.owed!.tries, 1);
    const thread = [{ id: 41, body: first.comments[0]!.body, created_at: 't', ours: true }];
    const still = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }], verdicts: { 767: item }, thread });
    const result = await review({ kind: 'review', pr: 767 }, still);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(ownerFires(still), [{ ...item.owed!.message, repo: REPO }]);
    assert.equal(still.verdictWrites.at(-1)!.verdict.owed, undefined);
  });

  test('a test-8 fail whose owed message is refused again, read again to a new comment the lane queues, owes nothing and does not warn', async () => {
    const first = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }], enqueue: 'SQS refused it' });
    await review({ kind: 'review', pr: 767 }, first);
    const item = { ...first.verdictWrites[0]!.verdict, at: '2026-09-26T11:00:00.000Z' } as Verdict;
    const thread = [{ id: 41, body: first.comments[0]!.body, created_at: 't', ours: true }];
    const green = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }], answers: [COSTS], verdicts: { 767: item }, thread, enqueue: ['SQS refused it again', undefined] });
    const result = await review({ kind: 'review', pr: 767 }, green);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(ownerFires(green).length, 1);
    assert.equal(green.verdictWrites.at(-1)!.verdict.owed, undefined);
    const reviewed = result.reviews[0] as { owed?: string, told?: string };
    assert.equal(reviewed.owed, undefined, 'the refusal belonged to the message the new one replaced');
    assert.match(String(reviewed.told), /queued/);
    assert.ok(!green.logged.some((l) => l.event === 'dispatch-review' && l.level === 'warn'), JSON.stringify(green.logged));
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('a verdict write that fails after the owed message is sent fails the review and leaves the earlier check alone', async () => {
    const { item, comment } = await owedVerdict();
    const h = harness({ verdicts: { 767: item }, thread: [{ id: 41, body: comment, created_at: 't', ours: true }], verdictWrite: 'AccessDeniedException' });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.equal(h.queued.length, 1);
    assert.deepEqual(h.checkRuns, [], 'the check the earlier review posted stands');
    assert.equal(exitCodeFor(result as never), 1);
  });

  test('with prMessages off, an owed message is cleared and sends nothing', async () => {
    const { item, comment } = await owedVerdict();
    const h = tagalong({ verdicts: { 767: item }, thread: [{ id: 41, body: comment, created_at: 't', ours: true }] }, {}, { prReview: true, prMessages: false });
    const result = await reviewTagalong(h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.queued, []);
    assert.equal(h.verdictWrites[0]!.verdict.owed, undefined);
  });
});

describe('run — what a review skips, saying nothing', () => {
  test('a draft, a closed PR, a PR into another branch, and a head and body the last marker already names', async () => {
    for (const [pull, thread, item, why] of [
      [pullRow({ draft: true }), [], null, /draft/],
      // A stacked PR: a pass would merge it into its base branch, not main.
      [pullRow({ base: 'claude/the-pr-below' }), [], null, /into claude\/the-pr-below, not main/],
      [pullRow({ state: 'closed' }), [], null, /closed/],
      [pullRow(), [{ id: 5, body: marked('Waits for a person: x (test 3).'), created_at: 't', ours: true }], itemAt(), /already reviewed/],
    ] as const) {
      const h = harness({ pulls: { 767: pull }, thread: [...thread], verdicts: { 767: item } });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
      assert.match(String(result.reviews[0]!.reason), why);
      assert.deepEqual(h.judged, [], 'the CLI is not run');
      assert.deepEqual(h.comments, []);
      assert.deepEqual(h.commentEdits, []);
      assert.equal(exitCodeFor(result as never), 0);
    }
  });

  test('a fire for a head the PR has moved past: the push\'s own fire reviews the new one', async () => {
    const h = harness({ pulls: { 767: pullRow({ headSha: MOVED }) } });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.judged, []);
  });

  test('a marker a person or another bot wrote is not the review\'s: only the dispatcher\'s App\'s counts', async () => {
    const h = harness({ thread: [{ id: 5, body: marked('Passes.'), created_at: 't', ours: false }] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
  });

  test('a new body or a new head under the last marker is read again', async () => {
    for (const [thread, item] of [
      [[{ id: 5, body: marked('Waits for a person: x (test 3).', MOVED), created_at: 't', ours: true }], itemAt(MOVED)],
      [[{ id: 5, body: marked('Waits for a person: x (test 3).', HEAD, 'an older body'), created_at: 't', ours: true }], itemAt(HEAD, { bodySha: sha256('an older body') })],
    ] as const) {
      const h = harness({ thread: [...thread], verdicts: { 767: item } });
      await review({ kind: 'review', pr: 767 }, h);
      assert.equal(h.judged.length, 1);
    }
  });

  test('a PR by someone who may not summon the dispatcher is not reviewed: only a person merges it', async () => {
    for (const association of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE']) {
      const h = harness({ pulls: { 767: pullRow({ association }) } });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped'], association);
      assert.deepEqual(h.judged, [], association);
      assert.deepEqual(h.merges, [], association);
    }
  });

  test('a PR by an author the repo\'s trust.review lists is reviewed, whoever they are; one it leaves out gets the neutral check naming the list', async () => {
    const opened = JSON.parse(factoryFile(CONFIG_PATH));
    const config = JSON.stringify({ ...opened, trust: { ...opened.trust, review: ['OWNER', 'MEMBER', 'COLLABORATOR', 'NONE'] } });
    const stranger = harness({ config, pulls: { 767: pullRow({ association: 'NONE' }) } });
    await review({ kind: 'review', pr: 767 }, stranger);
    assert.equal(stranger.judged.length, 1, 'the model reads a NONE author\'s PR where review lists NONE');
    const owners = JSON.stringify({ ...opened, trust: { ...opened.trust, task: ['OWNER'], review: ['OWNER'] } });
    const member = harness({ config: owners, pulls: { 767: pullRow({ association: 'MEMBER' }) } });
    const result = await review({ kind: 'review', pr: 767 }, member);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(member.judged, []);
    assert.deepEqual(member.checkRuns.map((c) => c.state), ['neutral']);
    assert.match(member.checkRuns[0]!.summary, /trust\.review/);
    assert.match(member.checkRuns[0]!.summary, /A person merges it\./);
  });

  test('a PR GitHub marks as a bot\'s is judged by trust.review as that bot, its login ending in [bot] though GitHub gives it none', async () => {
    const row = { number: 767, title: 't', body: '', state: 'open', draft: false, base: { ref: 'main' }, head: { sha: HEAD }, html_url: '', user: { login: 'Copilot', type: 'Bot' }, author_association: 'COLLABORATOR' };
    const fetch = (async () => new Response(JSON.stringify(row), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof globalThis.fetch;
    const pull = await githubReader({ token: 't', repo: REPO, fetch, sleep: async () => {} }).pullRequest(767);
    assert.equal(authorKind(pull), 'copilot[bot]');
    assert.ok(lets(['copilot[bot]'], pull), 'a review naming the bot reads it');
    assert.ok(!lets([...REVIEW, 'dependabot[bot]'], pull), 'a review that names it not, though GitHub calls it a collaborator, does not');
  });
});

/**
 * Dependabot's bumps: read by the Dependabot list in .github/governor.json,
 * not the checklist. Its body is its own template and its files are
 * dependency manifests the human-only list holds for a session's change.
 */
describe('run — a Dependabot PR', () => {
  const PIP: FileRow[] = [{ filename: 'normalize-lambda/requirements.txt', status: 'modified' }];

  test('a bump of files on the Dependabot list, every commit Dependabot\'s, is merged pinned to its head without the model, then commented on', async () => {
    const h = harness({ pulls: { 767: dependabotRow() }, files: PIP });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.merges, [{ pr: 767, sha: HEAD }]);
    assert.deepEqual(h.judged, [], 'the model is not asked');
    assert.deepEqual(h.transcripts, []);
    assert.equal(h.comments.length, 1);
    assert.match(h.comments[0]!.body, /^Passes the PR review: /);
    assert.match(h.comments[0]!.body, /Dependabot/);
    assert.ok(h.comments[0]!.body.includes('normalize-lambda/requirements.txt'), h.comments[0]!.body);
    assert.ok(h.comments[0]!.body.endsWith(reviewMarker(HEAD, bodyDigest(dependabotRow().body))));
    assert.deepEqual(ownerFires(h).map((f) => [f.kind, (f as { byBranch?: true }).byBranch, f.fallback]), [['message', true, undefined]], 'a pass reaches whichever session holds its branch, if one does, and takes nothing over');
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('the bumps Dependabot raises here merge: npm at the root, pip in each Lambda, bundler in each store shell', async () => {
    for (const files of [
      ['package.json', 'package-lock.json'],
      ['package-lock.json'],
      ['normalize-lambda/requirements.txt'],
      ['kokoro-lambda/requirements.txt'],
      ['clients/android/Gemfile.lock'],
      ['clients/android/Gemfile.lock', 'clients/apple/Gemfile.lock'],
      ['clients/apple/Gemfile', 'clients/apple/Gemfile.lock'],
    ]) {
      const h = harness({ pulls: { 767: dependabotRow() }, files: files.map((filename) => ({ filename, status: 'modified' })) });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged'], files.join(', '));
    }
  });

  test('a file off the Dependabot list waits for a person, naming it, and starts no session to take it over', async () => {
    for (const filename of ['dispatch/package-lock.json', '.github/workflows/ci.yml', 'kokoro-lambda/Dockerfile', 'src/voices.ts']) {
      const h = harness({ pulls: { 767: dependabotRow() }, files: [...PIP, { filename, status: 'modified' }] });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented'], filename);
      assert.deepEqual(h.merges, [], filename);
      assert.deepEqual(h.judged, [], filename);
      assert.match(h.comments[0]!.body, /^Waits for a person: /, filename);
      assert.ok(h.comments[0]!.body.includes(filename), h.comments[0]!.body);
      assert.match(h.comments[0]!.body, /A person merges it\./);
      assert.deepEqual(ownerFires(h).map((f) => f.fallback), [undefined], filename);
    }
  });

  test('a file on the list added, removed or renamed waits for a person: a bump only modifies a manifest', async () => {
    for (const file of [
      { filename: 'normalize-lambda/requirements.txt', status: 'added' },
      { filename: 'package-lock.json', status: 'removed' },
      { filename: 'package-lock.json', status: 'renamed', previous: 'npm-shrinkwrap.json' },
    ]) {
      const h = harness({ pulls: { 767: dependabotRow() }, files: [file] });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented'], file.status);
      assert.deepEqual(h.merges, [], file.status);
      assert.ok(h.comments[0]!.body.includes(file.filename), h.comments[0]!.body);
    }
  });

  test('a commit someone else pushed, or one GitHub did not verify, waits for a person, naming the commit', async () => {
    const OTHER = 'c0ffeec0ffeec0ffeec0ffeec0ffeec0ffeec0ff';
    for (const commit of [
      { sha: OTHER, author: 'a-member', committer: 'web-flow', verified: true },
      { sha: OTHER, author: null, committer: null, verified: false },
      { sha: OTHER, author: 'dependabot[bot]', committer: 'web-flow', verified: false },
      { sha: OTHER, author: 'dependabot[bot]', committer: 'a-member', verified: true },
    ]) {
      const h = harness({ pulls: { 767: dependabotRow() }, files: PIP, commits: [DEPENDABOT_COMMIT, commit] });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented'], JSON.stringify(commit));
      assert.deepEqual(h.merges, []);
      assert.ok(h.comments[0]!.body.includes(OTHER.slice(0, 12)), h.comments[0]!.body);
      assert.match(h.comments[0]!.body, /A person merges it\./);
    }
  });

  test('a hold said already edits its comment in place on Dependabot\'s rebase', async () => {
    const files: FileRow[] = [...PIP, { filename: 'src/voices.ts', status: 'modified' }];
    const first = harness({ pulls: { 767: dependabotRow() }, files });
    await review({ kind: 'review', pr: 767 }, first);
    const said = first.comments[0]!.body;
    const h = harness({ pulls: { 767: dependabotRow({ headSha: MOVED }) }, files, ciRuns: [ciRun({ head_sha: MOVED })], thread: [{ id: 9, body: said, created_at: 't', ours: true }], verdicts: { 767: writtenBy(first) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(h.comments, []);
    assert.equal(h.commentEdits[0]!.id, 9);
  });

  test('a conflict is Dependabot\'s to rebase: no comment and no merge, and the rebase\'s push is reviewed', async () => {
    const h = harness({ pulls: { 767: [dependabotRow({ mergeable: null }), dependabotRow({ mergeable: false })] }, files: PIP });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.match(String(result.reviews[0]!.reason), /Dependabot rebases/);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.merges, []);
  });

  test('another bot, or a person outside the repository, is still not read: only Dependabot is', async () => {
    for (const over of [{ author: 'renovate[bot]' }, { author: 'dependabot' }, { author: 'someone' }]) {
      const h = harness({ pulls: { 767: dependabotRow(over) }, files: PIP });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped'], over.author);
      assert.deepEqual(h.merges, [], over.author);
      assert.deepEqual(h.comments, [], over.author);
    }
  });

  test('a session\'s PR changing the same manifests is still held to the checklist and the human-only list', async () => {
    const h = harness({ files: [{ filename: 'package-lock.json', status: 'modified' }] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.match(h.comments[0]!.body, /human-only list/);
    assert.deepEqual(h.merges, []);
  });
});

describe('run — a fail said already', () => {
  // Worded as before #780, so a comment already posted still matches a fail on its test.
  const said = 'Waits for a person: the change adds an IAM grant (test 3). No edit to the description meets this one. A person merges it.';

  test('the same test and conclusion moves the marker in the existing comment to the head and body just reviewed', async () => {
    const h = harness({ answers: [IAM], thread: [{ id: 41, body: marked(said, MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.commentEdits, [{ id: 41, body: asked(textOf(IAM)) }]);
  });

  test('the same test and conclusion, reworded, edits the existing comment to the new words and posts nothing', async () => {
    const reworded: Answer = { ...IAM, reason: 'it grants a new IAM permission to the task role' };
    const h = harness({ answers: [reworded], thread: [{ id: 41, body: marked(said, MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.commentEdits, [{ id: 41, body: asked(textOf(reworded)) }]);
  });

  test('a different test, or the same test with a different conclusion, is a new comment', async () => {
    for (const answer of [{ ...IAM, test: 5 }, COSTS] as Answer[]) {
      const h = harness({ answers: [answer], thread: [{ id: 41, body: marked(said, MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented'], JSON.stringify(answer));
      assert.equal(h.comments.length, 1);
      assert.deepEqual(h.commentEdits, []);
    }
  });

  test('a fail after a conflict comment is a new comment', async () => {
    const conflict = textOf({ conclusion: 'success', reason: 'closes #748 as written' }, true);
    const h = harness({ answers: [IAM], thread: [{ id: 41, body: marked(conflict, MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(h.comments.length, 1);
    assert.deepEqual(h.commentEdits, []);
  });
});

describe('run — a conflict said already', () => {
  const said = textOf({ conclusion: 'success', reason: 'closes #748 as written' }, true);

  test('a conflict after a conflict comment, reworded, edits that comment to the new words and posts nothing', async () => {
    const h = harness({ pulls: { 767: pullRow({ mergeable: false }) }, thread: [{ id: 41, body: marked(said, HEAD, 'an older body'), created_at: 't', ours: true }], verdicts: { 767: itemAt(HEAD, { bodySha: sha256('an older body') }) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.commentEdits, [{ id: 41, body: asked(textOf(PASS, true)) }]);
    assert.deepEqual(h.merges, []);
  });

  test('a conflict after a merge to main\'s conflict comment edits that comment and posts nothing; at a new body, the owner hears it as it now reads', async () => {
    const merged = mergeConflictText({ mainSha: MOVED, merged: 793 });
    const h = harness({ pulls: { 767: pullRow({ mergeable: false }) }, thread: [{ id: 41, body: marked(merged, HEAD, `${BODY}\n${merged}`), created_at: 't', ours: true }], verdicts: { 767: itemAt(HEAD, { bodySha: sha256(`${BODY}\n${merged}`) }) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.commentEdits, [{ id: 41, body: asked(textOf(PASS, true)) }]);
    const fires = ownerFires(h);
    assert.equal(fires.length, 1);
    assert.ok(fires[0]!.text!.includes(textOf(PASS, true)));
  });

  test('a conflict after a fail comment is a new comment', async () => {
    const h = harness({ pulls: { 767: pullRow({ mergeable: false }) }, thread: [{ id: 41, body: marked(textOf(IAM), MOVED), created_at: 't', ours: true }], verdicts: { 767: itemAt(MOVED) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['conflict']);
    assert.equal(h.comments.length, 1);
    assert.deepEqual(h.commentEdits, []);
  });
});

/**
 * A PR that catches up to its base gets a new head, and the model would be
 * asked the question it already answered: its prompt holds the PR's title
 * and body, the tickets it closes, its changed-file lines and any quoted
 * files' text, none of which a merge from main changes. Where the last
 * review at an earlier head was a pass, and what the model would read hashes
 * the same, the pass is posted again at the new head with no model call.
 * Every test decided in code still runs first, and a fail is never reused.
 */
describe('run: a pass reused at a new head', () => {
  const EARLIER = 'e'.repeat(40);
  const LATER = '9'.repeat(40);
  const QUOTED = 'docs/constraints/review.md';
  /** Each file's text at the merge base and at `head`, the quoted rule changed from `before` to `after`. */
  const ruleTexts = (head: string, before = 'The old rule.', after = 'The new rule.') => ({ [`${MERGE_BASE}:${QUOTED}`]: before, [`${head}:${QUOTED}`]: after });
  type Over = Parameters<typeof harness>[0];
  /** The item each comment's review wrote beside it, by the comment. */
  const items = new Map<string, Verdict>();
  /** The review's comment at `head`, by a turn reviewing the PR there, over `over`. */
  const reviewedAt = async (head: string, over: Over = {}) => {
    const h = harness({ pulls: { 767: pullRow({ headSha: head, mergeable: false }) }, ciRuns: [ciRun({ head_sha: head })], ...over });
    await review({ kind: 'review', pr: 767 }, h);
    const said = h.comments[0]?.body ?? h.commentEdits[0]?.body;
    assert.ok(said !== undefined, 'the earlier review posted a comment');
    items.set(said, writtenBy(h));
    return said;
  };
  const ours = (body: string): Thread[] => [{ id: 41, body, created_at: 't', ours: true }];
  /** A thread holding an earlier review's comment, and that review's item in the state table. */
  const seen = (said: string) => ({ thread: ours(said), verdicts: { 767: items.get(said)! } });

  test('a PR passed at one head, given a new head with the same body, tickets and file list, passes at the new head with no model call', async () => {
    // The #414 shape: a conflict at the earlier head, the model's pass in it, and a push that only merges main.
    const earlier = await reviewedAt(EARLIER);
    assert.match(earlier, /^Passes the PR review, but conflicts with its base/);
    const h = harness({ ...seen(earlier) });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(h.judged, [], 'no model call');
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.checkRuns.map((c) => [c.sha, c.state]), [[HEAD, 'success']], 'the check names the new head');
    assert.deepEqual(h.merges, [{ pr: 767, sha: HEAD }]);
    const said = h.comments[0]!.body;
    assert.match(said, new RegExp(`^Passes the PR review: ${PASS.reason}\\. Reuses the answer given at ${EARLIER}: nothing the model reads has changed since\\.\\n\\n<!-- governor:pr-review ${HEAD} ${sha256(BODY)} [0-9a-f]{64} -->$`));
  });

  test('a pass the owner merges is reused too, and a reused pass again at a later head names the head the answer was given at', async () => {
    const earlier = await reviewedAt(EARLIER, { config: tagalongFile(), tickets: { 748: { labels: ['claimed'] } }, pulls: { 767: pullRow({ headSha: EARLIER }) } });
    assert.match(earlier, /^Passes the PR review: .* The repo's owner merges it\./);
    const middle = await reviewedAt(HEAD, { config: tagalongFile(), tickets: { 748: { labels: ['claimed'] } }, pulls: { 767: pullRow() }, answers: () => { throw new Error('the model was asked'); }, ...seen(earlier) });
    assert.match(middle, new RegExp(`^Passes the PR review: ${PASS.reason}\\. Reuses the answer given at ${EARLIER}: nothing the model reads has changed since\\. The repo's owner merges it\\.\\n\\n<!-- governor:pr-review ${HEAD} `));
    const h = tagalong({ pulls: { 767: pullRow({ headSha: LATER }) }, ciRuns: [ciRun({ head_sha: LATER })], ...seen(middle) });
    const result = await reviewTagalong(h);
    assert.deepEqual(h.judged, []);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['passed']);
    assert.deepEqual(h.checkRuns.map((c) => [c.sha, c.state]), [[LATER, 'success']]);
    assert.match(h.comments[0]!.body, new RegExp(`Reuses the answer given at ${EARLIER}: .*\\n\\n<!-- governor:pr-review ${LATER} `));
  });

  test('a neutral at an earlier head is never reused: the model is asked again at the new head', async () => {
    const earlier = await reviewedAt(EARLIER, { pulls: { 767: pullRow({ headSha: EARLIER }) }, answers: [DOUBT] });
    assert.match(earlier, /^Waits for a person: /);
    assert.equal(items.get(earlier)!.pass, null, 'the verdict offers nothing for reuse');
    const h = harness({ ...seen(earlier) });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1, 'the model is asked');
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.doesNotMatch(h.comments[0]!.body, /Reuses the answer/);
  });

  test('a quoted file the same at the base and the head reuses the pass', async () => {
    const files: FileRow[] = [...FILES, { filename: QUOTED, status: 'modified' }];
    const earlier = await reviewedAt(EARLIER, { files, texts: ruleTexts(EARLIER) });
    const h = harness({ files, texts: ruleTexts(HEAD), ...seen(earlier) });
    await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(h.judged, []);
    assert.match(h.comments[0]!.body, /^Passes the PR review: .* Reuses the answer given at /);
  });

  test('a new head that changes the file list, a closing ticket\'s text or labels, or a quoted file\'s text at the base or the head asks the model', async () => {
    const files: FileRow[] = [...FILES, { filename: QUOTED, status: 'modified' }];
    const earlier = await reviewedAt(EARLIER, { files, texts: ruleTexts(EARLIER) });
    const changes: Array<[string, Over]> = [
      ['the file list', { files: [...files, { filename: 'src/added.ts', status: 'added' }], texts: ruleTexts(HEAD) }],
      ['a file\'s status', { files: [FILES[0]!, { filename: 'docs/claude-code-setup.md', status: 'removed' }, files[2]!], texts: ruleTexts(HEAD) }],
      ['the ticket\'s text', { files, texts: ruleTexts(HEAD), tickets: { 748: { body: '## Acceptance criteria\n\n- It reviews, and says why.' } } }],
      ['the ticket\'s labels', { files, texts: ruleTexts(HEAD), tickets: { 748: { labels: ['mode: afk', 'type: nfr', 'workflow: under development', 'size: s'] } } }],
      ['the quoted file at the base', { files, texts: ruleTexts(HEAD, 'The older rule.') }],
      ['the quoted file at the head', { files, texts: ruleTexts(HEAD, 'The old rule.', 'The newer rule.') }],
      ['the title', { files, texts: ruleTexts(HEAD), pulls: { 767: pullRow({ title: 'Another title' }) } }],
    ];
    for (const [what, over] of changes) {
      const h = harness({ ...over, ...seen(earlier) });
      await review({ kind: 'review', pr: 767 }, h);
      assert.equal(h.judged.length, 1, what);
      assert.doesNotMatch(h.comments[0]?.body ?? '', /Reuses the answer/, what);
    }
  });

  test('a new head whose last review failed asks the model', async () => {
    const earlier = await reviewedAt(EARLIER, { answers: [COSTS], pulls: { 767: pullRow({ headSha: EARLIER }) } });
    assert.match(earlier, /^Waits for a description edit: /);
    const h = harness({ ...seen(earlier) });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
  });

  test('a tests-in-code fail at the new head still fails, whatever the earlier pass', async () => {
    const earlier = await reviewedAt(EARLIER);
    const red = harness({ ...seen(earlier), required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await review({ kind: 'review', pr: 767 }, red);
    assert.match(red.comments[0]!.body, /^Waits for a push: the required check `gate` is red on its head \(test 8\)/);
    assert.deepEqual(red.checkRuns.map((c) => c.state), ['failure']);
    const conflict = harness({ ...seen(earlier), pulls: { 767: pullRow({ mergeable: false }) } });
    const conflicted = await review({ kind: 'review', pr: 767 }, conflict);
    assert.deepEqual(conflicted.reviews.map((r) => r.outcome), ['marker-moved'], 'the conflict comment is edited to the new head');
    assert.deepEqual(conflict.merges, []);
    assert.deepEqual(conflict.checkRuns.map((c) => c.state), ['failure']);
    const human = harness({ ...seen(earlier), files: [...FILES, { filename: 'infra/stack.yml', status: 'modified' }] });
    await review({ kind: 'review', pr: 767 }, human);
    assert.match(human.comments[0]!.body, /^Waits for a person: `infra\/stack\.yml` is on the human-only list/);
    for (const h of [red, conflict, human]) {
      assert.deepEqual(h.judged, []);
      assert.deepEqual(h.merges, []);
    }
  });

  test('a verdict naming no read digest, under a marker with no hash, asks the model', async () => {
    const earlier = await reviewedAt(EARLIER);
    const unhashed = earlier.replace(/ [0-9a-f]{64} -->$/, ' -->');
    assert.match(unhashed, new RegExp(`<!-- governor:pr-review ${EARLIER} ${sha256(BODY)} -->$`));
    // The review that wrote it put no read digest in the table either: a verdict naming none offers nothing.
    const h = harness({ thread: ours(unhashed), verdicts: { 767: { ...items.get(earlier)!, readSha: null } } });
    await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1);
  });

  test('a body edited since the pass asks the model', async () => {
    const earlier = await reviewedAt(EARLIER);
    const h = harness({ ...seen(earlier), pulls: { 767: pullRow({ body: `${BODY}\n\nOne more line.` }) } });
    await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1);
  });
});

/**
 * A person with write access can edit any comment on the repo, governor's
 * included. So the review reads its earlier verdict, the head, the body
 * digest, the read digest and the pass's reason, from its item in the
 * state table, and the comment stays the record people read. Comment text
 * edited to a pass neither merges nor is offered for reuse.
 */
describe('fitness: run, the review reads its earlier verdict from the state table, never from comment text (pr-review.md)', () => {
  const EARLIER = 'e'.repeat(40);
  const FAIL_ITEM = (head: string, readSha: string | null = READ): Verdict => ({ headSha: head, bodySha: sha256(BODY), readSha, pass: null, again: false, at: '2026-09-26T11:00:00.000Z' });
  const reused = (head: string) => `${textOf(PASS)} Reuses the answer given at ${head}: nothing the model reads has changed since.`;

  test('no production module exports a parser that reads a pass or a held pass back from comment text', async () => {
    const comment = await import('../dispatch/webhook/review-comment.mjs') as Record<string, unknown>;
    for (const name of ['passOf', 'heldPassReason']) assert.equal(comment[name], undefined, `review-comment.mjs exports ${name}`);
    for (const file of readdirSync(new URL('../dispatch/', import.meta.url), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.mjs'))) {
      const text = readFileSync(new URL(`../dispatch/${file}`, import.meta.url), 'utf8');
      assert.doesNotMatch(text, /\b(passOf|heldPassReason|HELD_PASS)\b/, `dispatch/${file} reads a pass from comment text`);
    }
  });

  test('a fail comment edited into a pass, its marker carrying the read digest, is offered for no reuse at a new head: the model is asked', async () => {
    const edited = asked(textOf(PASS), EARLIER);
    const h = harness({ thread: [{ id: 41, body: edited, created_at: 't', ours: true }], verdicts: { 767: FAIL_ITEM(EARLIER) }, answers: [COSTS] });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.equal(h.judged.length, 1, 'the model is asked');
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.merges, []);
    assert.doesNotMatch(h.comments[0]?.body ?? '', /Reuses the answer/);
  });

  test('a fail comment edited into the old held-pass wording, at the head and body the table\'s fail names, merges nothing and asks nothing', async () => {
    const h = harness({ thread: [{ id: 41, body: marked(HELD), created_at: 't', ours: true }], verdicts: { 767: FAIL_ITEM(HEAD) } });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.judged, []);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.commentEdits, []);
    assert.deepEqual(h.verdictWrites, []);
  });

  test('a pass the table holds is reused whatever its comment now says', async () => {
    const item: Verdict = { ...FAIL_ITEM(EARLIER), pass: { reason: PASS.reason, at: EARLIER } };
    const h = harness({ thread: [{ id: 41, body: asked(textOf(COSTS), EARLIER), created_at: 't', ours: true }], verdicts: { 767: item } });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(h.judged, []);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.equal(h.comments[0]!.body, asked(reused(EARLIER)));
  });

  test('every review that comments records its verdict after the comment, over the item it read', async () => {
    const pass = harness({ verdicts: { 767: null } });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, pass);
    assert.deepEqual(pass.verdictWrites, [{ repo: REPO, pr: 767, read: null, verdict: { headSha: HEAD, bodySha: sha256(BODY), readSha: READ, pass: { reason: PASS.reason, at: HEAD }, again: false, proseSha: proseDigest(BODY) } }]);
    const read = FAIL_ITEM(EARLIER);
    const fail = harness({ verdicts: { 767: read }, answers: [COSTS] });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, fail);
    assert.deepEqual(fail.verdictWrites, [{ repo: REPO, pr: 767, read, verdict: { headSha: HEAD, bodySha: sha256(BODY), readSha: READ, pass: null, again: false, proseSha: proseDigest(BODY) } }]);
    const red = harness({ verdicts: { 767: null }, required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, red);
    assert.deepEqual(red.verdictWrites.map((w) => [w.verdict.readSha, w.verdict.pass, w.verdict.again]), [[null, null, true]], 'a test-8 fail is read again at the same head');
    const refused = harness({ verdicts: { 767: null }, comment: async () => { throw new Error('POST /comments failed: 500'); } });
    await review({ kind: 'review', pr: 767, headSha: HEAD }, refused);
    assert.deepEqual(refused.verdictWrites, [], 'a comment GitHub refused records no verdict, so the next fire reads the PR again');
  });

  test('a verdict write that fails after the comment fails the review loudly, and leaves the check the comment matches', async () => {
    const h = harness({ config: tagalongFile(), tickets: { 748: { labels: ['claimed'] } }, verdicts: { 767: null }, verdictWrite: 'ProvisionedThroughputExceededException' });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => [r.outcome, r.error]), [['failed', 'ProvisionedThroughputExceededException']]);
    assert.equal(h.comments.length, 1, 'the pass is said');
    assert.deepEqual(h.checkRuns.map((c) => c.state), ['success'], 'no failure check under a comment that says it passes');
  });

  test('a PR the table says was reviewed at its head and body reads no comment thread: the thread is read only to edit it', async () => {
    const h = harness({ verdicts: { 767: FAIL_ITEM(HEAD) } });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.threadReads, []);
  });

  test('a verdict that cannot be read fails the review: nothing merges and nothing is said', async () => {
    const h = harness({ verdicts: 'AccessDeniedException: dynamodb:GetItem' });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => [r.outcome, r.error]), [['failed', 'AccessDeniedException: dynamodb:GetItem']]);
    assert.deepEqual(h.judged, []);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.comments, []);
  });
});

const RUN_URL = `https://github.com/${REPO}/actions/runs/900`;
/** The held pass as the earlier review wrote it, still on PRs reviewed before the change. It carries no `governor` check. */
const HELD = `Passes the PR review: ${PASS.reason}. The merge waits for Deploy Prod run [900](${RUN_URL}) (in_progress) to end, and the review after it merges.`;

/**
 * No run holds a merge but the PR's own CI run at its head. An earlier
 * review held every pass while a Deploy Prod run was unfinished; the one
 * delivery workflow needs no hold, so a deploy, or any run but the CI
 * workflow's at the head, holds nothing. The CI run at the head is test 8's,
 * as a required check is, and its end queues the review again. A PR whose
 * newest review is a held pass from before this change is judged again on
 * its next review: the review reads its verdict from the state table, never
 * from comment text, and no item there holds a pass.
 */
describe('fitness: run — no run but the CI workflow\'s at the head holds a merge (dispatcher-workflows.md)', () => {
  test('no code path holds a merge for a deploy\'s run: the review takes no promotion, and the turn reads no deploy runs', () => {
    const review = readFileSync(new URL('../dispatch/review.mjs', import.meta.url), 'utf8');
    const turn = readFileSync(new URL('../dispatch/turn.mjs', import.meta.url), 'utf8');
    for (const [text, name] of [[review, 'review.mjs'], [turn, 'turn.mjs']] as const) {
      assert.doesNotMatch(text, /promotion\s*[:=(]/, `${name} takes or asks a promotion`);
      assert.doesNotMatch(text, /deploy-prod\.yml|workflowRuns\('deliver\.yml'/, `${name} reads a deploy workflow's runs`);
      assert.doesNotMatch(text, /\('held'\)|'held'\s*\|\s*'skipped'/, `${name} knows a held outcome`);
    }
    assert.doesNotMatch(review, /workflowRuns\(/, 'the review reads no workflow\'s runs list, only the CI workflow\'s runs at the head');
    assert.doesNotMatch(review, /heldPassReason/, 'no comment text merges a pass: the review reads its verdict from the state table');
  });

  test('a pass merges whatever else is running: the review reads only the CI workflow\'s runs, at the PR\'s head', async () => {
    const h = harness({ ciRuns: [ciRun(), ciRun({ id: 901, path: '.github/workflows/deploy-prod.yml', status: 'in_progress', conclusion: null })] });
    const result = await review({ kind: 'review', pr: 767, headSha: HEAD }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.ciReads, [[CI, HEAD]]);
    assert.deepEqual(h.merges, [{ pr: 767, sha: HEAD }]);
    assert.deepEqual(h.comments, [{ issue: 767, body: asked(textOf(PASS)) }]);
  });

  test('a repo whose file names no `workflows.ci` reads no workflow runs', async () => {
    const h = tagalong();
    assert.deepEqual((await reviewTagalong(h)).reviews.map((r) => r.outcome), ['passed']);
    assert.deepEqual(h.ciReads, []);
  });

  test('a repo whose CI runs only after the merge sets `review.waitForCi` false: the review reads no workflow runs', async () => {
    const opened = JSON.parse(factoryFile(CONFIG_PATH));
    const config = JSON.stringify({ ...opened, prReview: { ...opened.prReview, waitForCi: false } });
    for (const runs of [[], [ciRun({ conclusion: 'failure' })], [ciRun({ status: 'in_progress', conclusion: null })]]) {
      const h = harness({ config, ciRuns: runs });
      const turn = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['merged'], JSON.stringify(runs));
      assert.equal(h.judged.length, 1, 'the review reaches the model');
      assert.deepEqual(h.ciReads, [], 'no workflow runs are read');
      assert.deepEqual(h.checkRuns.map((c) => c.state), ['success']);
    }
  });

  test('with `review.waitForCi` false, a required check or a `requireChecks` entry still fails or holds test 8', async () => {
    const opened = JSON.parse(factoryFile(CONFIG_PATH));
    const config = (review: Record<string, unknown> = {}) => JSON.stringify({ ...opened, prReview: { ...opened.prReview, waitForCi: false, ...review } });
    const red = harness({ config: config(), required: ['gate'], checks: [{ name: 'gate', state: 'red' }], ciRuns: [] });
    await review({ kind: 'review', pr: 767 }, red);
    assert.equal(red.judged.length, 0);
    assert.match(red.comments[0]!.body, /^Waits for a push: the required check `gate` is red on its head \(test 8\)\./);
    const pending = harness({ config: config(), required: ['gate'], checks: [{ name: 'gate', state: 'pending' }], ciRuns: [] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, pending)).reviews.map((r) => r.outcome), ['skipped']);
    assert.equal(pending.checkRuns[0]!.title, 'Waits for its required checks to finish.');
    const listed = harness({ config: config({ requireChecks: ['codeql'] }), checks: [{ name: 'codeql', state: 'red' }], ciRuns: [] });
    await review({ kind: 'review', pr: 767 }, listed);
    assert.match(listed.comments[0]!.body, /^Waits for a push: the required check `codeql` is red on its head \(test 8\)\./);
    const unposted = harness({ config: config({ requireChecks: ['codeql'] }), ciRuns: [] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, unposted)).reviews.map((r) => r.outcome), ['skipped']);
    for (const h of [red, pending, listed, unposted]) assert.deepEqual(h.ciReads, []);
  });

  test('a held pass from before the change, with no item in the table, is judged again: its comment text merges nothing', async () => {
    const h = harness({ thread: [{ id: 41, body: marked(HELD), created_at: 't', ours: true }], verdicts: { 767: null } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1, 'the model is asked');
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.commentEdits, []);
    assert.deepEqual(h.comments.map((c) => c.body), [asked(textOf(PASS))]);
  });

  test('a held pass on a human-only path, with no item, is not merged', async () => {
    const h = harness({ files: [{ filename: '.claude/skills/pr-review/SKILL.md', status: 'modified' }], thread: [{ id: 41, body: marked(HELD), created_at: 't', ours: true }], verdicts: { 767: null } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.match(String(result.reviews[0]!.reason), /test 7/);
    assert.deepEqual(h.merges, []);
  });

  test('the review reads the thread through its own repo\'s reader, the one built as the dispatcher\'s App', async () => {
    const h = harness();
    await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual([...new Set(h.readerRepos)], [REPO]);
  });

  test('another bot\'s held pass at the current head and body is judged again, not merged on', async () => {
    const h = harness({ thread: [{ id: 41, body: marked(HELD), created_at: 't', ours: false }] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 1);
    assert.deepEqual(h.commentEdits, []);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.equal(h.comments.length, 1);
  });

  test('a held pass on an older head or body is judged again', async () => {
    for (const [body, item] of [[marked(HELD, MOVED), itemAt(MOVED)], [marked(HELD, HEAD, 'an older body'), itemAt(HEAD, { bodySha: sha256('an older body') })]] as const) {
      const h = harness({ thread: [{ id: 41, body, created_at: 't', ours: true }], verdicts: { 767: item } });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.equal(h.judged.length, 1);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
      assert.equal(h.comments.length, 1);
    }
  });
});

describe('run — the merge', () => {
  test('mergeable not yet computed is read again until it is; null is not a conflict', async () => {
    const h = harness({ pulls: { 767: [pullRow({ mergeable: null }), pullRow({ mergeable: null }), pullRow({ mergeable: true })] } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.ok(h.reads.length >= 3);
  });

  test('a conflict is a comment telling the author session the base merge is its to push, and no merge', async () => {
    const h = harness({ pulls: { 767: [pullRow({ mergeable: null }), pullRow({ mergeable: false })] } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['conflict']);
    assert.deepEqual(h.merges, []);
    assert.match(h.comments[0]!.body, /conflict/i);
    assert.match(h.comments[0]!.body, /base/);
    assert.match(h.comments[0]!.body, /governor:pr-review/);
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('mergeable GitHub never computes is a fault, with nothing posted', async () => {
    const h = harness({ pulls: { 767: pullRow({ mergeable: null }) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.merges, []);
    assert.equal(exitCodeFor(result as never), 1);
  });

  test('a push while the review ran: nothing is posted or merged, and the push\'s fire reviews it', async () => {
    const h = harness({ pulls: { 767: [pullRow(), pullRow({ headSha: MOVED })] } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.comments, []);
    assert.deepEqual(h.merges, []);
  });

  test('a merge the App may not make is refused out loud: the turn fails, so dispatch-failed says so', async () => {
    const h = harness({ merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 403 Forbidden: Resource not accessible by integration'), { status: 403 }); } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.match(String(result.reviews[0]!.error), /403/);
    assert.equal(exitCodeFor(result as never), 1);
    // No marker names the head, so the next fire reads it again.
    assert.deepEqual(h.comments, []);
  });

  test('a merge GitHub refuses while the review\'s own governor check reads pending is tried again, and the pass keeps its success check', async () => {
    let refusals = 2;
    const h = harness({
      merge: async () => {
        if (refusals > 0) {
          refusals -= 1;
          throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed: Repository rule violations found\n\nRequired status check "governor" is in progress.'), { status: 405 });
        }
        return { merged: true, sha: 'm' };
      },
    });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.writes.filter((w) => w.startsWith('check') || w === 'merge'), ['check success', 'merge', 'merge', 'merge']);
    assert.equal(h.checkRuns.at(-1)!.state, 'success');
    assert.equal(h.comments.length, 1);
  });

  test('a merge refused for another required check is not tried again', async () => {
    const h = harness({ merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed: Required status check "gate" is in progress.'), { status: 405 }); } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.equal(h.merges.length, 1);
  });

  test('a merge refused for a pending governor check beside another rule is not tried again', async () => {
    const h = harness({ merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed: Repository rule violations found\n\nRequired status check "gate" is failing.\nRequired status check "governor" is in progress.'), { status: 405 }); } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.equal(h.merges.length, 1);
  });

  test('a merge refused for a governor check the installation could not write is not tried again', async () => {
    const h = harness({
      checkRun: async () => { throw Object.assign(new Error('POST /check-runs failed: 403 Resource not accessible by integration'), { status: 403 }); },
      merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed: Required status check "governor" is expected.'), { status: 405 }); },
    });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.equal(h.merges.length, 1);
  });

  test('a merge still refused for a pending governor check after every try says the merge failed, not that the review did not run', async () => {
    const h = harness({ merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed: Required status check "governor" is in progress.'), { status: 405 }); } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
    assert.ok(h.merges.length > 1);
    const last = h.checkRuns.at(-1)!;
    assert.equal(last.state, 'failure');
    assert.equal(last.title, 'The merge failed.');
    assert.match(last.summary, /in progress/);
    assert.match(last.summary, /A push or an edit to the description runs it again\./);
  });

  test('a PR turned back into a draft while the review ran is not merged', async () => {
    const h = harness({ pulls: { 767: [pullRow(), pullRow({ draft: true })] } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.comments, []);
  });

  test('a PR retargeted off main while the review ran is not merged', async () => {
    const h = harness({ pulls: { 767: [pullRow(), pullRow({ base: 'claude/the-pr-below' })] } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.comments, []);
  });

});


/**
 * A fail the author session meets, by an edit or a claim, beside a test 7
 * no edit meets: a person merges the PR, and the session still hears its
 * part, which the person's merge would otherwise carry (a closing
 * keyword below the top lines, beside a `.claude/**` path).
 */
describe('run — the author session\'s part of a PR a person merges', () => {
  const HOOK: FileRow = { filename: '.claude/skills/pii-tokenise/hooks/register.js', status: 'modified' };
  const PROSE = 'Closes #748\n\n## Left for later\n\n- Dismissed: `Closes #12 and #13` read as prose.\n\nhttps://claude.ai/code/session_01OWNER';
  const edit = /^Waits for a description edit, then a person: /;
  const person = /^Waits for a person: /;
  /** The session's part, then the path a person merges past. */
  const inOrder = (text: string, test: number) => new RegExp(`\\(test ${test}\\)\\. [\\s\\S]*Test 7 fails whatever the description says: [\\s\\S]*${HOOK.filename.replace(/\./g, '\\.')}[\\s\\S]* A person merges it\\.`).test(text);

  test('a closing keyword below the top lines, beside a human-only path: the edit, then the person, and the owner session hears it', async () => {
    const h = harness({ pulls: { 767: pullRow({ body: PROSE }) }, files: [...FILES, HOOK] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(h.judged, []);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    const text = h.comments[0]!.body;
    assert.match(text, edit, text);
    assert.ok(text.includes('`Closes #12`'), text);
    assert.ok(inOrder(text, 1), text);
    assert.deepEqual(ownerFires(h).map((f) => [f.kind, f.on]), [['message', 767]]);
  });

  test('every test-1 fail an edit meets is the session\'s beside a human-only path: an issue that does not exist, a pull request', async () => {
    for (const ticket of [null, { pull: true }]) {
      const h = harness({ tickets: { 748: ticket }, files: [HOOK] });
      await review({ kind: 'review', pr: 767 }, h);
      const text = h.comments[0]!.body;
      assert.match(text, edit, text);
      assert.ok(inOrder(text, 1), text);
      assert.equal(ownerFires(h).length, 1, text);
    }
  });

  test('a ticket still `ready for development`, beside a human-only path: the claim, then the person, and the owner session hears it', async () => {
    const h = harness({ tickets: { 748: { labels: ['mode: afk', 'type: nfr', 'workflow: ready for development'] } }, files: [HOOK] });
    await review({ kind: 'review', pr: 767 }, h);
    const text = h.comments[0]!.body;
    assert.match(text, /^Waits for its ticket to be claimed, then a person: /, text);
    assert.match(text, /#748, is not yet `workflow: under development`[\s\S]*\(test 1\)/, text);
    assert.ok(inOrder(text, 1), text);
    assert.deepEqual(ownerFires(h).map((f) => [f.kind, f.on]), [['message', 767]]);
  });

  test('a test-1 fail no edit meets, beside a human-only path, is a person\'s alone: the owner hears it, and no fallback takes the PR over', async () => {
    const h = harness({ tickets: { 748: { state: 'closed' } }, files: [HOOK] });
    await review({ kind: 'review', pr: 767 }, h);
    const text = h.comments[0]!.body;
    assert.match(text, person, text);
    assert.deepEqual(ownerFires(h).map((f) => [f.on, f.fallback]), [[767, undefined]]);
  });

  test('the session\'s edit made, the next review says the person\'s part alone, in a new comment the owner hears with no fallback', async () => {
    const before = harness({ pulls: { 767: pullRow({ body: PROSE }) }, files: [HOOK] });
    await review({ kind: 'review', pr: 767 }, before);
    const fixed = PROSE.replace('`Closes #12 and #13`', 'a closing keyword in code');
    const h = harness({ pulls: { 767: pullRow({ body: fixed }) }, files: [HOOK], thread: [{ id: 41, body: before.comments[0]!.body, created_at: 't', ours: true }], verdicts: { 767: writtenBy(before) } });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.commentEdits, []);
    const text = h.comments[0]!.body;
    assert.match(text, person, text);
    assert.deepEqual(ownerFires(h).map((f) => [f.on, f.fallback]), [[767, undefined]]);
  });

  test('a person\'s fail said already, then an edit the session owes: a new comment the owner session hears, not an edit in place', async () => {
    const before = harness({ files: [HOOK] });
    await review({ kind: 'review', pr: 767 }, before);
    assert.match(before.comments[0]!.body, person);
    const h = harness({ pulls: { 767: pullRow({ body: PROSE }) }, files: [HOOK], thread: [{ id: 41, body: before.comments[0]!.body, created_at: 't', ours: true }], verdicts: { 767: writtenBy(before) } });
    await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(h.commentEdits, []);
    assert.match(h.comments[0]!.body, edit);
    assert.equal(ownerFires(h).length, 1);
  });
});

describe('run — the answer', () => {
  test('an answer the CLI did not give, or not in the schema, is a fault with nothing posted', async () => {
    for (const output of [
      'not json',
      JSON.stringify({ type: 'result', is_error: true, result: 'overloaded', session_id: 's' }),
      JSON.stringify({ type: 'result', is_error: false, result: '{"answer":"maybe"}', session_id: 's' }),
      JSON.stringify({ type: 'result', is_error: false, result: '{"answer":"fail","reason":"no test named"}', session_id: 's' }),
    ]) {
      const h = harness({ answers: () => output });
      const result = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed'], output);
      assert.deepEqual(h.comments, []);
      assert.deepEqual(h.merges, []);
    }
  });
});

describe('run — a review of every open PR', () => {
  test('a fire naming no PR reads each open, non-draft PR in turn', async () => {
    const h = harness({
      open: [{ number: 767, draft: false }, { number: 773, draft: true }, { number: 780, draft: false }],
      pulls: { 767: pullRow(), 780: pullRow({ number: 780 }) },
      answers: [IAM, COSTS],
    });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'commented'], [780, 'commented']]);
    assert.deepEqual(h.comments.map((c) => c.issue), [767, 780]);
  });

  test('a sweep reads the default branch\'s required checks once, not once per PR', async () => {
    const h = harness({
      open: [{ number: 767, draft: false }, { number: 780, draft: false }],
      pulls: { 767: pullRow(), 780: pullRow({ number: 780 }) },
      answers: [IAM, COSTS],
      required: ['gate'],
    });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => r.pr), [767, 780]);
    assert.deepEqual(h.requiredReads, ['main']);
  });

  test('one PR\'s fault does not stop the next', async () => {
    const h = harness({ open: [{ number: 4389, draft: false }, { number: 767, draft: false }], answers: [IAM] });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[4389, 'failed'], [767, 'commented']]);
    assert.equal(exitCodeFor(result as never), 1);
  });

  test('out of time, no further review starts: the rest get the out-of-time check', async () => {
    let t = NOW;
    const h = harness({
      open: [{ number: 767, draft: false }, { number: 780, draft: false }],
      pulls: { 767: pullRow(), 780: pullRow({ number: 780 }) },
      answers: [IAM],
      // Ninety seconds a read, counted on the turn's clock from its start: the first review starts six minutes in, the second finds too little left.
      now: () => { t += 90 * 1000; return t; },
    });
    const result = await review({ kind: 'review' }, h);
    assert.equal(h.judged.length, 1);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'commented'], [780, 'out-of-time']]);
  });

  // A PR the window kept the turn from reaching would otherwise wait, with
  // no check, on a ruleset that requires `governor`: it fails loudly
  // instead, through the review's usual skips.
  describe('fitness: a PR the review turn ran out of time for fails the `governor` check (pr-review.md)', () => {
    const OTHER_HEAD = 'cccccccccccccccccccccccccccccccccccccccc';
    const PENDING_HEAD = 'dddddddddddddddddddddddddddddddddddddddd';
    const late = (over: Parameters<typeof harness>[0] = {}) => {
      let t = NOW;
      const h = harness({
        open: [767, 780, 781, 782, 783, 784, 785, 786].map((number) => ({ number, draft: false })),
        pulls: {
          767: pullRow(),
          780: pullRow({ number: 780, headSha: OTHER_HEAD }),
          781: pullRow({ number: 781 }),
          782: pullRow({ number: 782, headSha: OTHER_HEAD, draft: true }),
          783: pullRow({ number: 783, headSha: OTHER_HEAD, base: 'trunk' }),
          784: pullRow({ number: 784, headSha: PENDING_HEAD }),
          785: pullRow({ number: 785, headSha: OTHER_HEAD, association: 'NONE' }),
          786: pullRow({ number: 786, headSha: OTHER_HEAD, state: 'closed' }),
        },
        // #781 was reviewed at its head with its body, and passed.
        threads: { 781: [{ id: 9, body: asked(textOf(PASS)), created_at: 't', ours: true }] },
        verdicts: { 781: itemAt(HEAD, { readSha: READ, pass: { reason: PASS.reason, at: HEAD } }) },
        required: ['gate'],
        checksAt: (sha) => [{ name: 'gate', state: sha === PENDING_HEAD ? 'pending' : 'green' }],
        // The CI run at each head has finished green: only #784's required check waits.
        ciRuns: [HEAD, OTHER_HEAD, PENDING_HEAD].map((sha) => ciRun({ head_sha: sha })),
        // The one review the clock let start runs past the last start of another.
        answers: () => { t += latestStart(LAUNCH_TIMEOUT_MS + REVIEW_CHECK_MS) + 1; return cliOutput(IAM); },
        now: () => t,
        ...over,
      });
      return { h, at: (ms: number) => { t = ms; }, now: () => t };
    };

    test('out of time, each PR the turn did not reach fails the governor check, through the review\'s usual skips', async () => {
      const { h } = late();
      const result = await review({ kind: 'review' }, h);
      assert.equal(h.judged.length, 1, 'no review starts once the clock has no time for one');
      assert.deepEqual(h.checkRuns.map((c) => [c.sha, c.state]), [
        [HEAD, 'neutral'],
        [OTHER_HEAD, 'failure'],
        [PENDING_HEAD, 'in_progress'],
        [OTHER_HEAD, 'neutral'],
      ]);
      const failed = h.checkRuns[1]!;
      assert.equal(failed.title, 'The PR review did not run.');
      assert.match(failed.summary, /ran out of time before it reached this pull request/);
      assert.match(failed.summary, /A push or an edit to the description runs it again\./);
      assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [
        [767, 'commented'], [780, 'out-of-time'], [781, 'skipped'], [782, 'skipped'], [783, 'skipped'], [784, 'skipped'], [785, 'skipped'], [786, 'skipped'],
      ]);
      assert.deepEqual(h.comments.map((c) => c.issue), [767], 'a PR not reached gets the check, no comment');
      assert.deepEqual(h.merges, []);
      assert.equal(exitCodeFor(result as never), 0);
    });

    test('a 403 on the out-of-time check is logged and passed over, and the turn\'s outcome is as it was', async () => {
      const { h } = late({
        checkRun: async (run) => {
          if (run.state === 'failure') throw Object.assign(new Error('POST /check-runs failed: 403 Resource not accessible by integration'), { status: 403 });
        },
      });
      const result = await review({ kind: 'review' }, h);
      const refused = result.reviews.find((r) => r.pr === 780) as Review & { check?: string };
      assert.equal(refused.outcome, 'out-of-time');
      assert.match(String(refused.check), /^refused: .*403/);
      assert.equal(exitCodeFor(result as never), 0);
    });

    test('with no time left for a check, nothing more is written, and the rest are logged', async () => {
      const holder: { at?: (ms: number) => void } = {};
      const { h, at } = late({
        // The first out-of-time check lands past the last start of another.
        checkRun: async (run) => { if (run.state === 'failure') holder.at!(NOW + latestStart(REVIEW_CHECK_MS) + 1); },
      });
      holder.at = at;
      const result = await review({ kind: 'review' }, h);
      assert.deepEqual(h.checkRuns.map((c) => c.state), ['neutral', 'failure']);
      assert.deepEqual(result.reviews.map((r) => r.pr), [767, 780]);
      const line = h.logged.find((l) => l.event === 'dispatch-review' && Array.isArray(l.unreviewed));
      assert.deepEqual(line?.unreviewed, [781, 782, 783, 784, 785, 786]);
      assert.match(String(line?.reason), /out of time/);
    });

    test('a review turn has time for one review at its full budget, and a check started late still leaves the store-back its reserve', () => {
      assert.ok(latestStart(LAUNCH_TIMEOUT_MS + REVIEW_CHECK_MS) >= 5 * 60_000, 'reviews start for the first five minutes, as the reads before them take');
      assert.ok(latestStart(REVIEW_CHECK_MS) + REVIEW_CHECK_MS + RESERVE_MS <= DEADLINE_MS);
      assert.ok(REVIEW_CHECK_MS >= 3 * 60_000, 'a check\'s unbudgeted reads and write have minutes, not seconds');
    });

    test('a held pass with no item the turn ran out of time for gets the out-of-time check: it carries no check of its own', async () => {
      const { h } = late({ threads: { 781: [{ id: 9, body: marked(HELD), created_at: 't', ours: true }] }, verdicts: { 781: null } });
      const result = await review({ kind: 'review' }, h);
      assert.deepEqual(result.reviews.find((r) => r.pr === 781)?.outcome, 'out-of-time');
      assert.deepEqual(h.checkRuns.filter((c) => c.sha === HEAD).map((c) => c.state), ['neutral', 'failure']);
      assert.deepEqual(h.merges, []);
    });
  });

  // The account's session limit resets by itself, and a limited PR is
  // reviewed on its next push or edit: no
  // operator acts, so the turn does not fail (it paged the errors alarm
  // twice on 2026-09-30 before this).
  const refusal = (text: string) => JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: text, session_id: 's' });
  const SESSION = refusal('You\'ve hit your session limit · resets 12:40am (UTC)');
  const WEEKLY = refusal('You\'ve hit your weekly limit · resets Oct 6, 12am (UTC)');
  const three = () => ({
    open: [{ number: 767, draft: false }, { number: 773, draft: false }, { number: 780, draft: false }],
    // #773 closes a closed ticket: decided in code, no run.
    pulls: { 767: pullRow(), 773: pullRow({ number: 773, body: BODY.replace('#748', '#754') }), 780: pullRow({ number: 780 }) },
    tickets: { 754: { state: 'closed' } },
  });

  test('the account\'s session limit is no fault, starts no further run, and still settles PRs decided in code', async () => {
    const h = harness({ ...three(), answers: () => SESSION });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'limited'], [773, 'commented'], [780, 'limited']]);
    assert.match(String(result.reviews[2]!.error), /session limit/);
    // #780's own run never started: its error says so, not that a run of it failed.
    assert.match(String(result.reviews[2]!.error), /no run started for #780/);
    assert.match(String(result.reviews[2]!.error), /#767/);
    assert.equal(h.judged.length, 1);
    assert.deepEqual(h.comments.map((c) => c.issue), [773]);
    assert.deepEqual(h.merges, []);
    assert.equal(exitCodeFor(result as never), 0);
  });

  test('each review\'s log line carries its run\'s tokens and cost, a limited run\'s too, and leaves out what the result line lacks', async () => {
    const usage = { input_tokens: 9, output_tokens: 210, cache_read_input_tokens: 4100, cache_creation_input_tokens: 650 };
    const spent = { inputTokens: 9, outputTokens: 210, cacheReadTokens: 4100, cacheCreationTokens: 650, costUsd: 0.031 };
    const answered = (prompt: string) => prompt.includes('#767')
      ? JSON.stringify({ ...JSON.parse(cliOutput(PASS)), usage, total_cost_usd: 0.031 })
      : cliOutput(PASS);
    const open = [{ number: 767, draft: false }, { number: 780, draft: false }];
    const h = harness({ open, pulls: { 767: pullRow(), 780: pullRow({ number: 780 }) }, answers: answered });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'merged'], [780, 'merged']]);
    const line = (pr: number) => h.logged.find((l) => l.event === 'dispatch-review' && l.pr === pr)!;
    assert.deepEqual(line(767).usage, spent);
    assert.ok(!('usage' in line(780)), JSON.stringify(line(780)));

    const limited = harness({ ...three(), answers: () => JSON.stringify({ ...JSON.parse(SESSION), usage, total_cost_usd: 0.031 }) });
    await review({ kind: 'review' }, limited);
    const logged = (pr: number) => limited.logged.find((l) => l.event === 'dispatch-review' && l.pr === pr)!;
    assert.equal(logged(767).outcome, 'limited');
    assert.deepEqual(logged(767).usage, spent);
    // #773 was decided in code and #780's run never started: neither spent anything.
    assert.ok(!('usage' in logged(773)) && !('usage' in logged(780)), JSON.stringify(limited.logged));
  });

  test('a weekly limit is still a fault, and starts no further run either', async () => {
    const h = harness({ ...three(), answers: () => WEEKLY });
    const result = await review({ kind: 'review' }, h);
    assert.deepEqual(result.reviews.map((r) => [r.pr, r.outcome]), [[767, 'failed'], [773, 'commented'], [780, 'failed']]);
    assert.equal(h.judged.length, 1);
    assert.equal(exitCodeFor(result as never), 1);
  });

  test('only the CLI\'s own refusal is a limit: an answer quoting one is a fault', async () => {
    const quoted = JSON.stringify({ type: 'result', is_error: false, session_id: 's', result: JSON.stringify({ conclusion: 'maybe', reason: 'You\'ve hit your session limit' }) });
    const h = harness({ answers: () => quoted });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['failed']);
  });

  test('the refusal is read whatever its apostrophe or case', () => {
    for (const text of ['You’ve hit your session limit · resets 1am', 'Session limit reached']) {
      assert.throws(() => parseReview(refusal(text)), (error: { limit?: string }) => error.limit === 'session', text);
    }
    assert.throws(() => parseReview(WEEKLY), (error: { limit?: string }) => error.limit === 'weekly');
    assert.throws(() => parseReview(refusal('overloaded')), (error: { limit?: string }) => error.limit === undefined);
  });
});

/**
 * Any served repo's review, from its own `review` settings. A
 * t-d-d repo whose owner merges turns the review on with `merge: false`.
 */
const TAGALONG = 't-d-d/tagalong';
const TAGALONG_CHECKLIST = '# Tagalong review\n\nPass a PR that says what it changes.';
const tagalongFile = (review: Record<string, unknown> = {}, features: Record<string, boolean | undefined> = { prReview: true, prMessages: true }) => JSON.stringify(switched({
  runsOn: { environment: 'env_01TAG' },
  pickup: { enabled: false, ready: ['ready'], claim: 'claimed' },
  prReview: { prompt: TAGALONG_CHECKLIST, merge: false, ...review },
}, features));
const tagalong = (over: Parameters<typeof harness>[0] = {}, review: Record<string, unknown> = {}, features?: Record<string, boolean | undefined>) => {
  const h = harness({ config: tagalongFile(review, features), tickets: { 748: { labels: ['claimed'] } }, ...over });
  h.deps.github.owners = ['acme', 't-d-d'];
  return h;
};
const reviewTagalong = (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767, repo: TAGALONG }, h);

describe('fitness: a pass merges only where merge is on, and approves nothing (pr-review.md)', () => {
  test('a pass in a repo whose file sets merge false is the comment and the check, with no merge call and no approval', async () => {
    const h = tagalong();
    const turn = await reviewTagalong(h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['passed']);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.writes, ['check success', 'comment']);
    assert.match(h.comments[0]!.body, /^Passes the PR review: .* The repo's owner merges it\.\n\n<!-- governor:pr-review /, 'the comment keeps the marker, so the same head and body are not read twice');
    assert.doesNotMatch(h.comments[0]!.body, /Approved/);
  });

  test('the repo\'s own checklist is the model\'s prompt, not the factory\'s', async () => {
    const h = tagalong();
    await reviewTagalong(h);
    assert.ok(h.judged[0]!.system.startsWith(`${PR_FRAME}\n\n${TAGALONG_CHECKLIST}`), h.judged[0]!.system);
    assert.ok(!h.judged[0]!.system.includes(SKILL));
  });

  test('a pass where merge is on, set or left out, completes its check as success before the merge call', async () => {
    for (const merge of [true, undefined]) {
      const h = tagalong({}, { merge });
      await reviewTagalong(h);
      assert.deepEqual(h.merges, [{ pr: 767, sha: HEAD }], String(merge));
      assert.deepEqual(h.writes, ['check success', 'merge', 'comment'], String(merge));
    }
    const factory = harness();
    await review({ kind: 'review', pr: 767 }, factory);
    assert.deepEqual(factory.writes, ['check success', 'merge', 'comment']);
  });

  test('a fail or a conflict where merge is off is the comment and the check, and nothing else: no dismissal to make', async () => {
    const failed = tagalong({ answers: [COSTS] });
    const conflicted = tagalong({ pulls: { 767: pullRow({ mergeable: false }) } });
    assert.deepEqual((await reviewTagalong(failed)).reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual((await reviewTagalong(conflicted)).reviews.map((r) => r.outcome), ['conflict']);
    for (const h of [failed, conflicted]) {
      assert.deepEqual(h.merges, []);
      assert.deepEqual(h.writes, ['check failure', 'comment']);
    }
  });
});

describe('run: a neutral naming a doubt and no failed test', () => {
  test('it posts a neutral check and a comment naming the doubt and no test, merges nothing where merge is on, and asks the author session for nothing', async () => {
    const h = harness({ answers: [DOUBT] });
    const turn = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['commented']);
    assert.deepEqual(h.merges, []);
    assert.deepEqual(h.writes, ['check neutral', 'comment']);
    const said = h.comments[0]!.body.replace(/\n\n<!-- governor:pr-review [^>]* -->$/, '');
    assert.equal(said, `Waits for a person: ${DOUBT.reason}. A person merges it.`);
    assert.doesNotMatch(said, /test \d/);
    assert.deepEqual(ownerFires(h).map((f) => [f.kind, f.fallback]), [['message', undefined]], 'a live owner hears it, and no fallback takes the PR over');
  });

  test('a doubt reworded edits its comment in place, and a doubt after a test-numbered wait is a new comment', () => {
    assert.equal(commentKey(textOf(DOUBT)), 'a person');
    assert.equal(commentKey(textOf({ ...DOUBT, reason: 'it is neither a simplification nor a correction' })), 'a person');
    assert.notEqual(commentKey(textOf(DOUBT)), commentKey(textOf(IAM)));
    assert.equal(asksOwner(DOUBT as Parameters<typeof asksOwner>[0], { conflict: false }), false);
  });
});

/**
 * A served repo wrote its prompt for the old answer, pass or fail with an
 * editable flag. Governor's frame maps it onto the three conclusions, so
 * the repo gets the comment, check and merge it got before. The model is
 * faked at its boundary, answering as the frame tells it to.
 */
describe('fitness: a prompt in the old words gets the comment, check and merge it got before (pr-review.md)', () => {
  const OLD = 'Review the pull request from its description and the tickets it closes. Answer each test in order.\n\n1. Every ticket it closes is open and ready.\n2. It says what the change does.\n3. It says what the change costs, and the cost is nothing a person should decide.\n\nAnswer pass, or fail with the number of the first test that failed and one sentence saying what the PR would need to meet it, and whether any edit to the description can make the PR pass.';

  test('the frame ahead of the old prompt maps a pass to success, a fail an edit meets to failure, and one no edit meets to neutral', async () => {
    const h = tagalong({}, { prompt: OLD });
    await reviewTagalong(h);
    assert.ok(h.judged[0]!.system.startsWith(`${PR_FRAME}\n\n${OLD}`), h.judged[0]!.system);
    assert.match(PR_FRAME, /every test met is `success`, a first failed test an edit to the description can meet is `failure`, and one no edit can meet is `neutral`/);
  });

  test('each old answer, as the frame maps it, gets the same comment, check and merge as before', async () => {
    const cases: Array<[Answer, boolean, string, string[], RegExp]> = [
      [PASS, true, 'merged', ['check success', 'merge', 'comment'], new RegExp(`^Passes the PR review: ${PASS.reason}\\.\\n`)],
      [PASS, false, 'passed', ['check success', 'comment'], new RegExp(`^Passes the PR review: ${PASS.reason}\\. The repo's owner merges it\\.\\n`)],
      [COSTS, true, 'commented', ['check failure', 'comment'], /^Waits for a description edit: the description names no cost for the new module \(test 3\)\. An edit to the description meets it, and the review runs again on the edit\.\n/],
      [IAM, true, 'commented', ['check neutral', 'comment'], /^Waits for a person: the change adds an IAM grant \(test 3\)\. No edit to the description makes it pass\. A person merges it\.\n/],
    ];
    for (const [answer, merge, outcome, writes, comment] of cases) {
      const name = `${answer.conclusion}, merge ${merge}`;
      const h = tagalong({ answers: [answer] }, { prompt: OLD, merge });
      const turn = await reviewTagalong(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), [outcome], name);
      assert.deepEqual(h.writes, writes, name);
      assert.match(h.comments[0]!.body, comment, name);
    }
  });
});

/**
 * The `governor` check: the review's verdict where a ruleset can require
 * it. `neutral` passes a required check, so only a pull request handed to
 * a person gets it.
 */
describe('fitness: the review posts its verdict as the `governor` check (pr-review.md)', () => {
  const HOOK: FileRow = { filename: '.claude/skills/pii-tokenise/hooks/register.js', status: 'modified' };
  const PROSE = 'Closes #748\n\n## Left for later\n\n- Dismissed: `Closes #12 and #13` read as prose.\n\nhttps://claude.ai/code/session_01OWNER';

  test('each verdict posts one check at the head reviewed, its first sentence the title and the comment\'s words the summary; a fail the author session meets is never neutral', async () => {
    const cases: Array<[string, ReturnType<typeof harness>, string, () => Promise<unknown>]> = [];
    const add = (name: string, h: ReturnType<typeof harness>, state: string, repo = REPO) => {
      cases.push([name, h, state, () => (repo === TAGALONG ? reviewTagalong(h) : review({ kind: 'review', pr: 767 }, h))]);
    };
    add('a pass that merges', harness(), 'success');
    add('a pass the owner merges', tagalong(), 'success', TAGALONG);
    add('a pass that conflicts', harness({ pulls: { 767: pullRow({ mergeable: false }) } }), 'failure');
    add('an edit', harness({ answers: [COSTS] }), 'failure');
    add('a claim', tagalong({ tickets: { 748: { labels: ['ready'] } } }), 'failure', TAGALONG);
    add('a push', tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] }), 'failure', TAGALONG);
    add('an edit, then a person', harness({ pulls: { 767: pullRow({ body: PROSE }) }, files: [...FILES, HOOK] }), 'failure');
    add('a claim, then a person', harness({ tickets: { 748: { labels: ['mode: afk', 'type: nfr', 'workflow: ready for development'] } }, files: [HOOK] }), 'failure');
    add('a push, then a person', harness({ files: [HOOK], required: ['gate'], checks: [{ name: 'gate', state: 'red' }] }), 'failure');
    add('a person', harness({ answers: [IAM] }), 'neutral');
    add('a doubt, naming no test', harness({ answers: [DOUBT] }), 'neutral');
    for (const [name, h, state, go] of cases) {
      await go();
      const said = h.comments[0]!.body.replace(/\n\n<!-- governor:pr-review [^>]* -->$/, '');
      assert.deepEqual(h.checkRuns.map((c) => [c.name, c.sha, c.state]), [['governor', HEAD, state]], name);
      assert.equal(h.checkRuns[0]!.summary, said, name);
      // A first sentence past 200 characters is cut, and says so.
      const title = h.checkRuns[0]!.title;
      assert.ok(said.startsWith(title.replace(/…$/, '')), `${name}: ${title}`);
      assert.ok(title.length <= 200, `${name}: ${title.length}`);
      assert.match(title, /[.!?…]$/, name);
      if (ownerFires(h)[0]?.fallback !== undefined) assert.equal(state, 'failure', `${name}: neutral would pass a required check the session still owes`);
      assert.equal(ownerFires(h)[0]?.fallback !== undefined, state === 'failure', `${name}: the owner is asked for work exactly where the check fails`);
    }
    assert.equal(cases[3]![1].checkRuns[0]!.title, 'Waits for a description edit: the description names no cost for the new module (test 3).');
  });

  test('a required check not finished posts the check in progress, and nothing else', async () => {
    const h = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'pending' }] });
    const turn = await reviewTagalong(h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.checkRuns.map((c) => [c.name, c.sha, c.state]), [['governor', HEAD, 'in_progress']]);
    assert.match(h.checkRuns[0]!.summary, /`gate`/);
    assert.deepEqual(h.writes, ['check in_progress']);
  });

  test('a bump is read by the Dependabot list whatever trust.review says', async () => {
    const opened = JSON.parse(factoryFile(CONFIG_PATH));
    const config = JSON.stringify({ ...opened, trust: { ...opened.trust, task: ['OWNER'], review: ['OWNER'] } });
    const h = harness({ config, pulls: { 767: dependabotRow() }, files: [{ filename: 'normalize-lambda/requirements.txt', status: 'modified' }] });
    const result = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(result.reviews.map((r) => r.outcome), ['merged']);
    assert.deepEqual(h.merges, [{ pr: 767, sha: HEAD }]);
  });

  test('an author who may not summon governor gets a neutral check saying a person merges it', async () => {
    const h = harness({ pulls: { 767: pullRow({ association: 'CONTRIBUTOR' }) } });
    const turn = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(h.checkRuns.map((c) => [c.sha, c.state]), [[HEAD, 'neutral']]);
    assert.match(h.checkRuns[0]!.summary, /A person merges it\./);
    assert.deepEqual(h.writes, ['check neutral']);
  });

  test('a review that does not finish posts failure, saying it did not run or its merge failed, why, and that a push or an edit runs it again', async () => {
    const refusal = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'You\'ve hit your session limit · resets 12:40am (UTC)', session_id: 's' });
    const limited = harness({ answers: () => refusal });
    const refused = harness({ merge: async () => { throw Object.assign(new Error('PUT /repos/acme/factory/pulls/767/merge failed: 405 Method Not Allowed'), { status: 405 }); } });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, limited)).reviews.map((r) => r.outcome), ['limited']);
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, refused)).reviews.map((r) => r.outcome), ['failed']);
    for (const [h, why, title] of [[limited, /session limit/, /did not run/], [refused, /405/, /^The merge failed\.$/]] as const) {
      const last = h.checkRuns.at(-1)!;
      assert.deepEqual([last.name, last.sha, last.state], ['governor', HEAD, 'failure']);
      assert.match(last.title, title);
      assert.match(last.summary, why);
      assert.match(last.summary, /A push or an edit to the description runs it again\./);
      assert.deepEqual(h.comments, [], 'no marker, so the next fire reads it again');
    }
    assert.deepEqual(refused.writes, ['check success', 'merge', 'check failure'], 'the refused merge\'s success is overwritten');
  });

  test('a long error is quoted cut on a character: an emoji at the cut is dropped whole, not split', async () => {
    // 298 units then emoji puts the cut at 299 between the two halves of a pair.
    const message = `${'x'.repeat(298)}${'😀'.repeat(20)}`;
    const h = harness({ merge: async () => { throw Object.assign(new Error(message), { status: 405 }); } });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, h)).reviews.map((r) => r.outcome), ['failed']);
    const last = h.checkRuns.at(-1)!;
    assert.equal(last.state, 'failure');
    assert.match(last.summary, /x…/);
    assert.doesNotMatch(last.summary, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, 'no lone surrogate');
  });

  test('every other skip posts nothing: a closed PR, a draft, another base, a head and body reviewed already, a moved head, a Dependabot conflict', async () => {
    const reviewed = [{ id: 5, body: marked('Waits for a person: x (test 3).'), created_at: 't', ours: true }];
    for (const [name, h, fire] of [
      ['closed', harness({ pulls: { 767: pullRow({ state: 'closed' }) } }), { pr: 767 }],
      ['draft', harness({ pulls: { 767: pullRow({ draft: true }) } }), { pr: 767 }],
      ['base', harness({ pulls: { 767: pullRow({ base: 'claude/below' }) } }), { pr: 767 }],
      ['reviewed', harness({ thread: reviewed, verdicts: { 767: itemAt() } }), { pr: 767 }],
      ['moved', harness({ pulls: { 767: pullRow({ headSha: MOVED }) } }), { pr: 767, headSha: HEAD }],
      ['dependabot', tagalong({ pulls: { 767: dependabotRow({ mergeable: false }) }, files: [{ filename: 'package-lock.json', status: 'modified' }] }, { dependabot: ['/package-lock.json'] }), { pr: 767, repo: TAGALONG }],
    ] as const) {
      const turn = await review({ kind: 'review', ...fire }, h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], name);
      assert.deepEqual(h.checkRuns, [], name);
    }
  });

  test('a required `governor` in progress or red does not stop the review: test 8 leaves out the review\'s own check', async () => {
    for (const state of ['pending', 'red'] as const) {
      const h = tagalong({ required: ['governor', 'gate'], checks: [{ name: 'governor', state }, { name: 'gate', state: 'green' }] });
      const turn = await reviewTagalong(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['passed'], state);
      assert.equal(h.judged.length, 1, state);
    }
    const bodyEdited = tagalong({ required: ['governor'], checks: [{ name: 'governor', state: 'red' }], thread: [{ id: 7, body: marked(textOf(COSTS), HEAD, 'an older body'), created_at: 'a', ours: true }], verdicts: { 767: itemAt(HEAD, { bodySha: sha256('an older body') }) } });
    assert.deepEqual((await reviewTagalong(bodyEdited)).reviews.map((r) => r.outcome), ['passed'], 'its own earlier failure is no red required check');
  });

  test('a 403 on the check write leaves the review\'s outcome as it was, and the review says it was refused', async () => {
    const forbidden = async () => { throw Object.assign(new Error('POST /repos/acme/factory/check-runs failed: 403 Forbidden: Resource not accessible by integration'), { status: 403 }); };
    for (const [h, go, outcome] of [
      [harness({ checkRun: forbidden }), (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767 }, h), 'merged'],
      [tagalong({ checkRun: forbidden }), reviewTagalong, 'passed'],
      [harness({ checkRun: forbidden, answers: [COSTS] }), (h: ReturnType<typeof harness>) => review({ kind: 'review', pr: 767 }, h), 'commented'],
      [tagalong({ checkRun: forbidden, required: ['gate'], checks: [{ name: 'gate', state: 'pending' }] }), reviewTagalong, 'skipped'],
    ] as const) {
      const turn = await go(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), [outcome]);
      assert.match(String((turn.reviews[0] as { check?: unknown }).check), /403/, outcome);
      assert.equal(exitCodeFor(turn as never), 0, outcome);
      assert.ok(h.logged.some((l) => l.event === 'dispatch-review' && /403/.test(String(l.check))), outcome);
    }
  });

  test('a comment refused after the merge leaves the merged head\'s check as success: the review ran', async () => {
    const h = harness({ comment: async () => { throw Object.assign(new Error('POST /repos/acme/factory/issues/767/comments failed: 502 Bad Gateway'), { status: 502 }); } });
    const turn = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['failed']);
    assert.deepEqual(h.writes, ['check success', 'merge']);
  });

  test('any other refusal of the check write fails the review before its comment: no marker, so the next fire reads it again', async () => {
    const h = harness({ checkRun: async () => { throw Object.assign(new Error('POST /repos/acme/factory/check-runs failed: 502 Bad Gateway'), { status: 502 }); } });
    const turn = await review({ kind: 'review', pr: 767 }, h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['failed']);
    assert.match(String(turn.reviews[0]!.error), /502/);
    assert.deepEqual([h.merges, h.comments], [[], []]);
  });
});

describe('fitness: the settings checks decide before the model (pr-review.md)', () => {
  test('a ticket breaking the repo\'s ticket rules fails test 1 in code, the rule\'s own labels named', async () => {
    const forbidden = tagalong({ tickets: { 748: { labels: ['claimed', 'epic'] } } }, { tickets: { forbid: [{ labels: ['epic'] }] } });
    await reviewTagalong(forbidden);
    const required = tagalong({}, { tickets: { require: [{ labels: ['size: s', 'size: m'] }] } });
    await reviewTagalong(required);
    const waived = tagalong({ tickets: { 748: { labels: ['claimed', 'epic', 'split'] } } }, { tickets: { forbid: [{ labels: ['epic'], unless: ['split'] }] } });
    await reviewTagalong(waived);
    assert.deepEqual([forbidden.judged, required.judged].map((j) => j.length), [0, 0]);
    assert.match(forbidden.comments[0]!.body, /^Waits for a person: the ticket it closes, #748, is `epic` \(test 1\)/);
    assert.match(required.comments[0]!.body, /#748, carries none of `size: s`, `size: m` \(test 1\)/);
    assert.equal(waived.judged.length, 1, 'a waiving label lets the ticket through');
  });

  test('the ticket rules match `labels` and `unless` in any case, as GitHub matches labels', async () => {
    const forbidden = tagalong({ tickets: { 748: { labels: ['claimed', 'Type: ADR'] } } }, { tickets: { forbid: [{ labels: ['type: adr'] }] } });
    await reviewTagalong(forbidden);
    const required = tagalong({ tickets: { 748: { labels: ['claimed', 'SIZE: S'] } } }, { tickets: { require: [{ labels: ['size: s', 'size: m'] }] } });
    await reviewTagalong(required);
    const waived = tagalong({ tickets: { 748: { labels: ['claimed', 'epic', 'Split'] } } }, { tickets: { forbid: [{ labels: ['EPIC'], unless: ['split'] }] } });
    await reviewTagalong(waived);
    const waivedRequire = tagalong({ tickets: { 748: { labels: ['claimed', 'Chore'] } } }, { tickets: { require: [{ labels: ['size: s'], unless: ['chore'] }] } });
    await reviewTagalong(waivedRequire);
    assert.equal(forbidden.judged.length, 0, 'a forbidden label in another case still fails');
    assert.match(forbidden.comments[0]!.body, /^Waits for a person: the ticket it closes, #748, is `Type: ADR` \(test 1\)/);
    assert.equal(required.judged.length, 1, 'a required label in another case meets the rule');
    assert.equal(waived.judged.length, 1, 'an `unless` label in another case waives a forbid');
    assert.equal(waivedRequire.judged.length, 1, 'an `unless` label in another case waives a require');
  });

  test('a ticket not carrying the repo\'s claim label is told to claim it where it still carries the ready labels, and waits for a person otherwise', async () => {
    const ready = tagalong({ tickets: { 748: { labels: ['ready'] } } });
    await reviewTagalong(ready);
    assert.match(ready.comments[0]!.body, /^Waits for its ticket to be claimed: the ticket it closes, #748, is not yet `claimed`/);
    const neither = tagalong({ tickets: { 748: { labels: [] } } });
    await reviewTagalong(neither);
    assert.match(neither.comments[0]!.body, /^Waits for a person: the ticket it closes, #748, is not `claimed`, nor ready to claim/);
    assert.deepEqual([ready.judged.length, neither.judged.length], [0, 0]);
  });

  test('a ticket carrying a label the claim takes off, in another case, is told to claim it, as pickup reads it ready', async () => {
    const config = JSON.stringify(switched({ runsOn: { environment: 'env_01TAG' }, pickup: { enabled: false, ready: ['ready'], claim: 'claimed', claimRemoves: ['ready'] }, prReview: { prompt: TAGALONG_CHECKLIST, merge: false } }, { prReview: true, prMessages: true }));
    const h = tagalong({ config, tickets: { 748: { labels: ['Ready'] } } });
    await reviewTagalong(h);
    assert.match(h.comments[0]!.body, /^Waits for its ticket to be claimed: the ticket it closes, #748, is not yet `claimed`/);
  });

  test('a change on the repo\'s human-only list fails test 7 in code; one an `unless` label waives does not', async () => {
    const listed = tagalong({ files: [{ filename: 'infra/stack.yml', status: 'modified' }] }, { humanOnly: [{ glob: 'infra/**', reason: 'the stacks' }] });
    await reviewTagalong(listed);
    assert.equal(listed.judged.length, 0);
    assert.match(listed.comments[0]!.body, /`infra\/stack\.yml` is on the human-only list \(`infra\/\*\*`: the stacks\) \(test 7\)/);
    const waived = tagalong({ files: [{ filename: 'infra/stack.yml', status: 'modified' }], tickets: { 748: { labels: ['claimed', 'paired'] } } }, { humanOnly: [{ glob: 'infra/**', reason: 'the stacks', unless: ['paired'] }] });
    await reviewTagalong(waived);
    assert.equal(waived.judged.length, 1);
  });

  test('a required check red on the head fails test 8 in code, for the author session\'s push; a red check not required, or a required one green, goes to the model', async () => {
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }, { name: 'lint', state: 'green' }] });
    await reviewTagalong(red);
    assert.equal(red.judged.length, 0);
    const text = red.comments[0]!.body;
    assert.match(text, /^Waits for a push: the required check `gate` is red on its head \(test 8\)\. A push that turns it green meets it, and the review runs again on the push\./);
    assert.ok(ownerFires(red)[0]?.fallback, 'the author session hears it: the push is its');
    for (const over of [{ required: ['gate'], checks: [{ name: 'gate', state: 'green' }, { name: 'lint', state: 'red' }] }, { required: [], checks: [{ name: 'gate', state: 'red' }] }] as const) {
      const h = tagalong({ required: [...over.required], checks: [...over.checks] });
      await reviewTagalong(h);
      assert.equal(h.judged.length, 1, JSON.stringify(over));
    }
  });

  test('a Dependabot bump on the repo\'s list still fails a red required check', async () => {
    const h = tagalong({ pulls: { 767: dependabotRow() }, files: [{ filename: 'package-lock.json', status: 'modified' }], required: ['gate'], checks: [{ name: 'gate', state: 'red' }] }, { dependabot: ['/package-lock.json'] });
    await reviewTagalong(h);
    assert.equal(h.judged.length, 0);
    assert.match(h.comments[0]!.body, /^Waits for a push: .* \(test 8\)/);
  });
});

describe('run — required checks still running, or run again', () => {
  test('a required check still running, or not yet started, skips the review with no comment: the run\'s end reviews it', async () => {
    for (const checks of [[{ name: 'gate', state: 'pending' as const }], []]) {
      const h = tagalong({ required: ['gate'], checks });
      const turn = await reviewTagalong(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], JSON.stringify(checks));
      assert.match(String(turn.reviews[0]!.reason), /`gate`.*not finished/);
      assert.deepEqual([h.judged.length, h.comments.length, h.merges.length], [0, 0, 0]);
      assert.deepEqual(h.checkRuns.map((c) => c.state), ['in_progress']);
    }
  });

  test('a required check with a skipped run and a run still going of its name skips the review: the green one does not finish it', async () => {
    // `checksAt` reads a skipped run as green: a pull_request run that skips `gate` beside the push run still going.
    for (const checks of [
      [{ name: 'gate', state: 'green' as const }, { name: 'gate', state: 'pending' as const }],
      [{ name: 'gate', state: 'pending' as const }, { name: 'gate', state: 'green' as const }],
    ]) {
      const h = tagalong({ required: ['gate'], checks });
      const turn = await reviewTagalong(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], JSON.stringify(checks));
      assert.match(String(turn.reviews[0]!.reason), /`gate`.*not finished/);
      assert.deepEqual([h.judged.length, h.comments.length, h.merges.length], [0, 0, 0]);
      assert.deepEqual(h.checkRuns.map((c) => c.state), ['in_progress']);
    }
  });

  test('a required check with any red run reads red, even beside a green and a pending run of its name; one whose only run was skipped reads green', async () => {
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }, { name: 'gate', state: 'pending' }, { name: 'gate', state: 'red' }] });
    await reviewTagalong(red);
    assert.equal(red.judged.length, 0);
    assert.match(red.comments[0]!.body, /^Waits for a push: the required check `gate` is red on its head \(test 8\)/);
    // `checksAt` reads a skipped run as green, so a lone green is a lone skipped run here.
    const skipped = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }] });
    assert.deepEqual((await reviewTagalong(skipped)).reviews.map((r) => r.outcome), ['passed']);
    assert.equal(skipped.judged.length, 1);
  });

  test('a test-8 fail at the same head and body is read again: a re-run that turns the check green is reviewed', async () => {
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await reviewTagalong(red);
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];
    const verdicts = { 767: writtenBy(red) };
    const green = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }], thread, verdicts });
    assert.deepEqual((await reviewTagalong(green)).reviews.map((r) => r.outcome), ['passed']);
    assert.equal(green.judged.length, 1);
    const still = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }], thread, verdicts });
    assert.deepEqual((await reviewTagalong(still)).reviews.map((r) => r.outcome), ['marker-moved'], 'still red: the comment stands, edited in place');
  });

  test('a test-8 fail beside a path on the human-only list is read again too, and a check\'s end on the same red checks says nothing again', async () => {
    const hook: FileRow = { filename: '.claude/skills/pii-tokenise/hooks/register.js', status: 'modified' };
    const red = harness({ files: [hook], required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await review({ kind: 'review', pr: 767 }, red);
    assert.match(red.comments[0]!.body, /^Waits for a push, then a person: /);
    assert.equal(writtenBy(red).again, true, 'a re-run can turn the check green at the same head');
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];
    const verdicts = { 767: writtenBy(red) };

    const green = harness({ files: [hook], required: ['gate'], checks: [{ name: 'gate', state: 'green' }], thread, verdicts });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, green)).reviews.map((r) => r.outcome), ['commented']);
    assert.match(green.comments[0]!.body, /^Waits for a person: [\s\S]* \(test 7\)\./);
    assert.deepEqual(green.checkRuns.map((c) => c.state), ['neutral']);

    const open = [{ number: 767, headSha: HEAD, draft: false, body: '' }];
    const own = { state: 'red' as const, title: red.checkRuns.at(-1)!.title };
    const same = harness({ open, files: [hook], required: ['gate'], checks: [{ name: 'gate', state: 'red' }], thread, verdicts, own });
    const turn = await review({ kind: 'review', headSha: HEAD }, same);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped']);
    assert.match(String(turn.reviews[0]!.reason), /same red checks/);
    assert.deepEqual([same.comments.length, same.commentEdits.length, same.checkRuns.length], [0, 0, 0]);
  });

  test('a check\'s end at a head whose last review failed test 8 on the same red checks posts no comment and no check: another App\'s answer to the `governor` check cannot loop', async () => {
    const byCommit = (h: ReturnType<typeof harness>) => review({ kind: 'review', headSha: HEAD, repo: TAGALONG }, h);
    const open = [{ number: 767, headSha: HEAD, draft: false, body: '' }];
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await reviewTagalong(red);
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];
    const verdicts = { 767: writtenBy(red) };

    const own = { state: 'red' as const, title: red.checkRuns.at(-1)!.title };
    const same = tagalong({ open, required: ['gate'], checks: [{ name: 'gate', state: 'red' }, { name: 'aggregate', state: 'green' }], thread, verdicts, own });
    const turn = await byCommit(same);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped']);
    assert.match(String(turn.reviews[0]!.reason), /same red checks/);
    assert.deepEqual([same.comments.length, same.commentEdits.length, same.checkRuns.length, same.judged.length], [0, 0, 0, 0]);

    // The red checks changed: another one turned red, so the fail is said again.
    const more = tagalong({ open, required: ['gate', 'lint'], checks: [{ name: 'gate', state: 'red' }, { name: 'lint', state: 'red' }], thread, verdicts, own });
    assert.deepEqual((await byCommit(more)).reviews.map((r) => r.outcome), ['marker-moved']);
    assert.match(more.commentEdits[0]!.body, /`gate`, `lint` are red/);
    assert.deepEqual(more.checkRuns.map((c) => c.state), ['failure']);

    // A re-run that turned it green is read again.
    const green = tagalong({ open, required: ['gate'], checks: [{ name: 'gate', state: 'green' }], thread, verdicts, own });
    assert.deepEqual((await byCommit(green)).reviews.map((r) => r.outcome), ['passed']);
    assert.equal(green.judged.length, 1);
  });

  test('a check\'s end on the same red checks still answers where the state table holds no test-8 fail at the head: the comment alone silences nothing', async () => {
    const byCommit = (h: ReturnType<typeof harness>) => review({ kind: 'review', headSha: HEAD, repo: TAGALONG }, h);
    const open = [{ number: 767, headSha: HEAD, draft: false, body: '' }];
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await reviewTagalong(red);
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];

    const own = { state: 'red' as const, title: red.checkRuns.at(-1)!.title };
    const unrecorded = tagalong({ open, required: ['gate'], checks: [{ name: 'gate', state: 'red' }], thread, verdicts: { 767: null }, own });
    assert.deepEqual((await byCommit(unrecorded)).reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(unrecorded.checkRuns.map((c) => c.state), ['failure']);
  });

  test('a check\'s end on the same red checks still answers where governor\'s own check at the head is in progress: a re-run that waited does not leave it waiting', async () => {
    const byCommit = (h: ReturnType<typeof harness>) => review({ kind: 'review', headSha: HEAD, repo: TAGALONG }, h);
    const open = [{ number: 767, headSha: HEAD, draft: false, body: '' }];
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await reviewTagalong(red);
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];
    const verdicts = { 767: writtenBy(red) };

    // `gate` was re-run, a review in between posted the check in progress, and the re-run ended red again.
    const own = { state: 'pending' as const, title: 'Waits for its required checks to finish.' };
    const waited = tagalong({ open, required: ['gate'], checks: [{ name: 'gate', state: 'red' }, { name: 'governor', state: 'pending' }], thread, verdicts, own });
    assert.deepEqual((await byCommit(waited)).reviews.map((r) => r.outcome), ['marker-moved']);
    assert.deepEqual(waited.checkRuns.map((c) => c.state), ['failure']);
  });

  test('a check\'s end on the same red checks reviews again where governor\'s latest run at the head says the review did not run: a review that threw or ran out of time is not left promising to run again', async () => {
    const byCommit = (h: ReturnType<typeof harness>) => review({ kind: 'review', headSha: HEAD, repo: TAGALONG }, h);
    const open = [{ number: 767, headSha: HEAD, draft: false, body: '' }];
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] });
    await reviewTagalong(red);
    const verdict = red.checkRuns.at(-1)!;
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];
    const verdicts = { 767: writtenBy(red) };

    // A later review at the head threw, or ran out of time, after the test-8 fail.
    for (const own of [{ state: 'red' as const, title: 'The PR review did not run.' }, null]) {
      const errored = tagalong({ open, required: ['gate'], checks: [{ name: 'gate', state: 'red' }, { name: 'governor', state: 'red' }], thread, verdicts, own });
      assert.deepEqual((await byCommit(errored)).reviews.map((r) => r.outcome), ['marker-moved'], JSON.stringify(own));
      assert.deepEqual(errored.checkRuns.map((c) => [c.state, c.title]), [['failure', verdict.title]], 'the test-8 verdict is posted again');
      assert.equal(errored.judged.length, 0);
    }
  });
});

describe('run — the CI workflow\'s run at the head (test 8)', () => {
  test('a red CI run at the head fails test 8 for the author session\'s push, naming the workflow file, and the model is not asked', async () => {
    for (const conclusion of ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']) {
      const h = harness({ ciRuns: [ciRun({ conclusion })] });
      const turn = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['commented'], conclusion);
      assert.equal(h.judged.length, 0, conclusion);
      assert.deepEqual(h.merges, [], conclusion);
      const text = h.comments[0]!.body;
      assert.match(text, /^Waits for a push: the CI workflow `\.github\/workflows\/ci\.yml` is red on its head \(test 8\)\. A push that turns it green meets it, and the review runs again on the push\./, conclusion);
      assert.ok(ownerFires(h)[0]?.fallback, 'the author session hears it: the push is its');
      assert.deepEqual(h.checkRuns.map((c) => c.state), ['failure'], conclusion);
    }
  });

  test('a CI run not finished, or none at the head, skips the review and posts `governor` in progress', async () => {
    for (const runs of [[ciRun({ status: 'in_progress', conclusion: null })], [ciRun({ status: 'queued', conclusion: null })], []]) {
      const h = harness({ ciRuns: runs });
      const turn = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], JSON.stringify(runs));
      assert.match(String(turn.reviews[0]!.reason), /CI workflow `\.github\/workflows\/ci\.yml`.*not finished/);
      assert.deepEqual([h.judged.length, h.comments.length, h.merges.length], [0, 0, 0]);
      assert.deepEqual(h.checkRuns.map((c) => [c.sha, c.state]), [[HEAD, 'in_progress']]);
      assert.match(h.checkRuns[0]!.summary, /`\.github\/workflows\/ci\.yml`/);
    }
  });

  test('a green or skipped CI run lets the review reach the model', async () => {
    for (const conclusion of ['success', 'skipped', 'neutral']) {
      const h = harness({ ciRuns: [ciRun({ conclusion })] });
      const turn = await review({ kind: 'review', pr: 767 }, h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['merged'], conclusion);
      assert.equal(h.judged.length, 1, conclusion);
    }
  });

  test('the latest CI run at the head decides: a re-run that ended green passes, one still going waits', async () => {
    const green = harness({ ciRuns: [ciRun({ id: 902, created_at: '2026-09-26T11:30:00Z' }), ciRun({ conclusion: 'failure' })] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, green)).reviews.map((r) => r.outcome), ['merged']);
    const going = harness({ ciRuns: [ciRun({ conclusion: 'failure' }), ciRun({ id: 902, status: 'in_progress', conclusion: null, created_at: '2026-09-26T11:30:00Z' })] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, going)).reviews.map((r) => r.outcome), ['skipped']);
  });

  test('another workflow\'s run, or a CI run at another commit, does not count', async () => {
    const other = harness({ ciRuns: [ciRun({ path: '.github/workflows/e2e.yml', conclusion: 'failure' }), ciRun()] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, other)).reviews.map((r) => r.outcome), ['merged']);
    const elsewhere = harness({ ciRuns: [ciRun({ head_sha: MOVED, conclusion: 'failure', created_at: '2026-09-26T11:30:00Z' }), ciRun()] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, elsewhere)).reviews.map((r) => r.outcome), ['merged']);
    for (const runs of [[ciRun({ path: '.github/workflows/e2e.yml' })], [ciRun({ head_sha: MOVED })]]) {
      const h = harness({ ciRuns: runs });
      assert.deepEqual((await review({ kind: 'review', pr: 767 }, h)).reviews.map((r) => r.outcome), ['skipped'], 'no CI run at the head: it waits');
      assert.equal(h.judged.length, 0);
    }
  });

  test('a test-8 fail from the CI run is read again at the same head and body', async () => {
    const red = harness({ ciRuns: [ciRun({ conclusion: 'failure' })] });
    await review({ kind: 'review', pr: 767 }, red);
    const thread = [{ id: 7, body: red.comments[0]!.body, created_at: 'a', ours: true }];
    const verdicts = { 767: writtenBy(red) };
    const green = harness({ thread, verdicts });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, green)).reviews.map((r) => r.outcome), ['merged']);
    assert.equal(green.judged.length, 1);
    const still = harness({ ciRuns: [ciRun({ conclusion: 'failure' })], thread, verdicts });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, still)).reviews.map((r) => r.outcome), ['marker-moved'], 'still red: the comment stands, edited in place');
  });

  test('a repo whose CI is also a required check reads both, to the same result', async () => {
    const red = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }], ciRuns: [ciRun({ conclusion: 'failure' })] });
    await review({ kind: 'review', pr: 767 }, red);
    assert.equal(red.judged.length, 0);
    assert.match(red.comments[0]!.body, /^Waits for a push: the required check `gate` and the CI workflow `\.github\/workflows\/ci\.yml` are red on its head \(test 8\)/);
    const pending = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'pending' }], ciRuns: [ciRun({ status: 'in_progress', conclusion: null })] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, pending)).reviews.map((r) => r.outcome), ['skipped']);
    assert.deepEqual(pending.checkRuns.map((c) => c.state), ['in_progress']);
    const green = harness({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }] });
    assert.deepEqual((await review({ kind: 'review', pr: 767 }, green)).reviews.map((r) => r.outcome), ['merged']);
  });

  test('a Dependabot bump on the repo\'s list still fails a red CI run', async () => {
    const h = harness({ pulls: { 767: dependabotRow() }, files: [{ filename: 'package-lock.json', status: 'modified' }], ciRuns: [ciRun({ conclusion: 'failure' })] });
    await review({ kind: 'review', pr: 767 }, h);
    assert.equal(h.judged.length, 0);
    assert.match(h.comments[0]!.body, /^Waits for a push: the CI workflow .* \(test 8\)/);
  });
});

/**
 * The checks a repo's `review.requireChecks` lists: test 8 reads them as it
 * reads the checks GitHub requires. A private repo on a free plan can
 * require none, so its file names the checks the review waits for.
 */
describe('run, the checks the review section lists (test 8)', () => {
  test('a listed check red on the head fails test 8 for the author session\'s push, before the model', async () => {
    const h = tagalong({ checks: [{ name: 'codeql', state: 'red' }] }, { requireChecks: ['codeql'] });
    const turn = await reviewTagalong(h);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['commented']);
    assert.equal(h.judged.length, 0);
    const text = h.comments[0]!.body;
    assert.match(text, /^Waits for a push: the required check `codeql` is red on its head \(test 8\)\./);
    assert.ok(ownerFires(h)[0]?.fallback, 'the author session hears it: the push is its');
    assert.deepEqual(h.checkRuns.map((c) => c.state), ['failure']);
  });

  test('a listed check not finished, or not posted, skips the review with `governor` in progress', async () => {
    for (const checks of [[{ name: 'codeql', state: 'pending' as const }], [], [{ name: 'lint', state: 'green' as const }]]) {
      const h = tagalong({ checks }, { requireChecks: ['codeql'] });
      const turn = await reviewTagalong(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], JSON.stringify(checks));
      assert.match(String(turn.reviews[0]!.reason), /`codeql`.*not finished/);
      assert.deepEqual([h.judged.length, h.comments.length], [0, 0]);
      assert.deepEqual(h.checkRuns.map((c) => [c.sha, c.state]), [[HEAD, 'in_progress']]);
      assert.match(h.checkRuns[0]!.summary, /`codeql`/);
    }
  });

  test('a listed check green lets the review reach the model, beside GitHub\'s required ones', async () => {
    const h = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }, { name: 'codeql', state: 'green' }] }, { requireChecks: ['codeql'] });
    assert.deepEqual((await reviewTagalong(h)).reviews.map((r) => r.outcome), ['passed']);
    assert.equal(h.judged.length, 1);
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'green' }, { name: 'codeql', state: 'red' }] }, { requireChecks: ['codeql'] });
    await reviewTagalong(red);
    assert.equal(red.judged.length, 0, 'GitHub requiring other checks does not hide a listed one');
  });

  test('a name GitHub also requires counts once', async () => {
    const red = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'red' }] }, { requireChecks: ['gate', 'gate'] });
    await reviewTagalong(red);
    assert.match(red.comments[0]!.body, /^Waits for a push: the required check `gate` is red on its head \(test 8\)\./);
    const pending = tagalong({ required: ['gate'], checks: [{ name: 'gate', state: 'pending' }] }, { requireChecks: ['gate'] });
    await reviewTagalong(pending);
    assert.equal(pending.checkRuns[0]!.title, 'Waits for its required checks to finish.');
    assert.equal(pending.checkRuns[0]!.summary, `The PR review runs when the required check \`gate\` has finished on ${HEAD.slice(0, 12)}.`);
  });

  test('an entry naming its App is met only by that App\'s run of the name: another App\'s, or a status, holds the review', async () => {
    const scan = { name: 'codeql', app: 'github-code-scanning' };
    for (const checks of [
      [{ name: 'codeql', state: 'green' as const, app: 'github-actions' }],
      [{ name: 'codeql', state: 'green' as const }],
      [{ name: 'codeql', state: 'red' as const, app: 'github-actions' }],
    ]) {
      const h = tagalong({ checks }, { requireChecks: [scan] });
      const turn = await reviewTagalong(h);
      assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], JSON.stringify(checks));
      assert.match(String(turn.reviews[0]!.reason), /`codeql` from `github-code-scanning`.*not finished/);
      assert.deepEqual([h.judged.length, h.comments.length], [0, 0]);
      assert.deepEqual(h.checkRuns.map((c) => c.state), ['in_progress']);
    }
  });

  test('an entry naming its App reads that App\'s run: green passes beside another App\'s red, and red fails', async () => {
    const scan = { name: 'codeql', app: 'github-code-scanning' };
    const green = tagalong({ checks: [{ name: 'codeql', state: 'green', app: 'github-code-scanning' }, { name: 'codeql', state: 'red', app: 'github-actions' }] }, { requireChecks: [scan] });
    assert.deepEqual((await reviewTagalong(green)).reviews.map((r) => r.outcome), ['passed']);
    const red = tagalong({ checks: [{ name: 'codeql', state: 'red', app: 'github-code-scanning' }, { name: 'codeql', state: 'green', app: 'github-actions' }] }, { requireChecks: [scan] });
    await reviewTagalong(red);
    assert.equal(red.judged.length, 0);
    assert.match(red.comments[0]!.body, /^Waits for a push: the required check `codeql` from `github-code-scanning` is red on its head \(test 8\)\./);
  });

  test('a name GitHub requires is still read from any App beside an entry naming one', async () => {
    const h = tagalong({ required: ['codeql'], checks: [{ name: 'codeql', state: 'green', app: 'github-code-scanning' }, { name: 'codeql', state: 'red', app: 'github-actions' }] }, { requireChecks: [{ name: 'codeql', app: 'github-code-scanning' }] });
    await reviewTagalong(h);
    assert.equal(h.judged.length, 0);
    assert.match(h.comments[0]!.body, /^Waits for a push: the required check `codeql` is red on its head \(test 8\)\./);
  });

  test('the factory\'s own file lists both forms, and the review reads each', async () => {
    const { requireChecks } = JSON.parse(factoryFile(CONFIG_PATH)).prReview;
    assert.ok(requireChecks.some((entry: unknown) => typeof entry === 'string'), 'a bare name');
    assert.ok(requireChecks.some((entry: unknown) => typeof entry === 'object' && entry !== null && 'app' in entry), 'a name with its App');
    const bare = harness({ checks: [{ name: 'lint', state: 'red' }] });
    await review({ kind: 'review', pr: 767 }, bare);
    assert.equal(bare.judged.length, 0);
    assert.match(bare.comments[0]!.body, /^Waits for a push: the required check `lint` is red on its head \(test 8\)\./);
    const scan = harness({ checks: [{ name: 'CodeQL', state: 'red', app: 'github-code-scanning' }] });
    await review({ kind: 'review', pr: 767 }, scan);
    assert.equal(scan.judged.length, 0);
    assert.match(scan.comments[0]!.body, /^Waits for a push: the required check `CodeQL` from `github-code-scanning` is red on its head \(test 8\)\./);
    const stand = harness({ checks: [{ name: 'CodeQL', state: 'green', app: 'github-actions' }] });
    const turn = await review({ kind: 'review', pr: 767 }, stand);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped'], 'another App\'s run of the name does not meet the entry');
    assert.match(String(turn.reviews[0]!.reason), /`CodeQL` from `github-code-scanning`.*not finished/);
  });

  test('a listed `governor` is left out, as a required one is', async () => {
    const h = tagalong({ checks: [{ name: 'governor', state: 'red' }] }, { requireChecks: ['governor'] });
    assert.deepEqual((await reviewTagalong(h)).reviews.map((r) => r.outcome), ['passed']);
  });
});

describe('run — any served repo\'s review', () => {
  test('reads PRs into the repo\'s default branch: a `trunk` repo reviews a PR into trunk and skips one into main', async () => {
    const into = tagalong({ base: 'trunk', pulls: { 767: pullRow({ base: 'trunk' }) } });
    assert.deepEqual((await reviewTagalong(into)).reviews.map((r) => r.outcome), ['passed']);
    const stacked = tagalong({ base: 'trunk' });
    const turn = await reviewTagalong(stacked);
    assert.deepEqual(turn.reviews.map((r) => r.outcome), ['skipped']);
    assert.match(String(turn.reviews[0]!.reason), /into main, not trunk/);
  });

  test('a repo whose file leaves prReview off refuses the fire before the login', async () => {
    const h = tagalong({}, {}, { pickup: true, prReview: undefined });
    const turn = await run({ kind: 'review', pr: 767, repo: TAGALONG }, h.deps as never) as unknown as { refusal?: string };
    assert.match(String(turn.refusal), /does not turn prReview on/);
    assert.deepEqual([h.judged.length, h.comments.length], [0, 0]);
  });
});

describe('the comment\'s parts', () => {
  test('a reused pass names the head the answer was given at, whether it merges, the owner merges it, or it conflicts', () => {
    const at = 'e'.repeat(40);
    const passes = { conclusion: 'success', reason: 'closes #748 as written. Nothing is left open', reused: at } as const;
    for (const conflict of [false, true]) {
      for (const merge of [false, true]) {
        const text = commentText(passes, { conflict, merge });
        assert.match(text, new RegExp(`closes #748 as written\\. Nothing is left open\\. Reuses the answer given at ${at}: nothing the model reads has changed since\\.`), text);
        assert.match(text, conflict ? /^Passes the PR review, but conflicts with its base/ : /^Passes the PR review: /, text);
        assert.equal(/The repo's owner merges it\.$/.test(text), !conflict && !merge, text);
      }
    }
  });

  test('commentKey names a fail comment by its test and conclusion, and a conflict comment as one, never by the reason', () => {
    const quoting: Answer = { ...IAM, reason: 'the grant (test 2). No edit to the description meets it' };
    assert.notEqual(commentKey(textOf(IAM)), null);
    assert.equal(commentKey(textOf(IAM)), commentKey(textOf(quoting)));
    assert.notEqual(commentKey(textOf(IAM)), commentKey(textOf(COSTS)));
    assert.notEqual(commentKey(textOf(IAM)), commentKey(textOf({ ...IAM, test: 7 })));
    assert.notEqual(commentKey(textOf(PASS, true)), null);
    assert.equal(commentKey(textOf(PASS, true)), commentKey(textOf({ conclusion: 'success', reason: 'every criterion is answered at merge' }, true)));
    assert.notEqual(commentKey(textOf(PASS, true)), commentKey(textOf(IAM)));
    assert.notEqual(commentKey(textOf(PASS, true)), commentKey(textOf(COSTS)));
    assert.equal(commentKey(mergeConflictText({ mainSha: MOVED, merged: 793 })), commentKey(textOf(PASS, true)), 'a merge to main\'s conflict is the same conflict');
    assert.equal(commentKey(textOf(PASS)), null);
  });

  test('a claim fail has its own key, and its owner acts on it', () => {
    const claim = { conclusion: 'failure', test: 1, reason: 'the ticket it closes, #748, is `workflow: ready for development`', claim: true };
    const text = commentText(claim as never, { conflict: false });
    assert.notEqual(commentKey(text), null);
    assert.equal(commentKey(text), commentKey(commentText({ ...claim, reason: 'reworded' } as never, { conflict: false })));
    assert.notEqual(commentKey(text), commentKey(textOf({ conclusion: 'failure', test: 1, reason: 'x' })));
    assert.notEqual(commentKey(text), commentKey(textOf({ conclusion: 'neutral', test: 1, reason: 'x' })));
    assert.equal(asksOwner(claim as never, { conflict: false }), true);
  });

  test('a fail whose first test the session meets and whose later test a person meets has its own key, and its owner acts on it', () => {
    const later = { test: 7, reason: '`dispatch/review.mjs` is on the human-only list (`dispatch/**`: the dispatcher)' };
    const edit = { conclusion: 'failure', test: 1, reason: 'the body closes #12 (`Closes #12`) below its top lines', person: later };
    const claim = { conclusion: 'failure', test: 1, reason: 'the ticket it closes, #748, is still `workflow: ready for development`: nobody claimed it', claim: true, person: later };
    const push = { conclusion: 'failure', test: 8, reason: 'the required check `gate` is red on its head', push: true, person: later };
    const plain = [textOf({ conclusion: 'failure', test: 1, reason: 'x' }), textOf({ conclusion: 'neutral', test: 1, reason: 'x' }), commentText({ ...claim, person: undefined } as never, { conflict: false }), commentText({ ...push, person: undefined } as never, { conflict: false }), textOf(PASS, true)];
    for (const owed of [edit, claim, push]) {
      const text = commentText(owed as never, { conflict: false });
      assert.notEqual(commentKey(text), null, text);
      assert.equal(commentKey(text), commentKey(commentText({ ...owed, reason: 'reworded', person: { ...later, reason: 'reworded too' } } as never, { conflict: false })), text);
      for (const other of plain) assert.notEqual(commentKey(text), commentKey(other), `${text} | ${other}`);
      assert.equal(asksOwner(owed as never, { conflict: false }), true, text);
    }
    const keys = [edit, claim, push].map((owed) => commentKey(commentText(owed as never, { conflict: false })));
    assert.equal(new Set(keys).size, keys.length, keys.join(' | '));
    assert.equal(asksOwner({ conclusion: 'neutral', test: 1, reason: 'x' }, { conflict: false }), false, 'a person\'s alone');
    assert.equal(asksOwner({ conclusion: 'failure', test: 1, reason: 'x' }, { conflict: false }), true, 'an edit');
    assert.equal(asksOwner({ conclusion: 'failure', test: 8, reason: 'x', push: true }, { conflict: false }), true, 'a push');
    assert.equal(asksOwner(PASS as never, { conflict: false }), false, 'a pass');
    assert.equal(asksOwner(PASS as never, { conflict: true }), true, 'a conflict');
  });

  test('commentText has the ticket\'s shapes', () => {
    assert.equal(commentText(PASS as never, { conflict: false }), `Passes the PR review: ${PASS.reason}.`);
    assert.equal(commentText(IAM as never, { conflict: false }), 'Waits for a person: the change adds an IAM grant (test 3). No edit to the description makes it pass. A person merges it.');
    assert.match(commentText(COSTS as never, { conflict: false }), /^Waits for a description edit: the description names no cost for the new module \(test 3\)\./);
    const person = { test: 7, reason: '`dispatch/review.mjs` is on the human-only list (`dispatch/**`: the dispatcher)' };
    assert.equal(
      commentText({ conclusion: 'failure', test: 1, reason: 'the body closes #12 (`Closes #12`) below its top lines', person } as never, { conflict: false }),
      'Waits for a description edit, then a person: the body closes #12 (`Closes #12`) below its top lines (test 1). An edit to the description meets test 1, and the review runs again on the edit. Test 7 fails whatever the description says: `dispatch/review.mjs` is on the human-only list (`dispatch/**`: the dispatcher). A person merges it.',
    );
  });

  test('commentText on a first failed test an edit meets, blocked by a later one no edit meets, does not call the first unmeetable', async () => {
    const blocked = { conclusion: 'neutral', test: 1, reason: 'the body closes #748, which is no issue in this repository, and dispatch/review.mjs is on the human-only list (test 7)' };
    const text = commentText(blocked as never, { conflict: false });
    assert.match(text, /^Waits for a person: /);
    assert.doesNotMatch(text, /meets this one/);
    assert.match(text, /No edit to the description makes it pass\./);
  });
});

/** The factory's checklist as a review turn reads it: the file its config file names, off the default branch. */
const factoryChecklist = async () => {
  const read = readConfig(factoryFile(CONFIG_PATH));
  assert.ok(read.ok, JSON.stringify(read));
  const resolved = await resolveFiles(read.config, async (path) => factoryFile(path));
  assert.ok(resolved.ok, JSON.stringify(resolved));
  return String(resolved.config.review?.checklist);
};

describe('the review\'s real I/O, as far as a merge gate may reach', () => {
  test('the factory\'s checklist is the pr-review skill its file names, read without its frontmatter', async () => {
    const text = await factoryChecklist();
    assert.match(text, /^# PR review/);
    assert.doesNotMatch(text, /disable-model-invocation/);
  });

  test('a transcript loses the tokens and the writer secret before it ships', () => {
    const secret = 'abcdef0123456789abcdef0123456789';
    const out = redactTranscript(`ghs_${'a'.repeat(36)} Bearer ${'b'.repeat(40)} sk-ant-oat01-${'c'.repeat(20)} AKIA${'D'.repeat(16)} ${secret}`, secret);
    for (const gone of ['ghs_', 'b'.repeat(40), 'sk-ant-oat01', 'AKIA', secret]) assert.ok(!out.includes(gone), `${gone} is gone: ${out}`);
    // Every token shape a session's own export redacts, its gh-token marker included.
    assert.equal(redactTranscript('gh-token:v1.shorttoken rest', secret), 'gh-token:<redacted> rest');
  });
});
