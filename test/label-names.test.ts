/**
 * Label names match in any case, as GitHub matches them
 * (dispatch/webhook/label-names.mjs). Every place governor reads a ready,
 * claim or waiver label asks here.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { carriedName, carries, carriesAny, sameLabel } from '../dispatch/webhook/label-names.mjs';

describe('label names', () => {
  test('two names in different cases are one label', () => {
    assert.equal(sameLabel('mode: afk', 'MODE: AFK'), true);
    assert.equal(sameLabel('mode: afk', 'mode: hitl'), false);
  });

  test('the name a ticket carries is found in any case, and is given as the ticket carries it', () => {
    assert.equal(carriedName(['bug', 'MODE: AFK'], 'mode: afk'), 'MODE: AFK');
    assert.equal(carriedName(['bug'], 'mode: afk'), undefined);
    assert.equal(carriedName(undefined, 'mode: afk'), undefined);
  });

  test('a ticket carries a label in any case, and carries no empty name', () => {
    assert.equal(carries(['Workflow: Under Development'], 'workflow: under development'), true);
    assert.equal(carries(['claimed'], ''), false);
    assert.equal(carries([''], ''), false);
  });

  test('a ticket carries any of several names in any case', () => {
    assert.equal(carriesAny(['Mode: Human'], ['mode: hitl', 'mode: human']), true);
    assert.equal(carriesAny(['mode: afk'], ['mode: hitl', 'mode: human']), false);
    assert.equal(carriesAny(['mode: afk'], []), false);
  });
});
