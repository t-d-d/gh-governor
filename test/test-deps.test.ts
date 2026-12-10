/**
 * The turn tests' deps types refuse a fake under a group or name the turn
 * does not take. Each `@ts-expect-error` below fails `npm run types` if the
 * type stops refusing it, so these checks run under tsc, not node.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Deps } from '../dispatch/turn.mjs';
import type { PathDeps, TestDeps } from './helpers/test-deps.ts';

/** True when A and B name the same members, false when either names one the other lacks. */
type SameNames<A, B> = [keyof A] extends [keyof B] ? ([keyof B] extends [keyof A] ? true : false) : false;

const group = { sessions: null, archive: null, routines: null, uuid: null };

describe('test deps: a misplaced fake fails tsc', () => {
  test('PathDeps refuses a member under the wrong group, and an unknown group', () => {
    const misplaced: PathDeps = {
      github: {},
      anthropic: {},
      parameters: {},
      // @ts-expect-error enqueue belongs under lane, not cli
      cli: { enqueue: async () => 'm-1' },
      state: {}, lane: {}, task: {}, time: {}, limits: {}, log: () => {},
    };
    const unknown: PathDeps = {
      github: {}, anthropic: {}, parameters: {}, cli: {}, state: {}, lane: {}, task: {}, time: {}, limits: {}, log: () => {},
      // @ts-expect-error the turn takes no group named clis
      clis: {},
    };
    assert.ok(misplaced && unknown);
  });

  test('TestDeps refuses a misspelt member', () => {
    const misspelt: TestDeps = {
      github: { owners: [], installations: null, repo: () => ({ token: async () => 't', reader: async () => null, configFile: async () => null }) },
      // @ts-expect-error the anthropic group has sessions, not session
      anthropic: { ...group, session: null },
      parameters: {},
      cli: { workspace: null, secret: null, launch: null, message: null, probe: null },
      state: { table: null, hooks: null },
      lane: {}, task: {},
      time: { now: null, sleep: null, launchTimeoutMs: 1, messageTimeoutMs: 1 },
      limits: { cap: 1, messageCeiling: 1 },
      log: null,
    };
    assert.ok(misspelt);
  });

  test('TestDeps names the same groups and members as the turn\'s Deps', () => {
    // A member the turn adds, renames or drops turns one of these to false, which fails tsc.
    const groups: SameNames<Deps, TestDeps> = true;
    const members: { [Group in Exclude<keyof Deps, 'log'>]: SameNames<Deps[Group], TestDeps[Group]> } = {
      github: true, anthropic: true, parameters: true, cli: true, state: true, lane: true, task: true, time: true, limits: true,
    };
    assert.ok(groups && Object.values(members).every(Boolean));
  });
});
