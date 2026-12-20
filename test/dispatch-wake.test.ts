/**
 * The wake at the login's reset (dispatch/wake.mjs): one EventBridge
 * Scheduler schedule, under one fixed name, that sends the receiver the
 * hourly fire's payload a couple of minutes after the reset, and deletes
 * itself once it has fired.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ConflictException, ResourceNotFoundException } from '@aws-sdk/client-scheduler';
import { WAKE_AFTER_MS, WAKE_SCHEDULE, schedulerWake, wakeAt } from '../dispatch/wake.mjs';

const TARGET = 'arn:aws:lambda:us-east-1:123456789012:function:governor-webhook';
const ROLE = 'arn:aws:iam::123456789012:role/governor-WakeRole-FAKE';

type Sent = { command: string; input: Record<string, unknown> };

/** A Scheduler client that answers each command from `answers`, in order, and records what it was sent. */
const fakeClient = (answers: Array<Error | null> = []) => {
  const sent: Sent[] = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ command: command.constructor.name, input: command.input });
      const answer = answers.shift() ?? null;
      if (answer !== null) throw answer;
      return {};
    },
  };
  return { client, sent };
};

const conflict = () => new ConflictException({ message: 'Schedule already exists', Message: 'Schedule already exists', $metadata: {} });
const missing = () => new ResourceNotFoundException({ message: 'Schedule does not exist', Message: 'Schedule does not exist', $metadata: {} });

describe('wakeAt', () => {
  test('is a couple of minutes after the reset, on a whole second', () => {
    assert.equal(WAKE_AFTER_MS, 2 * 60 * 1000);
    assert.equal(wakeAt(Date.parse('2026-12-19T22:40:00Z')), Date.parse('2026-12-19T22:42:00Z'));
    assert.equal(wakeAt(Date.parse('2026-12-19T22:40:00.250Z')), Date.parse('2026-12-19T22:42:01Z'));
  });
});

describe('schedulerWake', () => {
  test('creates the one named schedule at the time, sending the receiver the hourly fire\'s kind, marked as the wake, and deleted once fired', async () => {
    const { client, sent } = fakeClient();
    const outcome = await schedulerWake(client as never, { target: TARGET, role: ROLE })(Date.parse('2026-12-19T22:42:00Z'));
    assert.equal(outcome, 'created');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.command, 'CreateScheduleCommand');
    const input = sent[0]!.input as Record<string, any>;
    assert.equal(input.Name, WAKE_SCHEDULE);
    assert.equal(WAKE_SCHEDULE, 'governor-wake');
    assert.equal(input.ScheduleExpression, 'at(2026-12-19T22:42:00)');
    assert.equal(input.ScheduleExpressionTimezone, 'UTC');
    assert.deepEqual(input.FlexibleTimeWindow, { Mode: 'OFF' });
    assert.equal(input.ActionAfterCompletion, 'DELETE');
    assert.equal(input.Target.Arn, TARGET);
    assert.equal(input.Target.RoleArn, ROLE);
    assert.deepEqual(JSON.parse(input.Target.Input), { kind: 'schedule', wake: true });
    // As the hourly rule's: a retry past the lane's five-minute deduplication
    // window could queue a second fire, and a wake hours late is no wake.
    assert.deepEqual(input.Target.RetryPolicy, { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 300 });
  });

  test('replaces the schedule where one by that name is already there, so there is never a second', async () => {
    const { client, sent } = fakeClient([conflict()]);
    const outcome = await schedulerWake(client as never, { target: TARGET, role: ROLE })(Date.parse('2026-12-19T23:12:00Z'));
    assert.equal(outcome, 'replaced');
    assert.deepEqual(sent.map((s) => s.command), ['CreateScheduleCommand', 'UpdateScheduleCommand']);
    assert.deepEqual(sent[1]!.input, sent[0]!.input, 'the update sets the whole schedule, as the create would have');
    assert.equal(sent[1]!.input.ScheduleExpression, 'at(2026-12-19T23:12:00)');
  });

  test('creates it again where the one it would replace fired and deleted itself in between', async () => {
    const { client, sent } = fakeClient([conflict(), missing()]);
    const outcome = await schedulerWake(client as never, { target: TARGET, role: ROLE })(Date.parse('2026-12-19T23:12:00Z'));
    assert.equal(outcome, 'created');
    assert.deepEqual(sent.map((s) => s.command), ['CreateScheduleCommand', 'UpdateScheduleCommand', 'CreateScheduleCommand']);
  });

  test('any other refusal throws, for the turn to log', async () => {
    const { client } = fakeClient([new Error('AccessDeniedException: not authorized to perform scheduler:CreateSchedule')]);
    await assert.rejects(schedulerWake(client as never, { target: TARGET, role: ROLE })(Date.parse('2026-12-19T22:42:00Z')), /AccessDenied/);
  });
});
