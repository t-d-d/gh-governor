/**
 * The dispatcher task's lane: the task takes fires off governor-fires.fifo
 * (infra/governor.cfn.yml DispatchFiresQueue) one at a time and runs each as
 * its own turn, so a burst pays one cold start, not one per fire.
 *
 * The task is the lane's only reader. The starter only starts a task when a
 * fire waits and none runs (dispatch/webhook/starter.mjs), so there is one
 * task and one login at a time, and one turn at a time inside the task: a
 * turn refreshes the stored login, and two turns refreshing one login leave
 * one of them dead.
 *
 * A fire is deleted as it is taken, before its turn. A turn that fails is
 * logged and not retried, as a fire whose task started always was, and a
 * fire still held would block the lane's one message group behind it. A
 * fire the task's parser refuses (`parseFire`) goes to the dead-letter
 * queue as it came, so a redrive puts it back once it is mended.
 *
 * The task exits once a long poll has come back empty for the whole idle
 * grace since its last turn, or once it has taken fires for
 * TAKE_FIRES_FOR_MS, so a long burst does not keep running the image it
 * started with after a deploy. It also exits, before it reads the lane
 * again, once a deploy has replaced its task definition: a deploy marks its
 * tickets `deployed: governor` once its probe passes, and a served repo may
 * then change its file to what the new schema allows, which the old image
 * refuses. Every way out, its stop event calls the starter, which starts the
 * next task, on the new definition, if a fire is waiting.
 *
 * Pure: `work` takes its I/O as `deps`. `sqsLane` binds the queue, and
 * dispatch/cli.mjs the turn.
 */

import { DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand } from '@aws-sdk/client-sqs';
import { LANE, parseFire, upTo } from './webhook/fire.mjs';

/**
 * How long the lane may stay empty after a turn before the task exits. A
 * fire that arrives once the task has gone waits about 25 seconds for a new
 * one to start. Over the seven days to 15 December 2026, 40% of fires found
 * no task under a grace of a minute; replayed against 5 minutes, 15% would
 * have. The longer grace keeps the task idle for about 45 hours a week where
 * a minute kept it for 14: the 31 hours more cost under a dollar a week at
 * its size. It also means a task idle when a deploy lands takes the fires
 * of its whole grace on the image from before the deploy.
 */
export const IDLE_GRACE_MS = 5 * 60 * 1000;

/** How long each call of the check for a newer task definition may take. */
export const CHECK_TIMEOUT_MS = 10 * 1000;

/** The longest long poll SQS takes. */
export const RECEIVE_WAIT_SECONDS = 20;

/**
 * How long a task takes fires before it leaves the rest to the next task.
 * A turn that started before the limit still runs to its end, under its own
 * deadline (dispatch/cli.mjs DEADLINE_MS).
 */
export const TAKE_FIRES_FOR_MS = 30 * 60 * 1000;

/**
 * @typedef {{ messageId: string, receiptHandle: string, body: string }} LaneMessage
 * @typedef {{
 *   receive: (waitSeconds: number) => Promise<LaneMessage | null>,
 *   remove: (receiptHandle: string) => Promise<void>,
 *   deadLetter: (body: string, reason: string, messageId: string) => Promise<void>,
 *   reset: () => void,
 *   superseded: () => Promise<boolean>,
 *   turn: (fire: unknown, messageId: string) => Promise<void>,
 *   now: () => number,
 *   log: (event: string, context?: Record<string, unknown>) => void,
 * }} Deps
 */

/**
 * The characters SQS refuses in a message attribute: the C0 controls other
 * than tab, LF and CR, U+FFFE and U+FFFF, and a surrogate that is not half
 * of a pair.
 */
