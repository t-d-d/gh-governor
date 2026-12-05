/**
 * `turnLogin` (dispatch/turn-login.mjs) owns the claude.ai login for one
 * turn: it restores the stored login once, says when it lacks its ids or
 * its refresh is close to expiry, hands out the access token with at most
 * one refresh a turn, and stores a login a CLI child refreshed as soon as
 * that child exits. No handler or planner stores the login.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { storedLogin } from '../scripts/lib/claude-login.mjs';
import { TokenRefused, turnLogin } from '../dispatch/turn-login.mjs';

const NOW = Date.parse('2026-09-25T12:00:00Z');
const LOGIN = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'sk-ant-oat01-a',
    refreshToken: 'sk-ant-ort01-r',
    expiresAt: NOW + 3_600_000,
    refreshTokenExpiresAt: NOW + 30 * 86_400_000,
    scopes: ['user:profile', 'user:inference', 'user:sessions:claude_code'],
  },
});
const EXPIRED = LOGIN.replace(String(NOW + 3_600_000), String(NOW - 1));
const REFRESHED = LOGIN.replace('sk-ant-oat01-a', 'sk-ant-oat01-b').replace('sk-ant-ort01-r', 'sk-ant-ort01-s');
const DEAD = LOGIN.replace('"refreshToken":"sk-ant-ort01-r"', '"refreshToken":""');
const ACCOUNT = { accountUuid: 'acc-1', organizationUuid: 'org-1' };

type Over = { stored?: string; refreshLogin?: () => Promise<{ status: number; output: string }>; put?: (text: string) => Promise<void>; timeoutMs?: number };

const harness = (over: Over = {}) => {
  let secret = over.stored ?? storedLogin(LOGIN, ACCOUNT);
  let disk: string | null = null;
  const calls: string[] = [];
  const puts: string[] = [];
  const logged: Array<Record<string, unknown>> = [];
  const login = turnLogin({
    secret: {
      get: async () => { calls.push('secret.get'); return secret; },
      put: over.put ?? (async (text: string) => { calls.push('secret.put'); puts.push(text); secret = text; }),
    },
    workspace: {
      writeLogin: (text: string) => { calls.push('writeLogin'); disk = text; },
      readLogin: () => disk,
      useAccount: () => { calls.push('useAccount'); },
    },
    refreshLogin: over.refreshLogin ?? (async () => { calls.push('refresh'); disk = REFRESHED; return { status: 0, output: 'OK' }; }),
    now: () => NOW,
    log: (event: string, context: Record<string, unknown> = {}) => { logged.push({ event, ...context }); },
    ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }),
  });
  return { login, calls, puts, logged, setDisk: (text: string | null) => { disk = text; }, disk: () => disk };
};

describe('turnLogin — restore', () => {
  test('restores the stored login once a turn, however often it is asked', async () => {
    const h = harness();
    await h.login.restore();
    await h.login.restore();
    assert.deepEqual(h.calls, ['secret.get', 'writeLogin', 'useAccount']);
    assert.equal(h.disk(), LOGIN);
  });

  test('names the restored login\'s organization, or none for a login stored without its ids', async () => {
    assert.equal(await harness().login.organization(), 'org-1');
    assert.equal(await harness({ stored: LOGIN }).login.organization(), null);
  });

  test('refuses a secret that is not a login', async () => {
    const h = harness({ stored: JSON.stringify({ claudeAiOauth: { accessToken: 'x', scopes: ['user:inference'] } }) });
    await assert.rejects(h.login.restore(), /the stored login is not a login/);
    assert.equal(h.disk(), null);
  });

  test('warns once of a login with no ids and of a refresh close to expiry', async () => {
    const soon = LOGIN.replace(String(NOW + 30 * 86_400_000), String(NOW + 86_400_000));
    const h = harness({ stored: soon });
    await h.login.restore();
    await h.login.restore();
    assert.deepEqual(h.logged.map((l) => l.event), ['dispatch-login-lacks-ids', 'dispatch-login-expiring']);
  });
});

describe('turnLogin — the token', () => {
  test('an unexpired token runs no refresh', async () => {
    const h = harness();
    assert.equal(await h.login.token('read'), 'sk-ant-oat01-a');
    assert.ok(!h.calls.includes('refresh'));
  });

  test('an expired token is refreshed once a turn, and the refresh stored before the token is handed out', async () => {
    const h = harness({ stored: storedLogin(EXPIRED, ACCOUNT) });
    const tokens = await Promise.all([h.login.token('a'), h.login.token('b')]);
    assert.deepEqual(tokens, ['sk-ant-oat01-b', 'sk-ant-oat01-b']);
    assert.equal(await h.login.token('c'), 'sk-ant-oat01-b');
    assert.equal(h.calls.filter((c) => c === 'refresh').length, 1);
    assert.deepEqual(h.puts, [storedLogin(REFRESHED, ACCOUNT)]);
  });

  test('a refresh that leaves the token expired is not run again, and every ask says what it was for', async () => {
    const h = harness({ stored: storedLogin(EXPIRED, ACCOUNT), refreshLogin: async () => { h.calls.push('refresh'); return { status: 1, output: 'invalid_grant' }; } });
    await assert.rejects(h.login.token('list the environments'), /cannot list the environments: .*the CLI call that refreshes it did not/);
    await assert.rejects(h.login.token('read a session'), /cannot read a session/);
    assert.equal(h.calls.filter((c) => c === 'refresh').length, 1);
  });

  test('a login the CLI marked dead refuses the token with its own reason, and runs no refresh', async () => {
    const h = harness();
    await h.login.restore();
    h.setDisk(DEAD);
    await assert.rejects(h.login.token('list the environments'), (error: Error) => {
      assert.match(error.message, /^cannot list the environments: no login: /);
      assert.doesNotMatch(error.message, /expired/);
      return true;
    });
    assert.ok(!h.calls.includes('refresh'));
  });

  test('no login on disk refuses the token with its own reason, and runs no refresh', async () => {
    const h = harness();
    await h.login.restore();
    h.setDisk(null);
    await assert.rejects(h.login.token('sweep the sessions'), /cannot sweep the sessions: no login; re-mint: /);
    assert.ok(!h.calls.includes('refresh'));
  });

  test('a dead or missing login throws TokenRefused, the error the turn reads as a refused ask and goes on past', async () => {
    for (const disk of [DEAD, null]) {
      const h = harness();
      await h.login.restore();
      h.setDisk(disk);
      await assert.rejects(h.login.token('read'), TokenRefused);
    }
  });

  test('a refresh that leaves the login dead refuses the token with that reason, not as an expired token', async () => {
    const h = harness({ stored: storedLogin(EXPIRED, ACCOUNT), refreshLogin: async () => { h.calls.push('refresh'); h.setDisk(DEAD); return { status: 1, output: 'invalid_grant' }; } });
    await assert.rejects(h.login.token('read'), /cannot read: no login: /);
    assert.equal(h.calls.filter((c) => c === 'refresh').length, 1);
  });

  test('a refresh that throws or hangs is logged, and its login still stored where the CLI refreshed it', async () => {
    const h = harness({ stored: storedLogin(EXPIRED, ACCOUNT), timeoutMs: 10, refreshLogin: () => { h.setDisk(REFRESHED); return new Promise<never>(() => {}); } });
    assert.equal(await h.login.token('read'), 'sk-ant-oat01-b');
    assert.ok(h.logged.some((l) => l.event === 'dispatch-login-refresh' && l.level === 'error'), JSON.stringify(h.logged));
    assert.deepEqual(h.puts, [storedLogin(REFRESHED, ACCOUNT)]);
  });

  test('a refreshed login the secret refuses fails every ask, so nothing runs under the login it rotated out', async () => {
    const h = harness({ stored: storedLogin(EXPIRED, ACCOUNT), put: async () => { throw new Error('PutSecretValue: 500'); } });
    await assert.rejects(h.login.token('a'), /PutSecretValue: 500/);
    await assert.rejects(h.login.token('b'), /PutSecretValue: 500/);
    assert.equal(h.disk(), REFRESHED);
  });
});

describe('turnLogin — the store-back after each CLI child', () => {
  test('a login a child refreshed is stored as the child exits, once', async () => {
    const h = harness();
    await h.login.restore();
    const child = h.login.after(async (n: number) => { h.setDisk(REFRESHED); return n + 1; });
    assert.equal(await child(1), 2);
    assert.deepEqual(h.puts, [storedLogin(REFRESHED, ACCOUNT)]);
    await child(2);
    await h.login.store();
    assert.equal(h.puts.length, 1, 'a login already stored is not stored again');
  });

  test('a child that throws still has its refresh stored, and its error passes through', async () => {
    const h = harness();
    await h.login.restore();
    const child = h.login.after(async () => { h.setDisk(REFRESHED); throw new Error('claude died'); });
    await assert.rejects(child(), /claude died/);
    assert.deepEqual(h.puts, [storedLogin(REFRESHED, ACCOUNT)]);
  });

  test('a store-back the secret refuses after a child is logged, not thrown over the child\'s answer, and the next store tries again', async () => {
    let refuse = true;
    const puts: string[] = [];
    const h = harness({ put: async (text: string) => { if (refuse) throw new Error('PutSecretValue: 500'); puts.push(text); } });
    await h.login.restore();
    const child = h.login.after(async () => { h.setDisk(REFRESHED); return 'answer'; });
    assert.equal(await child(), 'answer');
    assert.ok(h.logged.some((l) => l.event === 'dispatch-login-unstored' && l.level === 'error'), JSON.stringify(h.logged));
    refuse = false;
    await h.login.store();
    assert.deepEqual(puts, [storedLogin(REFRESHED, ACCOUNT)]);
  });

  test('a login the CLI marked dead is not stored, and is logged', async () => {
    const h = harness();
    await h.login.restore();
    h.setDisk(DEAD);
    await h.login.store();
    assert.deepEqual(h.puts, []);
    assert.ok(h.logged.some((l) => l.event === 'dispatch-login-dead'));
  });

  test('a dead login is logged once, however many children exit after it', async () => {
    const h = harness();
    await h.login.restore();
    h.setDisk(DEAD);
    const child = h.login.after(async () => 'answer');
    await child();
    await child();
    await h.login.store();
    assert.equal(h.logged.filter((l) => l.event === 'dispatch-login-dead').length, 1, JSON.stringify(h.logged));
  });

  test('before the restore there is nothing to store', async () => {
    const h = harness();
    await h.login.store();
    assert.deepEqual(h.calls, []);
  });
});

describe('only the turn\'s login stores the login', () => {
  test('no handler or planner stores the login or reports storing it', () => {
    const dir = 'dispatch';
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
      const text = readFileSync(join(dir, file), 'utf8');
      assert.doesNotMatch(text, /storeLogin|loginStored|storeIfRefreshed/, `${file} stores the login itself`);
      if (file !== 'turn-login.mjs') assert.doesNotMatch(text, /storedLogin\(/, `${file} writes a login to the secret`);
    }
  });
});
