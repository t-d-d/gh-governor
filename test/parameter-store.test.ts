/**
 * Where governor keeps its five secrets: SecureString parameters under
 * `/governor/` (scripts/lib/parameter-store.mjs), which the scripts reach
 * through the aws CLI and the task through the SDK
 * (dispatch/parameter-store.mjs). No stack creates them, since
 * CloudFormation writes only a String, which stores its value unencrypted.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PARAMETERS, getArgv, putArgv, reachArgv } from '../scripts/lib/parameter-store.mjs';
import { parameterStore } from '../dispatch/parameter-store.mjs';

/** A login under a standard parameter's 4 KB, and one over it. */
const SMALL = JSON.stringify({ login: 'x'.repeat(1000) });
const LARGE = JSON.stringify({ login: 'x'.repeat(5000) });

describe('the parameters', () => {
  test('are the five secrets, each under /governor/', () => {
    assert.deepEqual(PARAMETERS, {
      'claude-login': '/governor/claude-login',
      'github-app': '/governor/github-app',
      'session-log-writer': '/governor/session-log-writer',
      'webhook-secret': '/governor/webhook-secret',
      'hook-secret': '/governor/hook-secret',
    });
  });
});

describe('the aws CLI calls the scripts make', () => {
  test('a read decrypts the value and prints it alone', () => {
    assert.deepEqual(getArgv('/governor/hook-secret'), [
      'ssm', 'get-parameter', '--name', '/governor/hook-secret', '--with-decryption', '--query', 'Parameter.Value', '--output', 'text',
    ]);
  });

  test('a reach check reads the name and never the value', () => {
    const argv = reachArgv('/governor/claude-login');
    assert.deepEqual(argv, ['ssm', 'get-parameter', '--name', '/governor/claude-login', '--query', 'Parameter.Name', '--output', 'text']);
    assert.ok(!argv.includes('--with-decryption'));
  });

  // AWS picks the tier from the value's size under Intelligent-Tiering: a
  // standard parameter up to 4 KB, an advanced one above it. A standard
  // tier would refuse a larger login, and an explicit one cannot be chosen
  // twice: an advanced parameter never goes back to standard.
  test('a write is a SecureString from a file, and AWS picks the tier by the value\'s size', () => {
    const argv = putArgv('/governor/claude-login', '/tmp/login.json', { overwrite: true });
    assert.deepEqual(argv, [
      'ssm', 'put-parameter', '--name', '/governor/claude-login', '--type', 'SecureString', '--tier', 'Intelligent-Tiering',
      '--value', 'file:///tmp/login.json', '--overwrite',
    ]);
  });

  test('a write that must not replace a value carries no --overwrite', () => {
    assert.ok(!putArgv('/governor/hook-secret', '/tmp/v', { overwrite: false }).includes('--overwrite'));
  });
});

describe('the task\'s reads and its write of the login', () => {
  /** A client that records each command and answers from `values`. */
  const client = (values: Record<string, string>) => {
    const sent: Array<{ command: string; input: Record<string, unknown> }> = [];
    return {
      sent,
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ command: command.constructor.name, input: command.input });
        if (command.constructor.name === 'PutParameterCommand') return {};
        const value = values[String(command.input.Name)];
        if (value === undefined) throw Object.assign(new Error('not found'), { name: 'ParameterNotFound' });
        return { Parameter: { Value: value } };
      },
    };
  };

  test('a read decrypts the named parameter', async () => {
    const c = client({ '/governor/github-app': '{"appId":"1"}' });
    assert.equal(await parameterStore(c as never).get('/governor/github-app'), '{"appId":"1"}');
    assert.deepEqual(c.sent, [{ command: 'GetParameterCommand', input: { Name: '/governor/github-app', WithDecryption: true } }]);
  });

  test('a parameter that is not there fails a read, by name', async () => {
    await assert.rejects(parameterStore(client({}) as never).get('/governor/claude-login'), /\/governor\/claude-login/);
  });

  // The drop-box writer is optional: the turn reads none as no writer and
  // ships nothing.
  test('an optional read answers empty for a parameter that is not there, and fails on any other error', async () => {
    assert.equal(await parameterStore(client({}) as never).getOptional('/governor/session-log-writer'), '');
    const denied = { send: async () => { throw Object.assign(new Error('no'), { name: 'AccessDeniedException' }); } };
    await assert.rejects(parameterStore(denied as never).getOptional('/governor/session-log-writer'), /no/);
  });

  test('the login goes back as a SecureString over the old one, at the tier AWS picks by its size', async () => {
    for (const login of [SMALL, LARGE]) {
      const c = client({});
      await parameterStore(c as never).putLogin('/governor/claude-login', login);
      assert.deepEqual(c.sent, [{
        command: 'PutParameterCommand',
        input: { Name: '/governor/claude-login', Value: login, Type: 'SecureString', Overwrite: true, Tier: 'Intelligent-Tiering' },
      }]);
    }
  });
});