// eslint-disable-next-line no-control-regex -- control characters are what this replaces
const SQS_REFUSES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `text` with every character SQS refuses replaced by U+FFFD. A refused
 * fire's reason quotes the fire: JSON.parse's error can quote half a
 * surrogate pair, and JSON.stringify writes U+FFFE and U+FFFF as they are.
 * Each replacement is one UTF-16 unit for one, so a cut after it lands
 * where it would have. For lone surrogates this is what
 * String.prototype.toWellFormed does; the type-check's ES2022 library does
 * not know that method.
 *
 * @param {string} text
 */
const sqsText = (text) => text.replace(SQS_REFUSES, '\uFFFD');

/** @param {unknown} error */
const messageOf = (error) => String(/** @type {any} */ (error)?.message ?? error);

/**
 * Take one message off the lane: refuse it to the dead-letter queue, or
 * delete it and run its turn.
 *
 * @param {LaneMessage} message
 * @param {Deps} deps
 * @returns {Promise<boolean>} Whether a turn ran.
 */
const take = async ({ messageId, receiptHandle, body }, deps) => {
  /** @type {any} */
  let carried;
  /** @type {import('./webhook/fire.mjs').Fire} */
  let fire;
  try {
    carried = JSON.parse(body);
    fire = parseFire(carried?.fire);
  } catch (error) {
    const refused = messageOf(error);
    try {
      // Moved first: a delete that went first would lose the fire if the move failed.
      await deps.deadLetter(body, `the task refuses it: ${refused}`, messageId);
      await deps.remove(receiptHandle);
      deps.log('fire-refused', { level: 'error', messageId, error: refused });
    } catch (moveError) {
      deps.log('fire-refused-unmoved', { level: 'error', messageId, error: refused, moveError: messageOf(moveError) });
    }
    return false;
  }
  try {
    await deps.remove(receiptHandle);
  } catch (error) {
    // Run and offered again, the fire would run twice. Left, it comes back
    // after the lane's visibility timeout, and the dead-letter queue takes
    // it after the lane's receive count.
    deps.log('fire-untaken', { level: 'error', messageId, kind: fire.kind, error: messageOf(error) });
    return false;
  }
  deps.log('fire-taken', { messageId, kind: fire.kind, reason: carried.reason });
  try {
    deps.reset();
  } catch (error) {
    // The fire is deleted, so a throw would lose it without a line the alarm
    // counts. Run over the last turn's state, it could act in another repo's
    // directory, so it is not run.
    deps.log('dispatch-failed', { reason: 'reset-failed', messageId, exitCode: 1, error: messageOf(error) });
    return false;
  }
  await deps.turn(carried.fire, messageId);
  return true;
};

/**
 * Take fires off the lane until it has been empty for the idle grace, or
 * the task has taken fires for TAKE_FIRES_FOR_MS.
 *
 * @param {Deps} deps
 * @returns {Promise<0 | 1>} The task's exit code: 1 when the lane could not be read.
 */
export const work = async (deps) => {
  const begun = deps.now();
  let idleSince = begun;
  let taken = 0;
  let checkFailed = false;
  for (;;) {
    if (deps.now() - begun >= TAKE_FIRES_FOR_MS) {
      deps.log('lane-left', { taken, reason: `took fires for ${TAKE_FIRES_FOR_MS} ms; the next task takes the rest` });
      return 0;
    }
    const left = IDLE_GRACE_MS - (deps.now() - idleSince);
    if (left <= 0) {
      deps.log('lane-idle', { taken, idleMs: IDLE_GRACE_MS });
      return 0;
    }
    try {
      if (await deps.superseded()) {
        deps.log('lane-left', { taken, reason: 'a deploy replaced this task\'s definition; the next task takes the rest on the new image' });
        return 0;
      }
    } catch (error) {
      // The check guards against a stale image, and must not stop the lane:
      // the task goes on as it did before the check, until TAKE_FIRES_FOR_MS.
      if (!checkFailed) deps.log('lane-revision-unread', { level: 'warn', error: messageOf(error) });
      checkFailed = true;
    }
    /** @type {LaneMessage | null} */
    let message;
    try {
      message = await deps.receive(Math.max(1, Math.min(RECEIVE_WAIT_SECONDS, Math.ceil(left / 1000))));
    } catch (error) {
      deps.log('dispatch-failed', { reason: 'lane-unread', error: messageOf(error) });
      return 1;
    }
    if (message === null) continue;
    if (await take(message, deps)) taken += 1;
    idleSince = deps.now();
  }
};

