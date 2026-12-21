/**
 * The one-off move of governor's five secrets out of Secrets Manager and
 * into their SecureString parameters (scripts/move-secrets.mjs). The
 * operator runs it before the deploy that stops reading Secrets Manager.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { moveSecrets, parseArgs } from '../../scripts/move-secrets.mjs';

const HOOK = 'hook-secret-fake-0123456789';
const WEBHOOK = 'webhook-secret-fake-0123456789';
const APP = JSON.stringify({ appId: '12345', privateKey: '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----\n' });
const LOGIN = JSON.stringify({ credentials: '{"claudeAiOauth":{}}\n', account: null });
const PLACEHOLDER = JSON.stringify({ placeholder: 'abc123' });

const ALL = {
  'governor/claude-login': LOGIN,
  'governor/github-app': APP,
  'governor/session-log-writer': '0123456789abcdef0123456789abcdef',
  'governor/webhook-secret': WEBHOOK,
  'governor/hook-secret': HOOK,
};

/** A stand-in for the aws CLI over the secrets and the parameters each account holds. */
const account = (secrets: Record<string, string>, parameters: Record<string, string> = {}, deny: string[] = []) => {
  const calls: Array<{ argv: string[]; profile: string | undefined }> = [];
  const lines: string[] = [];
  const removed: string[] = [];
  const files = new Map<string, string>();
  return {
    calls, lines, removed, parameters,
    io: {
      aws: (argv: string[], profile: string | undefined) => {
        calls.push({ argv, profile });
        if (argv[0] === 'secretsmanager') {
          const id = argv[argv.indexOf('--secret-id') + 1]!;
          if (deny.includes(id)) return { status: 254, stdout: '', stderr: 'AccessDeniedException' };
          const value = secrets[id];
          if (value === undefined) return { status: 254, stdout: '', stderr: 'An error occurred (ResourceNotFoundException) when calling the GetSecretValue operation' };
          assert.deepEqual(argv.slice(argv.indexOf('--query')), ['--query', 'SecretString', '--output', 'json']);
          return { status: 0, stdout: `${JSON.stringify(value)}\n`, stderr: '' };
        }
        assert.deepEqual(argv.slice(0, 2), ['ssm', 'put-parameter']);
        const name = argv[argv.indexOf('--name') + 1]!;
        const file = argv[argv.indexOf('--value') + 1]!.replace(/^file:\/\//, '');
        assert.equal(argv[argv.indexOf('--type') + 1], 'SecureString');
        assert.equal(argv[argv.indexOf('--tier') + 1], 'Intelligent-Tiering');
        if (deny.includes(name)) return { status: 254, stdout: '', stderr: 'AccessDeniedException' };
        if (name in parameters && !argv.includes('--overwrite')) return { status: 254, stdout: '', stderr: 'An error occurred (ParameterAlreadyExists) when calling the PutParameter operation' };
        parameters[name] = files.get(file)!;
        return { status: 0, stdout: '', stderr: '' };
      },
      writeTemp: (text: string) => { const path = `/tmp/move-${files.size}`; files.set(path, text); return path; },
      remove: (path: string) => { removed.push(path); },
      log: (line: string) => { lines.push(line); },
    },
  };
};

describe('move-secrets', () => {
  test('copies each secret\'s value, character for character, into the parameter of the same name', async () => {
    const a = account(ALL);
    await moveSecrets(parseArgs([]), a.io);
    assert.deepEqual(a.parameters, {
      '/governor/claude-login': LOGIN,
      '/governor/github-app': APP,
      '/governor/session-log-writer': ALL['governor/session-log-writer'],
      '/governor/webhook-secret': WEBHOOK,
      '/governor/hook-secret': HOOK,
    });
  });

  // A new hook secret would break every served repo's hook keys, and a new
  // webhook key every delivery until the deploy points the App at it.
  test('never replaces a value a parameter already holds', async () => {
    const a = account(ALL, {
      '/governor/hook-secret': 'kept-hook', '/governor/webhook-secret': 'kept-webhook',
      '/governor/github-app': 'kept-app', '/governor/session-log-writer': 'kept-writer', '/governor/claude-login': 'stale-login',
    });
    await moveSecrets(parseArgs([]), a.io);
    assert.equal(a.parameters['/governor/hook-secret'], 'kept-hook');
    assert.equal(a.parameters['/governor/webhook-secret'], 'kept-webhook');
    assert.equal(a.parameters['/governor/github-app'], 'kept-app');
    assert.equal(a.parameters['/governor/session-log-writer'], 'kept-writer');
    assert.equal(a.parameters['/governor/claude-login'], 'stale-login');
    assert.ok(a.lines.some((l) => l === '/governor/hook-secret already holds a value, which was left as it is.'), a.lines.join('\n'));
  });

  // Until the deploy, the task still refreshes the login in Secrets Manager,
  // and a refresh ends the login before it. So the secret holds the live
  // one, and the operator copies it again just before the deploy. After
  // the deploy the parameter holds the live one, so the copy is never the
  // default: it would put a dead login over a live one.
  test('copies the login over the parameter\'s only when told to, and then nothing else', async () => {
    const a = account(ALL, { '/governor/claude-login': 'stale-login', '/governor/hook-secret': 'kept-hook' });
    await moveSecrets(parseArgs(['--login-again']), a.io);
    assert.equal(a.parameters['/governor/claude-login'], LOGIN);
    assert.equal(a.parameters['/governor/hook-secret'], 'kept-hook');
    assert.deepEqual(a.calls.filter((c) => c.argv.includes('--overwrite')).map((c) => c.argv[c.argv.indexOf('--name') + 1]), ['/governor/claude-login']);
  });

  test('a run that leaves the login says how to copy it again, and when not to', async () => {
    const a = account(ALL, { '/governor/claude-login': 'stale-login' });
    await moveSecrets(parseArgs([]), a.io);
    assert.ok(a.lines.some((l) => /--login-again/.test(l) && /before the deploy/.test(l) && /never after/.test(l)), a.lines.join('\n'));
  });

  // The bootstrap stack made each of its secrets holding {"placeholder": …},
  // which nothing read as a value.
  test('skips a secret the operator never wrote, and one that does not exist', async () => {
    const { 'governor/hook-secret': _gone, ...rest } = ALL;
    const a = account({ ...rest, 'governor/session-log-writer': PLACEHOLDER });
    await moveSecrets(parseArgs([]), a.io);
    assert.deepEqual(Object.keys(a.parameters).sort(), ['/governor/claude-login', '/governor/github-app', '/governor/webhook-secret']);
    assert.ok(a.lines.some((l) => /governor\/session-log-writer holds only the placeholder/.test(l)), a.lines.join('\n'));
    assert.ok(a.lines.some((l) => /Secrets Manager holds no governor\/hook-secret/.test(l)), a.lines.join('\n'));
  });

  test('shows no value, hands each to the aws CLI in a file, and removes every file', async () => {
    const a = account(ALL);
    await moveSecrets(parseArgs(['--profile', 'admin']), a.io);
    const shown = [...a.lines, ...a.calls.flatMap((c) => c.argv)].join('\n');
    for (const value of [HOOK, WEBHOOK, 'MIIfake', 'claudeAiOauth', ALL['governor/session-log-writer']]) {
      assert.ok(!shown.includes(value), `${value} was shown or passed as an argument`);
    }
    assert.equal(a.removed.length, 5);
    assert.ok(a.calls.every((c) => c.profile === 'admin'));
  });

  test('a read or a write that is refused fails the run, and the file is still removed', async () => {
    const read = account(ALL, {}, ['governor/hook-secret']);
    await assert.rejects(moveSecrets(parseArgs([]), read.io), /governor\/hook-secret.*AccessDeniedException/);
    const write = account(ALL, {}, ['/governor/claude-login']);
    await assert.rejects(moveSecrets(parseArgs([]), write.io), /put-parameter \/governor\/claude-login failed: AccessDeniedException/);
    assert.equal(write.removed.length, 1);
  });

  test('takes --profile and --login-again, and nothing else', () => {
    assert.deepEqual(parseArgs(['--profile', 'admin']), { profile: 'admin', loginAgain: false });
    assert.deepEqual(parseArgs(['--login-again']), { loginAgain: true });
    assert.deepEqual(parseArgs([]), { loginAgain: false });
    assert.throws(() => parseArgs(['--secret', 'x']));
  });
});
