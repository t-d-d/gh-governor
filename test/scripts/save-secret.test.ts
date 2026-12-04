/**
 * The operator's write of the App key, the drop-box writer, the webhook key
 * and the hook secret into their SecureString parameters
 * (scripts/save-secret.mjs).
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SECRETS, parseArgs, saveSecret } from '../../scripts/save-secret.mjs';

const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIfake\n-----END RSA PRIVATE KEY-----\n';
/** A writer of the shape the turn ships under (dispatch/turn.mjs, `transcript`). */
const WRITER = '0123456789abcdef0123456789abcdef';

/** Records every call; the put answers with `status` and `stderr`. */
const deps = (files: Record<string, string>, status = 0, stderr = 'AccessDenied') => {
  const puts: Array<{ secretId: string; text: string; profile: string | undefined }> = [];
  const argvs: string[][] = [];
  const removed: string[] = [];
  let written = '';
  return {
    puts,
    argvs,
    removed,
    get written() { return written; },
    io: {
      readFile: (path: string) => {
        const text = files[path];
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return text;
      },
      writeTemp: (text: string) => { written = text; return '/tmp/secret-1.json'; },
      remove: (path: string) => { removed.push(path); },
      random: (bytes: number) => Buffer.alloc(bytes, 0xab),
      aws: (argv: string[], profile: string | undefined) => {
        argvs.push(argv);
        assert.deepEqual(argv.slice(0, 2), ['ssm', 'put-parameter']);
        assert.equal(argv[argv.indexOf('--value') + 1], 'file:///tmp/secret-1.json');
        puts.push({ secretId: argv[argv.indexOf('--name') + 1]!, text: written, profile });
        return { status, stderr: status === 0 ? '' : stderr };
      },
      log: () => {},
    },
  };
};