/**
 * The lane and its dead-letter queue, as the task role may use them: take
 * one fire at a time, delete it, and move a refused one.
 *
 * @param {Pick<import('@aws-sdk/client-sqs').SQSClient, 'send'>} client
 * @param {{ lane: string, dead: string }} urls
 * @returns {Pick<Deps, 'receive' | 'remove' | 'deadLetter'>}
 */
export const sqsLane = (client, { lane, dead }) => ({
  receive: async (waitSeconds) => {
    const { Messages } = await client.send(new ReceiveMessageCommand({ QueueUrl: lane, MaxNumberOfMessages: 1, WaitTimeSeconds: waitSeconds }));
    const m = Messages?.[0];
    if (m === undefined) return null;
    return { messageId: String(m.MessageId ?? ''), receiptHandle: String(m.ReceiptHandle ?? ''), body: String(m.Body ?? '') };
  },
  remove: async (receiptHandle) => {
    await client.send(new DeleteMessageCommand({ QueueUrl: lane, ReceiptHandle: receiptHandle }));
  },
  // The body as it came, so a redrive returns it to the lane unchanged; the
  // reason rides beside it. The message id deduplicates a retried move.
  // SQS can refuse an attribute with a lone surrogate, and a parse error can
  // quote one, so the reason is made well formed before it is cut.
  deadLetter: async (body, reason, messageId) => {
    await client.send(new SendMessageCommand({
      QueueUrl: dead,
      MessageBody: body,
      MessageGroupId: LANE,
      MessageDeduplicationId: messageId,
      MessageAttributes: { reason: { DataType: 'String', StringValue: upTo(sqsText(reason), 1000) } },
    }));
  },
});

/**
 * Whether a deploy has replaced the running task's definition: the family's
 * newest active revision, the one the starter runs
 * (dispatch/webhook/starter-handler.mjs), is not the task's own. It is
 * newer after a deploy, and older after a stack update CloudFormation rolled
 * back itself, which deregisters the revision the update registered. The
 * task reads its own family and revision once, from the ECS task metadata
 * endpoint. A task run outside ECS, with no endpoint, is never superseded.
 * Each call is bounded by CHECK_TIMEOUT_MS, so a hung endpoint fails the
 * check rather than holding the lane.
 *
 * @param {Pick<import('@aws-sdk/client-ecs').ECSClient, 'send'>} client
 * @param {string | undefined} metadataUri ECS_CONTAINER_METADATA_URI_V4
 * @param {(url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>} fetcher
 * @returns {() => Promise<boolean>}
 */
export const ecsSuperseded = (client, metadataUri, fetcher) => {
  /** @type {{ family: string, revision: number } | undefined} */
  let own;
  return async () => {
    if (metadataUri === undefined || metadataUri === '') return false;
    if (own === undefined) {
      const answer = await fetcher(`${metadataUri}/task`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      if (!answer.ok) throw new Error(`the task metadata endpoint answered ${answer.status}`);
      const task = await answer.json();
      own = { family: String(task?.Family ?? ''), revision: Number(task?.Revision) };
      if (own.family === '' || !Number.isInteger(own.revision)) {
        const read = own;
        own = undefined;
        throw new Error(`the task metadata names no definition: ${JSON.stringify(read)}`);
      }
    }
    const { taskDefinition } = await client.send(
      new DescribeTaskDefinitionCommand({ taskDefinition: own.family }),
      { abortSignal: AbortSignal.timeout(CHECK_TIMEOUT_MS) },
    );
    const newest = taskDefinition?.revision;
    return typeof newest === 'number' && newest !== own.revision;
  };
};
