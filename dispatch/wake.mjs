/**
 * The wake at the login's reset. When the turn sets a pause whose reset it
 * could read (dispatch/login-pause.mjs), it asks EventBridge Scheduler for
 * one fire a couple of minutes after that reset, so stopped sessions are
 * continued then and not at the next hourly fire, which can come up to an
 * hour later.
 *
 * The schedule sends the receiver the hourly rule's payload
 * (`ScheduleRule`, infra/governor.cfn.yml), marked `wake`, so the wake is
 * an ordinary schedule fire: it finds the pause over, continues the
 * stopped sessions and sweeps. The mark gives the fire its own reason on
 * the lane, which deduplicates on content, so a wake a few minutes after
 * the hourly fire is not dropped as its copy (dispatch/webhook/route.mjs). It has one fixed name, so a later pause replaces it and there
 * is never a second, and Scheduler deletes it once it has fired. A wake
 * that cannot be set changes nothing else: the hourly fire still ends the
 * pause.
 */

import { ConflictException, CreateScheduleCommand, ResourceNotFoundException, UpdateScheduleCommand } from '@aws-sdk/client-scheduler';

/** The schedule's one name, which the task role's grant names too. */
export const WAKE_SCHEDULE = 'governor-wake';

/** How long after the reset the wake fires: past the minute the CLI rounds the reset to. */
export const WAKE_AFTER_MS = 2 * 60 * 1000;

/** The event the turn logs for the wake it set, or could not. */
export const LOGIN_WAKE = 'dispatch-login-wake';

/**
 * When the wake for a reset at `until` fires, in ms: two minutes on,
 * rounded up to the whole second Scheduler's `at()` takes.
 *
 * @param {number} until
 */
export const wakeAt = (until) => Math.ceil((until + WAKE_AFTER_MS) / 1000) * 1000;

/**
 * Whether Scheduler answered with `type`: by class, or by name where the
 * error came from another copy of the SDK.
 *
 * @param {unknown} error
 * @param {typeof ConflictException | typeof ResourceNotFoundException} type
 */
const answered = (error, type) => error instanceof type || /** @type {{ name?: unknown } | null} */ (error)?.name === type.name;

/**
 * @typedef {'created' | 'replaced'} WakeOutcome
 * @typedef {(at: number) => Promise<WakeOutcome>} Wake
 *   Sets the one wake to fire at `at`, in ms, replacing any earlier one.
 *   Throws where Scheduler refuses.
 */

/**
 * The wake through EventBridge Scheduler: creates the named schedule, or
 * updates it where it is already there. One that fired and deleted itself
 * between the two is created again.
 *
 * @param {Pick<import('@aws-sdk/client-scheduler').SchedulerClient, 'send'>} client
 * @param {{ target: string, role: string }} to `target`: the receiver's ARN. `role`: the role Scheduler invokes it as.
 * @returns {Wake}
 */
export const schedulerWake = (client, { target, role }) => async (at) => {
  const input = {
    Name: WAKE_SCHEDULE,
    ScheduleExpression: `at(${new Date(at).toISOString().slice(0, 19)})`,
    ScheduleExpressionTimezone: 'UTC',
    FlexibleTimeWindow: { Mode: /** @type {const} */ ('OFF') },
    ActionAfterCompletion: /** @type {const} */ ('DELETE'),
    Target: {
      Arn: target,
      RoleArn: role,
      Input: JSON.stringify({ kind: 'schedule', wake: true }),
      // As the hourly rule's: a retry past the lane's five-minute
      // deduplication window could queue a second fire.
      RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 300 },
    },
  };
  try {
    await client.send(new CreateScheduleCommand(input));
    return 'created';
  } catch (error) {
    if (!answered(error, ConflictException)) throw error;
  }
  try {
    await client.send(new UpdateScheduleCommand(input));
    return 'replaced';
  } catch (error) {
    if (!answered(error, ResourceNotFoundException)) throw error;
  }
  await client.send(new CreateScheduleCommand(input));
  return 'created';
};