describe('save-secret', () => {
  test('names the four parameters it writes, each under /governor/', () => {
    assert.deepEqual(SECRETS, {
      'github-app': '/governor/github-app',
      'session-log-writer': '/governor/session-log-writer',
      'webhook-secret': '/governor/webhook-secret',
      'hook-secret': '/governor/hook-secret',
    });
  });

  test('each write is a SecureString, and a value from a file replaces the one before it', () => {
    const d = deps({ 'writer.txt': WRITER });
    saveSecret(parseArgs(['session-log-writer', '--file', 'writer.txt']), d.io);
    const argv = d.argvs[0]!;
    assert.equal(argv[argv.indexOf('--type') + 1], 'SecureString');
    assert.ok(argv.includes('--overwrite'), 'a second run must rotate the value');
  });

  // CloudFormation generated these two until no stack could. The script
  // makes each once: a second hook secret would break every hook's key.
  describe('the webhook key and the hook secret', () => {
    test('the script makes the value, 48 characters no shell or header needs quoted, and never shows it', () => {
      for (const kind of ['webhook-secret', 'hook-secret']) {
        const lines: string[] = [];
        const d = deps({});
        saveSecret(parseArgs([kind, '--profile', 'admin']), { ...d.io, log: (line: string) => lines.push(line) });
        assert.deepEqual(d.puts.map((p) => [p.secretId, p.profile]), [[`/governor/${kind}`, 'admin']]);
        assert.match(d.written, /^[A-Za-z0-9_-]{48}$/);
        assert.ok(lines.every((line) => !line.includes(d.written)), 'the value was logged');
        assert.deepEqual(d.removed, ['/tmp/secret-1.json']);
      }
    });

    test('two runs make two values', () => {
      const made = [1, 2].map((fill) => {
        const d = deps({});
        saveSecret(parseArgs(['hook-secret']), { ...d.io, random: (bytes: number) => Buffer.alloc(bytes, fill) });
        return d.written;
      });
      assert.notEqual(made[0], made[1]);
    });

    test('the write never replaces a value: a parameter that exists is left, and the run says so and passes', () => {
      const lines: string[] = [];
      const d = deps({}, 254, 'An error occurred (ParameterAlreadyExists) when calling the PutParameter operation');
      saveSecret(parseArgs(['hook-secret']), { ...d.io, log: (line: string) => lines.push(line) });
      assert.ok(!d.argvs[0]!.includes('--overwrite'));
      assert.deepEqual(lines, ['/governor/hook-secret already holds a value, which was left as it is.']);
      assert.deepEqual(d.removed, ['/tmp/secret-1.json']);
    });

    test('any other refusal fails the run', () => {
      const d = deps({}, 254, 'AccessDeniedException');
      assert.throws(() => saveSecret(parseArgs(['webhook-secret']), d.io), /put-parameter \/governor\/webhook-secret failed: AccessDeniedException/);
    });

    test('a file or an App ID is refused: the value is not the operator\'s to give', () => {
      assert.throws(() => parseArgs(['hook-secret', '--file', 'x']), /takes no --file/);
      assert.throws(() => parseArgs(['webhook-secret', '--app-id', '1']), /takes no --file/);
    });
  });

  test('the App key is stored as the JSON the task reads, its id beside it', () => {
    const d = deps({ 'app.pem': PEM });
    saveSecret(parseArgs(['github-app', '--app-id', '12345', '--file', 'app.pem']), d.io);
    assert.deepEqual(d.puts.map((p) => p.secretId), ['/governor/github-app']);
    assert.deepEqual(JSON.parse(d.puts[0]!.text), { appId: '12345', privateKey: PEM });
  });

  test('the drop-box writer is stored as the bare credential, trimmed', () => {
    const d = deps({ 'writer.txt': `  ${WRITER}\n` });
    saveSecret(parseArgs(['session-log-writer', '--file', 'writer.txt', '--profile', 'admin']), d.io);
    assert.deepEqual(d.puts, [{ secretId: '/governor/session-log-writer', text: WRITER, profile: 'admin' }]);
  });

  test('the value goes through a file that is removed afterwards, whatever the put answered', () => {
    for (const status of [0, 1]) {
      const d = deps({ 'writer.txt': WRITER }, status);
      const run = () => saveSecret(parseArgs(['session-log-writer', '--file', 'writer.txt']), d.io);
      if (status === 0) run(); else assert.throws(run, /AccessDenied/);
      assert.deepEqual(d.removed, ['/tmp/secret-1.json']);
    }
  });

  test('refuses an unknown secret, a missing file, an App key with no id, and a key that is not a PEM', () => {
    assert.throws(() => parseArgs(['claude-login', '--file', 'x']), /name the secret: github-app, session-log-writer, webhook-secret, hook-secret/);
    assert.throws(() => parseArgs(['session-log-writer']), /--file/);
    assert.throws(() => parseArgs(['github-app', '--file', 'app.pem']), /--app-id/);
    assert.throws(() => parseArgs(['github-app', '--app-id', 'x1', '--file', 'app.pem']), /--app-id/);
    const d = deps({ 'app.pem': 'not a key', 'empty.txt': '\n' });
    assert.throws(() => saveSecret(parseArgs(['github-app', '--app-id', '1', '--file', 'app.pem']), d.io), /PEM/);
    assert.throws(() => saveSecret(parseArgs(['session-log-writer', '--file', 'empty.txt']), d.io), /empty/);
    assert.deepEqual(d.puts, [], 'nothing stored');
  });

  // The turn reads a writer that is not 32 or more lowercase hex digits as no
  // writer and ships nothing, so a save it would ignore is refused here.
  test('refuses a drop-box writer the turn would read as unset', () => {
    const d = deps({ 'short.txt': 'abc\n', 'upper.txt': WRITER.toUpperCase(), 'json.txt': '{"placeholder":"x"}' });
    for (const file of ['short.txt', 'upper.txt', 'json.txt']) {
      assert.throws(() => saveSecret(parseArgs(['session-log-writer', '--file', file]), d.io), /32 or more lowercase hex digits/, file);
    }
    assert.deepEqual(d.puts, [], 'nothing stored');
  });
});
