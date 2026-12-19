/**
 * The dispatcher's state table, the stack's one DynamoDB table
 * (docs/constraints/dispatcher-state.md): what a turn keeps for a later
 * turn, behind the calls a turn makes on it ({@link DispatchState}).
 */

import { ConditionalCheckFailedException, GetItemCommand, PutItemCommand, QueryCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { FILES_RECORD_MAX_BYTES, HOUR_MS } from './periodics.mjs';
import { sessionId } from './webhook/subscribe.mjs';

/**
 * @typedef {{
 *   cursor: (repo: string, workflow: string, label: string | null) => Promise<import('./runs.mjs').Cursor | null>,
 *   advance: (repo: string, workflow: string, label: string | null, cursor: import('./runs.mjs').Cursor) => Promise<boolean>,
 *   delivered: (repo: string, workflow: string, label: string | null, from: number | null) => Promise<Delivered>,
 *   record: (repo: string, workflow: string, label: string | null, from: number | null, delivered: Delivered) => Promise<void>,
 *   recordConflict: (repo: string, pr: number, merge: string) => Promise<boolean>,
 *   recordSession: (session: string) => Promise<void>,
 *   recordHeld: (session: string) => Promise<boolean>,
 *   recordTold: (session: string, kind: string) => Promise<boolean>,
 *   startedSession: (session: string) => Promise<boolean>,
 *   verdict: (repo: string, pr: number) => Promise<(import('./review.mjs').Verdict & { at: string }) | null>,
 *   recordVerdict: (repo: string, pr: number, read: (import('./review.mjs').Verdict & { at: string }) | null, verdict: import('./review.mjs').Verdict) => Promise<boolean>,
 *   countMessage: (session: string, subject: string | null, kind: string, at: number, ceiling: number) => Promise<import('./deliveries.mjs').Count>,
 *   loginPause: () => Promise<import('./login-pause.mjs').Pause | null>,
 *   recordPause: (pause: import('./login-pause.mjs').Pause, met: { at: number, now: number }) => Promise<boolean>,
 *   clearPause: (read: import('./login-pause.mjs').Pause, now: number) => Promise<boolean>,
 * } & import('./periodics.mjs').PeriodicState & import('./periodics.mjs').FilesState & import('./pickup.mjs').PickupState & import('./hooks.mjs').HookState} DispatchState
 *   Each label's cursor, by its repo, its workflow's file name and the
 *   label (null for CI's, which earns none): read (null when it has none),
 *   and moved forward (false when a cursor at or past it already stood).
 *   What the turns that started from one cursor (`from`, its run id, null
 *   for none) delivered while it was held: read (empty when none), and
 *   merged into. That PR `pr` of `repo` was told of the conflict
 *   merge `merge` left it in: recorded, false where a record stood.
 *   A periodic's record (dispatch/periodics.mjs): read, and written over
 *   the record the turn read, false where another stood.
 *   A repo's last pickup sweep (dispatch/pickup.mjs): read, and written
 *   unless a later one stood, false then.
 *   A hook's last session (dispatch/hooks.mjs): read, and written over the
 *   record the turn read, false where another stood.
 *   A session governor started, by URL or id: recorded, and read back by
 *   the PR review (dispatch/review.mjs), whichever repo its PR is in.
 *   That the sign-off sweep told a session it held it: recorded, false
 *   where a record stood (scripts/lib/session-signoff.mjs).
 *   That governor told a session of a correction of one kind: recorded,
 *   false where a record stood (dispatch/take.mjs).
 *   A PR review's verdict (dispatch/review.mjs): read, and written over
 *   the item the review read, false where another stood.
 *   One session's count of messages about one subject (`<repo>#<number>`,
 *   or null for none) in the clock hour holding `at`: raised by `kind`
 *   while under `ceiling`, or refused at it with the counts by kind and
 *   whether this is the hour's first refusal (dispatch/deliveries.mjs).
 *   The login's pause (dispatch/login-pause.mjs): read (null where none
 *   stands); put, from a limit met at `at`, unless the pause standing
 *   outlasts it, a readable end is never hidden by one with no readable
 *   reset, and a limit met before the pause it would replace ended is stale
 *   (false then); and cleared to end at `now`, over the pause the turn read
 *   alone (false where another stood).
 *   A read or write that fails throws.
 *
 * @typedef {{ told: string[], failed: string[], tickets?: number[] }} Delivered
 *   `told`: each PR whose session heard it, as `<pr> <session>`. `failed`:
 *   a session per send to it that failed, so a session's count is its tries,
 *   and `#<ticket>` per lookup of a ticket's roles that failed. `tickets`:
 *   each ticket a green deploy commented on, whose roles the range owes the
 *   deploy, left out where there are none.
 */

/** How long a PR review's verdict outlives its last write: a lost one only asks the model again. */
const VERDICT_TTL_S = 90 * 24 * 60 * 60;

/** How long a delivered record outlives its last write: past any cursor held that long, it is never read again. */
const DELIVERED_TTL_S = 30 * 24 * 60 * 60;

/** How long a PR's record of a merge's conflict is kept: a merge's fire is redelivered within hours, and never a month on. */
const CONFLICT_TTL_S = 30 * 24 * 60 * 60;

/**
 * How long a held session's record lasts: longer than a PR stays open, so a
 * session is told once. A lost item costs one more message.
 */
const HELD_TTL_S = 90 * 24 * 60 * 60;

/** How long a correction's record lasts, three months, as a held session's: a session is told once. */
const TOLD_TTL_S = 90 * 24 * 60 * 60;

/**
 * How long a merged pull request's files record lasts, three months: a
 * periodic's window rarely spans longer, and a lost item costs one read.
 */
export const FILES_TTL_S = 90 * 24 * 60 * 60;

/** The most a files record's list may take (dispatch/periodics.mjs). */
export { FILES_RECORD_MAX_BYTES };

/** How long the login's pause outlives its end: past it, the item is no pause either way. */
const PAUSE_TTL_S = 24 * 60 * 60;

/** The attribute the state table's TTL expires on (infra/governor.cfn.yml). */
export const STATE_TTL_ATTRIBUTE = 'ttl';

/**
 * The dispatcher's state in its DynamoDB table (infra/governor.cfn.yml,
 * docs/constraints/dispatcher-state.md): a label's cursor is the item `workflow#<repo>#<file>` /
 * `cursor#<label>` (one workflow earns dev, then prod, and a
 * run that stopped after dev moves dev's alone; two repos' runs
 * of one file keep apart), read consistently, and
 * written only over an older run's, so two turns racing cannot move it
 * back. CI's, which earns no label, is `cursor`. What a held cursor's range delivered is the item
 * `workflow#<repo>#<file>` / `delivered#<label>#<cursor's run id>` (CI's
 * `delivered#<run id>`), merged into by one update and expired by `ttl`
 * once the cursor moves on. A PR told of a merge's conflict is the
 * item `conflicts#<repo>` / `<pr>#<merge sha>`, put only where none stands
 * and expired by `ttl`. A periodic's record is the item `periodic#<repo>` /
 * `<name>`, put only over the record the turn read, and never expired: a
 * lost one costs a late run. A session governor started is the item
 * `session#<session id>` / `started`, under no repo, since a session may
 * open its PR in another served repo, and put with no expiry, since the
 * review reads it for every PR the session opens and a lost one lets a
 * mode label waive a human-only path. A repo's last pickup sweep is
 * the item `pickup#<repo>` / `sweep`, put only where none or an earlier
 * one stands, and never expired: a lost one means sweep now. A hook's last
 * session is the item `hook#<repo>` / `<name>`, put only over the record the
 * turn read, and never expired: a lost one costs one extra session. A PR
 * review's verdict is the item
 * `review#<repo>` / `<pr>`, put only over the item the review read, and
 * expired three months after its write: the review reads it back in place
 * of its comment's text, which a person can edit, and a lost one costs a
 * model call. It may hold the owner's message the review could not queue,
 * as JSON, which the next review turn at the same head and body sends: a
 * lost one costs that message. A ticket whose launch started nothing is the item
 * `pickup-failed#<repo>` / `<issue>`, holding the time pickup holds it
 * until, put after the launch over any earlier one, and expired at that
 * time: a lost one lets one more launch go. A merged pull request's files
 * are the item `files#<repo>` / `<number>`, its list as JSON and its
 * cut-short mark, put with no condition, since two writes hold the same
 * facts, and expired three months on: a lost one costs one files read.
 * The login's pause is the item `pause#login` / `until`, under no repo,
 * since one login serves every repo: its end, the limit that set it and
 * whether the next hourly fire ends it. It is put only over an earlier end,
 * cleared only over the pause the turn read, and expired a day after its
 * end: a lost one lets work start, which the limit stops again.
 *
 * @param {Pick<import('@aws-sdk/client-dynamodb').DynamoDBClient, 'send'>} client
 * @param {string} table
 * @returns {DispatchState}
 */
export const dynamoState = (client, table) => {
  const pk = (/** @type {string} */ repo, /** @type {string} */ workflow) => ({ S: `workflow#${repo}#${workflow}` });
  const key = (/** @type {string} */ repo, /** @type {string} */ workflow, /** @type {string | null} */ label) => ({ pk: pk(repo, workflow), sk: { S: label === null ? 'cursor' : `cursor#${label}` } });
  const periodicKey = (/** @type {string} */ repo, /** @type {string} */ name) => ({ pk: { S: `periodic#${repo}` }, sk: { S: name } });
  const hookKey = (/** @type {string} */ repo, /** @type {string} */ name) => ({ pk: { S: `hook#${repo}` }, sk: { S: name } });
  const filesKey = (/** @type {string} */ repo, /** @type {number} */ number) => ({ pk: { S: `files#${repo}` }, sk: { S: String(number) } });
  const sweepKey = (/** @type {string} */ repo) => ({ pk: { S: `pickup#${repo}` }, sk: { S: 'sweep' } });
  const failedPk = (/** @type {string} */ repo) => ({ S: `pickup-failed#${repo}` });
  /** @param {unknown} error */
  const refused = (error) => error instanceof ConditionalCheckFailedException || /** @type {any} */ (error)?.name === 'ConditionalCheckFailedException';
  /**
   * A verdict's owed message, from its JSON: undefined where it is
   * malformed, which fails the read.
   *
   * @param {string | undefined} text
   * @returns {import('./review.mjs').Owed | undefined}
   */
  const owedOf = (text) => {
    if (text === undefined) return undefined;
    try {
      const owed = JSON.parse(text);
      const ok = typeof owed?.comment === 'string' && Number.isInteger(owed.tries) && owed.tries > 0
        && owed.message !== null && typeof owed.message === 'object' && owed.message.kind === 'message' && typeof owed.message.text === 'string';
      return ok ? owed : undefined;
    } catch {
      return undefined;
    }
  };
  const verdictKey = (/** @type {string} */ repo, /** @type {number} */ pr) => ({ pk: { S: `review#${repo}` }, sk: { S: String(pr) } });
  const pauseKey = { pk: { S: 'pause#login' }, sk: { S: 'until' } };
  /** @param {import('./login-pause.mjs').Pause} pause */
  const pauseItem = ({ until, limit, next }) => ({ ...pauseKey, until: { S: new Date(until).toISOString() }, limit: { S: limit }, next: { BOOL: next }, [STATE_TTL_ATTRIBUTE]: { N: String(Math.ceil(until / 1000) + PAUSE_TTL_S) } });
  const sessionKey = (/** @type {string} */ session) => ({ pk: { S: `session#${sessionId(session)}` }, sk: { S: 'started' } });
  const sent = (/** @type {string} */ repo, /** @type {string} */ workflow, /** @type {string | null} */ label, /** @type {number | null} */ from) => ({ pk: pk(repo, workflow), sk: { S: `delivered#${label === null ? '' : `${label}#`}${from ?? 'none'}` } });
  return {
    cursor: async (repo, workflow, label) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: key(repo, workflow, label), ConsistentRead: true }));
      if (item === undefined) return null;
      const runId = Number(item.runId?.N);
      const commit = item.commit?.S;
      // A malformed item is a failed read, never a missing one.
      if (!Number.isSafeInteger(runId) || commit === undefined) throw new Error(`the cursor item for ${repo} ${workflow} ${label ?? ''} is malformed: ${JSON.stringify(item)}`);
      return { runId, commit, created: item.created?.S ?? '' };
    },
    delivered: async (repo, workflow, label, from) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: sent(repo, workflow, label, from), ConsistentRead: true }));
      if (item === undefined) return { told: [], failed: [] };
      const failed = (item.failed?.L ?? []).map((v) => v.S);
      const tickets = (item.tickets?.NS ?? []).map(Number);
      if ((item.told !== undefined && item.told.SS === undefined) || (item.failed !== undefined && item.failed.L === undefined) || failed.some((s) => s === undefined)
        || (item.tickets !== undefined && item.tickets.NS === undefined) || tickets.some((n) => !Number.isSafeInteger(n))) {
        throw new Error(`the delivered item for ${workflow} ${label ?? ''} from ${from ?? 'none'} is malformed: ${JSON.stringify(item)}`);
      }
      return { told: item.told?.SS ?? [], failed: /** @type {string[]} */ (failed), ...(tickets.length === 0 ? {} : { tickets: tickets.sort((a, b) => a - b) }) };
    },
    // One update merges into what a racing turn wrote: never a read, then a write.
    record: async (repo, workflow, label, from, { told, failed, tickets = [] }) => {
      if (told.length === 0 && failed.length === 0 && tickets.length === 0) return;
      const added = [...(told.length === 0 ? [] : ['told :told']), ...(tickets.length === 0 ? [] : ['tickets :tickets'])];
      await client.send(new UpdateItemCommand({
        TableName: table,
        Key: sent(repo, workflow, label, from),
        UpdateExpression: [
          `SET #ttl = :ttl${failed.length === 0 ? '' : ', failed = list_append(if_not_exists(failed, :none), :failed)'}`,
          ...(added.length === 0 ? [] : [`ADD ${added.join(', ')}`]),
        ].join(' '),
        ExpressionAttributeNames: { '#ttl': STATE_TTL_ATTRIBUTE },
        ExpressionAttributeValues: {
          ':ttl': { N: String(Math.floor(Date.now() / 1000) + DELIVERED_TTL_S) },
          ...(failed.length === 0 ? {} : { ':none': { L: [] }, ':failed': { L: failed.map((/** @type {string} */ s) => ({ S: s })) } }),
          ...(told.length === 0 ? {} : { ':told': { SS: [...new Set(told)] } }),
          ...(tickets.length === 0 ? {} : { ':tickets': { NS: [...new Set(tickets)].map(String) } }),
        },
      }));
    },
    recordConflict: async (repo, pr, merge) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { pk: { S: `conflicts#${repo}` }, sk: { S: `${pr}#${merge}` }, [STATE_TTL_ATTRIBUTE]: { N: String(Math.floor(Date.now() / 1000) + CONFLICT_TTL_S) } },
          ConditionExpression: 'attribute_not_exists(pk)',
        }));
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException || /** @type {any} */ (error)?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
    // The same put twice is one record: no condition, nothing to race.
    recordSession: async (session) => {
      await client.send(new PutItemCommand({ TableName: table, Item: { ...sessionKey(session), at: { S: new Date().toISOString() } } }));
    },
    // Put before the message, only where none stands: a session hears it once.
    recordHeld: async (session) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { pk: { S: `held#${sessionId(session)}` }, sk: { S: 'told' }, at: { S: new Date().toISOString() }, [STATE_TTL_ATTRIBUTE]: { N: String(Math.floor(Date.now() / 1000) + HELD_TTL_S) } },
          ConditionExpression: 'attribute_not_exists(pk)',
        }));
        return true;
      } catch (error) {
        if (refused(error)) return false;
        throw error;
      }
    },
    // Put before the correction, only where none stands: a session hears each kind once.
    recordTold: async (session, kind) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { pk: { S: `told#${sessionId(session)}` }, sk: { S: kind }, at: { S: new Date().toISOString() }, [STATE_TTL_ATTRIBUTE]: { N: String(Math.floor(Date.now() / 1000) + TOLD_TTL_S) } },
          ConditionExpression: 'attribute_not_exists(pk)',
        }));
        return true;
      } catch (error) {
        if (refused(error)) return false;
        throw error;
      }
    },
    startedSession: async (session) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: sessionKey(session), ConsistentRead: true }));
      return item !== undefined;
    },
    verdict: async (repo, pr) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: verdictKey(repo, pr), ConsistentRead: true }));
      if (item === undefined) return null;
      const headSha = item.headSha?.S;
      const bodySha = item.bodySha?.S;
      const at = item.at?.S;
      const again = item.again?.BOOL;
      const reason = item.passReason?.S;
      const passAt = item.passAt?.S;
      // A malformed item is a failed read, never a missing one.
      const owed = item.owed === undefined ? null : owedOf(item.owed.S);
      if (headSha === undefined || bodySha === undefined || at === undefined || typeof again !== 'boolean' || (item.readSha !== undefined && item.readSha.S === undefined) || (item.proseSha !== undefined && item.proseSha.S === undefined) || (reason === undefined) !== (passAt === undefined) || owed === undefined) {
        throw new Error(`the review verdict item for ${repo}#${pr} is malformed: ${JSON.stringify(item)}`);
      }
      return { headSha, bodySha, readSha: item.readSha?.S ?? null, pass: reason === undefined || passAt === undefined ? null : { reason, at: passAt }, again, at, ...(owed === null ? {} : { owed }), ...(item.proseSha === undefined ? {} : { proseSha: item.proseSha.S }) };
    },
    recordVerdict: async (repo, pr, read, { headSha, bodySha, readSha, pass, again, owed, proseSha }) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: {
            ...verdictKey(repo, pr),
            headSha: { S: headSha },
            bodySha: { S: bodySha },
            ...(readSha === null ? {} : { readSha: { S: readSha } }),
            ...(pass === null ? {} : { passReason: { S: pass.reason }, passAt: { S: pass.at } }),
            again: { BOOL: again },
            ...(owed == null ? {} : { owed: { S: JSON.stringify(owed) } }),
            ...(proseSha === undefined ? {} : { proseSha: { S: proseSha } }),
            at: { S: new Date().toISOString() },
            [STATE_TTL_ATTRIBUTE]: { N: String(Math.floor(Date.now() / 1000) + VERDICT_TTL_S) },
          },
          ...(read === null
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: '#at = :read', ExpressionAttributeNames: { '#at': 'at' }, ExpressionAttributeValues: { ':read': { S: read.at } } }),
        }));
        return true;
      } catch (error) {
        if (refused(error)) return false;
        throw error;
      }
    },
    periodic: async (repo, name) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: periodicKey(repo, name), ConsistentRead: true }));
      if (item === undefined) return null;
      const at = item.at?.S;
      // A malformed item is a failed read, never a missing one.
      if (at === undefined || Number.isNaN(Date.parse(at)) || (item.session !== undefined && item.session.S === undefined)) {
        throw new Error(`the periodic item for ${repo} ${name} is malformed: ${JSON.stringify(item)}`);
      }
      // An item written before governor dropped its "nothing to do" fire may
      // carry `nothing` and `lastRun`. Left out, it reads as a last fire at
      // its `at` that started no session.
      return { at, session: item.session?.S ?? null, baseline: item.baseline?.BOOL === true };
    },
    recordPeriodic: async (repo, name, read, { at, session, baseline }) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { ...periodicKey(repo, name), at: { S: at }, ...(session === null ? {} : { session: { S: session } }), ...(baseline ? { baseline: { BOOL: true } } : {}) },
          ...(read === null
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: '#at = :read', ExpressionAttributeNames: { '#at': 'at' }, ExpressionAttributeValues: { ':read': { S: read.at } } }),
        }));
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException || /** @type {any} */ (error)?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
    mergedFiles: async (repo, number) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: filesKey(repo, number), ConsistentRead: true }));
      if (item === undefined) return null;
      const cut = item.cut?.BOOL;
      /** @type {unknown} */
      let files;
      try {
        files = JSON.parse(item.files?.S ?? '');
      } catch {
        files = undefined;
      }
      const count = (/** @type {unknown} */ n) => Number.isSafeInteger(n) && /** @type {number} */ (n) >= 0;
      // A malformed item is a failed read, never a missing one.
      if (typeof cut !== 'boolean' || !Array.isArray(files) || !files.every((f) => typeof f?.filename === 'string' && (f.previous === undefined || typeof f.previous === 'string') && count(f.additions) && count(f.deletions))) {
        throw new Error(`the files item for ${repo}#${number} is malformed: ${JSON.stringify(item).slice(0, 1000)}`);
      }
      return { files: files.map((f) => ({ filename: f.filename, ...(f.previous === undefined ? {} : { previous: f.previous }), additions: f.additions, deletions: f.deletions })), cut };
    },
    // Two writes of one pull request's record hold the same facts: no condition.
    recordMergedFiles: async (repo, number, { files, cut }) => {
      let list = JSON.stringify(files);
      const whole = Buffer.byteLength(list) <= FILES_RECORD_MAX_BYTES;
      if (!whole) list = '[]';
      await client.send(new PutItemCommand({
        TableName: table,
        Item: { ...filesKey(repo, number), files: { S: list }, cut: { BOOL: cut || !whole }, [STATE_TTL_ATTRIBUTE]: { N: String(Math.floor(Date.now() / 1000) + FILES_TTL_S) } },
      }));
    },
    hookSession: async (repo, name) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: hookKey(repo, name), ConsistentRead: true }));
      if (item === undefined) return null;
      const session = item.session?.S;
      const at = item.at?.S;
      // A malformed item is a failed read, never a missing one.
      if (session === undefined || at === undefined || Number.isNaN(Date.parse(at))) {
        throw new Error(`the hook item for ${repo} ${name} is malformed: ${JSON.stringify(item)}`);
      }
      return { session, at };
    },
    recordHookSession: async (repo, name, read, { session, at }) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { ...hookKey(repo, name), session: { S: session }, at: { S: at } },
          ...(read === null
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: '#session = :read', ExpressionAttributeNames: { '#session': 'session' }, ExpressionAttributeValues: { ':read': { S: read.session } } }),
        }));
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException || /** @type {any} */ (error)?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
    sweep: async (repo) => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: sweepKey(repo), ConsistentRead: true }));
      if (item === undefined) return null;
      const at = item.at?.S;
      // A malformed item is a failed read, never a missing one.
      if (at === undefined || Number.isNaN(Date.parse(at))) throw new Error(`the pickup sweep item for ${repo} is malformed: ${JSON.stringify(item)}`);
      return at;
    },
    recordSweep: async (repo, at) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { ...sweepKey(repo), at: { S: at } },
          ConditionExpression: 'attribute_not_exists(pk) OR #at < :at',
          ExpressionAttributeNames: { '#at': 'at' },
          ExpressionAttributeValues: { ':at': { S: at } },
        }));
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException || /** @type {any} */ (error)?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
    failedLaunches: async (repo) => {
      /** @type {Array<{ issue: number, until: string }>} */
      const found = [];
      /** @type {Record<string, any> | undefined} */
      let after;
      do {
        const page = await client.send(new QueryCommand({
          TableName: table,
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': failedPk(repo) },
          ConsistentRead: true,
          ...(after === undefined ? {} : { ExclusiveStartKey: after }),
        }));
        for (const item of page.Items ?? []) {
          const issue = Number(item.sk?.S);
          const until = item.until?.S;
          // A malformed item is a failed read, never a missing one.
          if (!Number.isSafeInteger(issue) || issue <= 0 || typeof until !== 'string' || Number.isNaN(Date.parse(until))) {
            throw new Error(`the failed-launch item ${item.pk?.S} ${item.sk?.S} is malformed: ${JSON.stringify(item)}`);
          }
          found.push({ issue, until });
        }
        after = page.LastEvaluatedKey;
      } while (after !== undefined);
      return found;
    },
    // Raised in one conditional update, never read then written: two turns
    // racing cannot both take the last place. The refusal returns the item,
    // its counts by kind; a second conditional update marks the hour's
    // first refusal, so only that one pages.
    countMessage: async (session, subject, kind, at, ceiling) => {
      const hour = Math.floor(at / HOUR_MS) * HOUR_MS;
      const Key = { pk: { S: `messages#${sessionId(session)}` }, sk: { S: `${subject ?? 'none'}@${new Date(hour).toISOString().slice(0, 13)}` } };
      try {
        await client.send(new UpdateItemCommand({
          TableName: table,
          Key,
          UpdateExpression: 'ADD #count :one, #kind :one SET #ttl = :ttl',
          ConditionExpression: 'attribute_not_exists(#count) OR #count < :ceiling',
          ExpressionAttributeNames: { '#count': 'count', '#kind': `kind:${kind}`, '#ttl': STATE_TTL_ATTRIBUTE },
          ExpressionAttributeValues: { ':one': { N: '1' }, ':ceiling': { N: String(ceiling) }, ':ttl': { N: String((hour + HOUR_MS) / 1000) } },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }));
        return { raised: true };
      } catch (error) {
        if (!refused(error)) throw error;
        const item = /** @type {Record<string, { N?: string, BOOL?: boolean }> | undefined} */ (/** @type {any} */ (error).Item) ?? {};
        /** @type {Record<string, number>} */
        const counts = {};
        for (const [name, value] of Object.entries(item)) if (name.startsWith('kind:') && value.N !== undefined) counts[name.slice('kind:'.length)] = Number(value.N);
        const count = Number(item.count?.N ?? ceiling);
        let first = item.capped?.BOOL !== true;
        if (first) {
          try {
            await client.send(new UpdateItemCommand({
              TableName: table,
              Key,
              UpdateExpression: 'SET #capped = :true',
              ConditionExpression: 'attribute_exists(#count) AND attribute_not_exists(#capped)',
              ExpressionAttributeNames: { '#count': 'count', '#capped': 'capped' },
              ExpressionAttributeValues: { ':true': { BOOL: true } },
            }));
          } catch (marking) {
            // Another turn marked it first. Any other failure pages again
            // rather than not at all.
            if (refused(marking)) first = false;
          }
        }
        return { raised: false, first, count, counts };
      }
    },
    loginPause: async () => {
      const { Item: item } = await client.send(new GetItemCommand({ TableName: table, Key: pauseKey, ConsistentRead: true }));
      if (item === undefined) return null;
      const until = Date.parse(item.until?.S ?? '');
      const limit = item.limit?.S;
      // A malformed item is a failed read, never a missing one.
      if (Number.isNaN(until) || (limit !== 'session' && limit !== 'weekly')) throw new Error(`the login's pause item is malformed: ${JSON.stringify(item)}`);
      return { until, limit, next: item.next?.BOOL === true };
    },
    recordPause: async (pause, { at, now }) => {
      const iso = (/** @type {number} */ ms) => ({ S: new Date(ms).toISOString() });
      // A readable reset replaces a guess, and an earlier end. A guess
      // replaces only an ended pause whose end came before its limit was
      // met (so a cleared pause is not put back from the same old result),
      // or an earlier guess.
      const readable = !pause.next;
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: pauseItem(pause),
          ConditionExpression: readable
            ? 'attribute_not_exists(pk) OR #next = :yes OR #until < :until'
            : 'attribute_not_exists(pk) OR (#until <= :now AND #until < :at) OR (#next = :yes AND #until < :until)',
          ExpressionAttributeNames: { '#until': 'until', '#next': 'next' },
          ExpressionAttributeValues: readable
            ? { ':until': iso(pause.until), ':yes': { BOOL: true } }
            : { ':until': iso(pause.until), ':yes': { BOOL: true }, ':now': iso(now), ':at': iso(at) },
        }));
        return true;
      } catch (error) {
        if (refused(error)) return false;
        throw error;
      }
    },
    clearPause: async (read, now) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: pauseItem({ until: Math.min(now, read.until), limit: read.limit, next: false }),
          ConditionExpression: '#until = :read',
          ExpressionAttributeNames: { '#until': 'until' },
          ExpressionAttributeValues: { ':read': { S: new Date(read.until).toISOString() } },
        }));
        return true;
      } catch (error) {
        if (refused(error)) return false;
        throw error;
      }
    },
    // A later failure moves the record on: the same put again, nothing to race.
    recordFailedLaunch: async (repo, issue, until) => {
      await client.send(new PutItemCommand({
        TableName: table,
        Item: { pk: failedPk(repo), sk: { S: String(issue) }, until: { S: until }, [STATE_TTL_ATTRIBUTE]: { N: String(Math.ceil(Date.parse(until) / 1000)) } },
      }));
    },
    advance: async (repo, workflow, label, { runId, commit, created }) => {
      try {
        await client.send(new PutItemCommand({
          TableName: table,
          Item: { ...key(repo, workflow, label), runId: { N: String(runId) }, commit: { S: commit }, created: { S: created } },
          ConditionExpression: 'attribute_not_exists(pk) OR runId < :runId',
          ExpressionAttributeValues: { ':runId': { N: String(runId) } },
        }));
        return true;
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException || /** @type {any} */ (error)?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
  };
};
