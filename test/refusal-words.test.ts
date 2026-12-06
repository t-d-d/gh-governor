/**
 * A send the backend refuses as archived, or keeps for the owner's trusted
 * devices, counts as a refusal either way. The log says which: a session
 * kept for trusted devices is still running, and a line calling it archived
 * sends the reader to the sessions list for nothing.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { refusedAs } from '../dispatch/deliveries.mjs';
import { outcomeOf } from '../dispatch/told.mjs';
import { ownerOutcome } from '../dispatch/unblocked.mjs';
import { messageFaults } from '../dispatch/message-fire.mjs';

const refused = (over: Record<string, unknown> = {}) => ({ ok: false, answered: true, refused: true, sessionUrl: null, error: 'cloud session session_01OLD is archived and cannot accept new messages', fallback: null, skipped: null, relinked: null, ...over });
const kept = () => refused({ kept: true, error: 'elevated session requires a trusted device (HTTP 403)' });

describe('the words for a refused send', () => {
  test('an archived refusal reads archived, and a trusted-device one reads kept for trusted devices', () => {
    assert.equal(refusedAs(refused()), 'archived');
    assert.equal(refusedAs(kept()), 'kept for trusted devices');
  });

  test('a told send logs which refusal it was', () => {
    assert.equal(outcomeOf(refused() as never), 'its session is archived');
    assert.equal(outcomeOf(kept() as never), 'its session is kept for trusted devices');
  });

  test('a not-ready ticket\'s owner logs which refusal it was', () => {
    assert.equal(ownerOutcome(refused(), 'none was tried'), 'its owner is archived, and none was tried');
    assert.equal(ownerOutcome(kept(), 'none was tried'), 'its owner is kept for trusted devices, and none was tried');
    assert.equal(ownerOutcome({ ...kept(), fallback: { outcome: 'dispatched' } }, ''), 'its owner is kept for trusted devices; the spec session: dispatched');
    assert.equal(ownerOutcome({ ...refused(), fallback: { outcome: 'dispatched' } }, ''), 'its owner is archived; the spec session: dispatched');
  });

  test('a by-hand message refused with nothing else tried faults with which refusal it was', () => {
    assert.deepEqual(messageFaults({ ...refused(), archived: true }), [{ reason: 'the session is archived, and nothing else was tried', quiet: true }]);
    assert.deepEqual(messageFaults({ ...kept(), archived: true }), [{ reason: 'the session is kept for trusted devices, and nothing else was tried', quiet: true }]);
  });
});
