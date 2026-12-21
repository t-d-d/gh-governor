/**
 * The owner's key script (scripts/hook-key.mjs): one hook's key, derived from
 * the stack's hook secret read with the operator's AWS identity, the hook's
 * full URL from the stack's WebhookUrl output, and both either printed or
 * saved to an environment of the served repo. The aws and gh calls are fakes.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HOOK_SECRET_ID, hookUrl, keyLine, parseArgs, run, saveCommands } from '../../scripts/hook-key.mjs';
import { hookKey } from '../../dispatch/webhook/hook.mjs';
import { CONFIG_PATH } from '../../dispatch/repo-config.mjs';

const FACTORY_CONFIG = readFileSync(new URL('../fixtures/factory/.github/governor.json', import.meta.url), 'utf8');
const BASE = 'https://abc123.lambda-url.us-east-1.on.aws/';
const URL_OPERATOR_PROD = `${BASE}hooks/acme/factory/operator-prod`;
const SECRET = 'hook-secret-test';

type Call = { argv: string[], input?: string };
/** A Parameter Store write as the fake aws saw it: the file's text and mode, read during the call. */
type Put = { argv: string[], name: string, type: string, value: string, mode: number, path: string };

/**
 * Fakes for aws and gh. `gh` answers by the call: the config file, the
 * environment pages, and the two writes. A handler may throw, as gh does on a
 * failed call.
 */
const fakes = (o: {
  outputs?: Array<{ OutputKey: string, OutputValue: string }> | null,
  config?: string | Error,
  pages?: string[][],
  failSet?: string,
  account?: string,
  failSts?: string,
  failPut?: string,
} = {}) => {
  const aws: Call[] = [];
  const puts: Put[] = [];
  const gh: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const pages = o.pages ?? [['dev', 'prod']];
  const total = pages.flat().length;
  return {
    aws, gh, out, err, puts,
    io: {
      aws: (argv: string[]) => {
        aws.push({ argv });
        if (argv[0] === 'ssm' && argv[1] === 'get-parameter') return `${SECRET}\n`;
        if (argv[0] === 'sts' && argv[1] === 'get-caller-identity') {
          if (o.failSts) throw new Error(o.failSts);
          return `${o.account ?? '123456789012'}\n`;
        }
        if (argv[0] === 'ssm' && argv[1] === 'put-parameter') {
          const name = argv[argv.indexOf('--name') + 1]!;
          const value = argv[argv.indexOf('--value') + 1]!;
          const path = value.replace(/^file:\/\//, '');
          puts.push({ argv, name, type: argv[argv.indexOf('--type') + 1]!, value: readFileSync(path, 'utf8'), mode: statSync(path).mode & 0o777, path });
          if (o.failPut && name.endsWith(o.failPut)) throw new Error('aws ssm put-parameter failed: AccessDeniedException');
          return '{"Version": 2, "Tier": "Standard"}';
        }
        if (argv[0] === 'cloudformation') {
          const outputs = o.outputs === undefined ? [{ OutputKey: 'WebhookUrl', OutputValue: BASE }] : o.outputs;
          const query = argv[argv.indexOf('--query') + 1] ?? '';
          const key = /OutputKey=='([A-Za-z]+)'/.exec(query)?.[1];
          return JSON.stringify(outputs === null ? null : outputs.filter((x) => x.OutputKey === key).map((x) => x.OutputValue));
        }
        throw new Error(`unexpected aws ${argv.join(' ')}`);
      },
      gh: (argv: string[], input?: string) => {
        gh.push({ argv, ...(input === undefined ? {} : { input }) });
        if (argv[0] === 'api' && argv.some((a) => a.endsWith(`/contents/${CONFIG_PATH}`))) {
          const config = o.config ?? FACTORY_CONFIG;
          if (config instanceof Error) throw config;
          return config;
        }
        const envPath = argv.find((a) => a.startsWith('repos/') && a.includes('/environments'));
        if (argv[0] === 'api' && envPath) {
          const page = Number(new URL(envPath, 'https://x/').searchParams.get('page') ?? '1');
          const names = pages[page - 1] ?? [];
          return JSON.stringify({ total_count: total, environments: names.map((name) => ({ name })) });
        }
        if ((argv[0] === 'secret' || argv[0] === 'variable') && argv[1] === 'set') {
          if (o.failSet === argv[0]) throw new Error('HTTP 403: Resource not accessible by integration');
          return '';
        }
        throw new Error(`unexpected gh ${argv.join(' ')}`);
      },
      out: (line: string) => { out.push(line); },
      err: (line: string) => { err.push(line); },
      hold: () => {},
    },
  };
};

const keyOf = (version: number) => `v${version}.${hookKey(SECRET, 'acme/factory', 'operator-prod', version)}`;

describe('scripts/hook-key.mjs', () => {
  test('reads the repo and the hook; the version, profile, stack, environment and names are optional', () => {
    assert.deepEqual(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), {
      repo: 'acme/factory', hook: 'operator-prod', keyName: 'GOVERNOR_HOOK_KEY', urlName: 'GOVERNOR_HOOK_URL',
    });
    assert.deepEqual(parseArgs([
      '--repo', 'acme/factory', '--hook', 'operator-prod', '--version', '2', '--profile', 'ops',
      '--stack', 'governor-test', '--env', 'prod', '--key-name', 'ALARM_KEY', '--url-name', 'ALARM_URL',
    ]), {
      repo: 'acme/factory', hook: 'operator-prod', version: 2, profile: 'ops', stack: 'governor-test', env: 'prod',
      keyName: 'ALARM_KEY', urlName: 'ALARM_URL',
    });
  });

  test('refuses a repo, hook or version the receiver would not take', () => {
    for (const argv of [
      ['--hook', 'operator-prod'],
      ['--repo', 'factory', '--hook', 'operator-prod'],
      ['--repo', 'acme/factory'],
      ['--repo', 'acme/factory', '--hook', 'Operator'],
      ['--repo', 'acme/factory', '--hook', 'operator-prod', '--version', '0'],
      ['--repo', 'acme/factory', '--hook', 'operator-prod', '--version', '1.5'],
    ]) assert.throws(() => parseArgs(argv), argv.join(' '));
  });

  test('refuses a secret or variable name GitHub would refuse', () => {
    for (const name of ['HOOK-KEY', 'HOOK KEY', '1HOOK', 'GITHUB_HOOK', 'github_hook', '']) {
      for (const flag of ['--key-name', '--url-name']) {
        assert.throws(() => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', flag, name]), /letters, digits and underscores/, `${flag} ${name}`);
      }
    }
    assert.equal(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--key-name', '_hook_key2']).keyName, '_hook_key2');
  });

  test('prints v<version>.<hex key>, the key derived from the stack\'s hook secret', () => {
    const reads: Array<{ id: string, profile: string | undefined }> = [];
    const line = keyLine({ repo: 'acme/factory', hook: 'operator-prod', version: 3, profile: 'ops' }, (id, profile) => {
      reads.push({ id, profile });
      return `${SECRET}\n`;
    });
    assert.equal(HOOK_SECRET_ID, '/governor/hook-secret');
    assert.deepEqual(reads, [{ id: '/governor/hook-secret', profile: 'ops' }]);
    assert.equal(line, `v3.${hookKey(SECRET, 'acme/factory', 'operator-prod', 3)}`);
    assert.match(line, /^v3\.[0-9a-f]{64}$/);
  });

  test('an empty secret is refused, not a key', () => {
    assert.throws(() => keyLine({ repo: 'acme/factory', hook: 'operator-prod', version: 1 }, () => ''), /empty/);
  });

  test('the hook\'s full URL has exactly one slash before hooks', () => {
    for (const base of ['https://abc123.lambda-url.us-east-1.on.aws', BASE, `${BASE}/`]) {
      assert.equal(hookUrl(base, 'acme/factory', 'operator-prod'), URL_OPERATOR_PROD, base);
    }
  });

  describe('the stack\'s WebhookUrl', () => {
    test('is read from the governor stack, with the identity that reads the secret', () => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--profile', 'ops']), f.io);
      assert.equal(f.aws.length, 2);
      for (const { argv } of f.aws) assert.deepEqual(argv.slice(-2), ['--profile', 'ops'], argv.join(' '));
      const describe = f.aws.find((c) => c.argv[0] === 'cloudformation')!.argv;
      assert.equal(describe[describe.indexOf('--stack-name') + 1], 'governor');
      assert.ok(f.err.some((l) => l.includes(URL_OPERATOR_PROD)), f.err.join('\n'));
    });

    test('is read from the stack --stack names', () => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--stack', 'governor-test']), f.io);
      const describe = f.aws.find((c) => c.argv[0] === 'cloudformation')!.argv;
      assert.equal(describe[describe.indexOf('--stack-name') + 1], 'governor-test');
      assert.equal(describe.includes('--profile'), false);
    });

    test('a stack with no WebhookUrl output fails the run, naming the stack and the output', () => {
      for (const outputs of [null, [], [{ OutputKey: 'Other', OutputValue: 'x' }]]) {
        const f = fakes({ outputs });
        assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--stack', 'governor-test']), f.io), /governor-test.*WebhookUrl/);
        assert.deepEqual(f.out, []);
      }
    });
  });

  describe('the key version', () => {
    test('without --version, is the named hook\'s keyVersion in the config file on the default branch', () => {
      const f = fakes({ config: FACTORY_CONFIG.replace('"keyVersion": 1', '"keyVersion": 4') });
      assert.notEqual(FACTORY_CONFIG, FACTORY_CONFIG.replace('"keyVersion": 1', '"keyVersion": 4'));
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), f.io);
      assert.deepEqual(f.out, [keyOf(4)]);
      const read = f.gh.find((c) => c.argv.some((a) => a.endsWith(CONFIG_PATH)))!.argv;
      assert.ok(read.includes(`repos/acme/factory/contents/${CONFIG_PATH}`), read.join(' '));
      assert.equal(read.some((a) => a.includes('ref=')), false, 'no ref: the default branch');
    });

    test('with --version, no config file is read and the flag is used', () => {
      const f = fakes({ config: new Error('must not be read') });
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--version', '7']), f.io);
      assert.deepEqual(f.out, [keyOf(7)]);
      assert.deepEqual(f.gh, []);
    });

    const noVersion = (config: string | Error) => {
      const f = fakes({ config });
      assert.throws(
        () => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), f.io),
        (e: Error) => /acme\/factory/.test(e.message) && /operator-prod/.test(e.message) && /merge/.test(e.message),
      );
      assert.deepEqual(f.out, []);
    };

    test('a missing config file fails the run, naming the repo and the hook', () => {
      noVersion(new Error('gh: Not Found (HTTP 404)'));
      const f = fakes({ config: new Error('gh: Not Found (HTTP 404)') });
      assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), f.io), /cannot see/, 'a private repo gh cannot read answers 404 too');
    });

    test('an invalid config file fails the run', () => {
      noVersion('{ not json');
      noVersion(JSON.stringify({ environment: 'factory' }));
    });

    test('a config file with hooks off fails the run', () => {
      const config = JSON.parse(FACTORY_CONFIG);
      config.hooks.enabled = false;
      noVersion(JSON.stringify(config));
    });

    test('a config file listing no hook of that name fails the run', () => {
      noVersion(FACTORY_CONFIG.replace('"operator-prod"', '"operator-dev"'));
    });

    test('a read that fails for another reason fails the run with gh\'s message', () => {
      const f = fakes({ config: new Error('gh: Bad credentials (HTTP 401)') });
      assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), f.io), /Bad credentials/);
    });
  });

  describe('without --env', () => {
    test('stdout is the one key line; stderr has the URL and the two commands that save both values', () => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), f.io);
      assert.deepEqual(f.out, [keyOf(1)]);
      const err = f.err.join('\n');
      assert.ok(err.includes(URL_OPERATOR_PROD));
      assert.ok(err.includes('(key="$(node scripts/hook-key.mjs --repo acme/factory --hook operator-prod)" && printf \'%s\' "$key" | gh secret set GOVERNOR_HOOK_KEY --repo acme/factory --env <environment>)'), err);
      assert.ok(err.includes(`gh variable set GOVERNOR_HOOK_URL --repo acme/factory --env <environment> --body ${URL_OPERATOR_PROD}`), err);
      assert.equal(err.includes(keyOf(1).slice(3)), false, 'the key is not on stderr');
      assert.equal(f.gh.some((c) => c.argv[0] !== 'api'), false, 'nothing is written');
      assert.ok(err.includes('leave out --env <environment> in both to save on the repo itself'), err);
    });

    test('the printed secret command repeats the flags the run was given, and uses the names given', () => {
      const f = fakes();
      run(parseArgs([
        '--repo', 'acme/factory', '--hook', 'operator-prod', '--version', '2', '--profile', 'ops', '--stack', 'governor-test',
        '--key-name', 'ALARM_KEY', '--url-name', 'ALARM_URL',
      ]), f.io);
      const err = f.err.join('\n');
      assert.ok(err.includes('(key="$(node scripts/hook-key.mjs --repo acme/factory --hook operator-prod --version 2 --profile ops --stack governor-test)" && printf \'%s\' "$key" | gh secret set ALARM_KEY --repo acme/factory --env <environment>)'), err);
      assert.ok(err.includes(`gh variable set ALARM_URL --repo acme/factory --env <environment> --body ${URL_OPERATOR_PROD}`), err);
    });
    /**
     * Run the printed secret command in sh, with stubs for node and gh first
     * on PATH. The node stub prints `stdout` and exits `status`; the gh stub
     * records its arguments and stdin. `before` and `after` run in the same
     * shell, around the command.
     */
    const runPrinted = (stdout: string, status: number, before = '', after = '') => {
      const dir = mkdtempSync(join(tmpdir(), 'hook-key-'));
      try {
        const [command] = saveCommands(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod']), URL_OPERATOR_PROD);
        writeFileSync(join(dir, 'node'), `#!/bin/sh\nprintf '%s' '${stdout}'\nexit ${status}\n`);
        writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$@" > '${dir}/gh-argv'\ncat > '${dir}/gh-stdin'\n`);
        chmodSync(join(dir, 'node'), 0o755);
        chmodSync(join(dir, 'gh'), 0o755);
        // The placeholder is the owner's to fill in; sh would read it as a redirect.
        const done = spawnSync('sh', ['-c', `${before}${String(command).replace('<environment>', 'prod')}${after}`], {
          encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` },
        });
        const read = (name: string) => { try { return readFileSync(join(dir, name), 'utf8'); } catch { return undefined; } };
        return { status: done.status, stdout: done.stdout, argv: read('gh-argv'), stdin: read('gh-stdin') };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test('the printed secret command saves nothing when the key run fails', () => {
      const done = runPrinted('', 1);
      assert.notEqual(done.status, 0);
      assert.equal(done.argv, undefined, 'gh never ran');
    });

    test('the printed secret command saves the key line, without its newline, when the key run succeeds', () => {
      const done = runPrinted(`${keyOf(1)}\n`, 0);
      assert.equal(done.status, 0);
      assert.equal(done.argv, 'secret set GOVERNOR_HOOK_KEY --repo acme/factory --env prod\n');
      assert.equal(done.stdin, keyOf(1));
    });

    test('the printed secret command leaves the owner\'s shell variable key as it was', () => {
      const done = runPrinted(`${keyOf(1)}\n`, 0, 'key=mine; ', '; printf \'%s\' "$key"');
      assert.equal(done.status, 0);
      assert.equal(done.stdout, 'mine');
    });
  });

  describe('with --env', () => {
    test('saves the key on stdin and the URL to the named environment, and prints no key', () => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod']), f.io);
      const writes = f.gh.filter((c) => c.argv[0] !== 'api');
      assert.deepEqual(writes, [
        { argv: ['secret', 'set', 'GOVERNOR_HOOK_KEY', '--repo', 'acme/factory', '--env', 'prod'], input: keyOf(1) },
        { argv: ['variable', 'set', 'GOVERNOR_HOOK_URL', '--repo', 'acme/factory', '--env', 'prod', '--body', URL_OPERATOR_PROD] },
      ]);
      for (const { argv } of f.gh) assert.equal(argv.some((a) => a.includes(keyOf(1).slice(3))), false, 'the key is in no argument list');
      const said = [...f.out, ...f.err].join('\n');
      assert.equal(said.includes(keyOf(1).slice(3)), false, 'the key is not printed');
      for (const part of ['acme/factory', 'prod', 'GOVERNOR_HOOK_KEY', 'GOVERNOR_HOOK_URL', URL_OPERATOR_PROD]) assert.ok(said.includes(part), part);
    });

    test('uses the names --key-name and --url-name give', () => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod', '--key-name', 'ALARM_KEY', '--url-name', 'ALARM_URL']), f.io);
      const writes = f.gh.filter((c) => c.argv[0] !== 'api').map((c) => c.argv.slice(0, 3).join(' '));
      assert.deepEqual(writes, ['secret set ALARM_KEY', 'variable set ALARM_URL']);
    });

    test('reads every page of the repo\'s environments', () => {
      const first = Array.from({ length: 100 }, (_, i) => `stage-${i}`);
      const f = fakes({ pages: [first, ['prod']] });
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod']), f.io);
      const listed = f.gh.filter((c) => c.argv.some((a) => a.includes('/environments')));
      assert.equal(listed.length, 2);
      assert.ok(listed.every((c) => c.argv.some((a) => a.startsWith('repos/acme/factory/environments'))));
      assert.equal(f.gh.filter((c) => c.argv[0] === 'secret').length, 1);
    });

    test('an environment that does not exist fails the run, lists the names that do, and writes nothing', () => {
      const f = fakes({ pages: [['dev', 'staging']] });
      assert.throws(
        () => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod']), f.io),
        (e: Error) => /prod/.test(e.message) && /dev, staging/.test(e.message),
      );
      assert.deepEqual(f.gh.filter((c) => c.argv[0] !== 'api'), []);
      assert.deepEqual(f.out, []);
      assert.equal(f.aws.some((c) => c.argv[1] === 'get-parameter'), false, 'the hook secret is not read for a run that writes nothing');
    });

    test('matches the environment\'s name in any case, as GitHub does', () => {
      const f = fakes({ pages: [['dev', 'prod']] });
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'Prod']), f.io);
      assert.deepEqual(f.gh.filter((c) => c.argv[0] !== 'api').map((c) => c.argv[0]), ['secret', 'variable']);
    });

    test('a repo with no environments fails the run and writes nothing', () => {
      const f = fakes({ pages: [] });
      assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod']), f.io), /no environments/);
      assert.deepEqual(f.gh.filter((c) => c.argv[0] !== 'api'), []);
    });

    test('a failed gh call fails the run with gh\'s message', () => {
      for (const failSet of ['secret', 'variable']) {
        const f = fakes({ failSet });
        assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod']), f.io), /Resource not accessible/);
      }
    });

    test('a variable write that fails after the secret saved says the secret is saved', () => {
      const f = fakes({ failSet: 'variable' });
      assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--env', 'prod']), f.io), /holds the secret GOVERNOR_HOOK_KEY.*GOVERNOR_HOOK_URL failed/);
    });
  });

  describe('with --repository', () => {
    test('reads the flag, and refuses it beside --env, naming both', () => {
      assert.equal(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--repository']).repository, true);
      assert.throws(
        () => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--repository', '--env', 'prod']),
        (e: Error) => e.message.includes('--env') && e.message.includes('--repository'),
      );
    });

    test('saves the key on stdin and the URL as a variable on the repo itself, and prints no key', () => {
      const f = fakes({ pages: [] });
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--repository']), f.io);
      assert.deepEqual(f.gh.filter((c) => c.argv[0] !== 'api'), [
        { argv: ['secret', 'set', 'GOVERNOR_HOOK_KEY', '--repo', 'acme/factory'], input: keyOf(1) },
        { argv: ['variable', 'set', 'GOVERNOR_HOOK_URL', '--repo', 'acme/factory', '--body', URL_OPERATOR_PROD] },
      ]);
      assert.equal(f.gh.some((c) => c.argv.some((a) => a.includes('/environments'))), false, 'no environment is looked up');
      for (const { argv } of f.gh) assert.equal(argv.some((a) => a.includes(keyOf(1).slice(3))), false, 'the key is in no argument list');
      const said = [...f.out, ...f.err].join('\n');
      assert.equal(said.includes(keyOf(1).slice(3)), false, 'the key is not printed');
      for (const part of ['acme/factory', 'GOVERNOR_HOOK_KEY', 'GOVERNOR_HOOK_URL', URL_OPERATOR_PROD]) assert.ok(said.includes(part), part);
      assert.equal(said.includes('environment'), false, said);
    });

    test('a variable write that fails after the secret saved says the secret is saved', () => {
      const f = fakes({ failSet: 'variable' });
      assert.throws(() => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--repository']), f.io), /acme\/factory now holds the secret GOVERNOR_HOOK_KEY.*variable GOVERNOR_HOOK_URL failed/);
    });
  });

  describe('with --url-secret', () => {
    const urlSecret = (scope: string[]) => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', ...scope, '--url-secret', '--url-name', 'ALARM_URL']), f.io);
      return f;
    };

    test('saves the URL as a secret under --env, on stdin, and sets no variable', () => {
      const f = urlSecret(['--env', 'prod']);
      assert.deepEqual(f.gh.filter((c) => c.argv[0] !== 'api'), [
        { argv: ['secret', 'set', 'GOVERNOR_HOOK_KEY', '--repo', 'acme/factory', '--env', 'prod'], input: keyOf(1) },
        { argv: ['secret', 'set', 'ALARM_URL', '--repo', 'acme/factory', '--env', 'prod'], input: URL_OPERATOR_PROD },
      ]);
      assert.ok(f.out.join('\n').includes('secret ALARM_URL'), f.out.join('\n'));
    });

    test('saves the URL as a secret under --repository, and sets no variable', () => {
      const f = urlSecret(['--repository']);
      assert.deepEqual(f.gh.filter((c) => c.argv[0] !== 'api'), [
        { argv: ['secret', 'set', 'GOVERNOR_HOOK_KEY', '--repo', 'acme/factory'], input: keyOf(1) },
        { argv: ['secret', 'set', 'ALARM_URL', '--repo', 'acme/factory'], input: URL_OPERATOR_PROD },
      ]);
    });

    test('a URL secret write that fails after the key saved says which was saved and which was not', () => {
      let calls = 0;
      const f = fakes();
      const gh = f.io.gh;
      f.io.gh = (argv: string[], input?: string) => {
        if (argv[0] === 'secret' && (calls += 1) === 2) throw new Error('HTTP 403: Resource not accessible by integration');
        return gh(argv, input);
      };
      assert.throws(
        () => run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--repository', '--url-secret']), f.io),
        /now holds the secret GOVERNOR_HOOK_KEY, but saving the secret GOVERNOR_HOOK_URL failed: .*Resource not accessible/,
      );
    });

    test('refuses one name for the key and the URL, in any case, since the URL secret would overwrite the key', () => {
      for (const urlName of ['GOVERNOR_HOOK_KEY', 'governor_hook_key']) {
        assert.throws(
          () => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--repository', '--url-secret', '--url-name', urlName]),
          (e: Error) => e.message.includes('--key-name') && e.message.includes('--url-name'),
        );
      }
      assert.equal(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--url-name', 'GOVERNOR_HOOK_KEY']).urlName, 'GOVERNOR_HOOK_KEY', 'a variable may share the secret\'s name');
    });

    test('without --env or --repository, the printed URL command saves a secret', () => {
      const f = fakes();
      run(parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--url-secret']), f.io);
      assert.deepEqual(f.out, [keyOf(1)]);
      const err = f.err.join('\n');
      assert.ok(err.includes(`gh secret set GOVERNOR_HOOK_URL --repo acme/factory --env <environment> --body ${URL_OPERATOR_PROD}`), err);
      assert.equal(err.includes('gh variable set'), false, err);
    });
  });

  describe('with --parameter-store', () => {
    const PS = ['--repo', 'acme/factory', '--hook', 'operator-prod', '--parameter-store', '/acme/governor', '--target-profile', 'acme'];
    const keyHex = keyOf(1).slice(3);
    // A second fake account. Tests hold no id but AWS's example, and the check is a string match.
    const OTHER_ACCOUNT = 'other-account';

    test('reads the prefix and the target identity', () => {
      assert.deepEqual(parseArgs([...PS, '--target-region', 'eu-west-1', '--target-account', '123456789012', '--profile', 'ops']), {
        repo: 'acme/factory', hook: 'operator-prod', profile: 'ops', parameterStore: '/acme/governor',
        targetProfile: 'acme', targetRegion: 'eu-west-1', targetAccount: '123456789012',
        keyName: 'GOVERNOR_HOOK_KEY', urlName: 'GOVERNOR_HOOK_URL',
      });
    });

    test('writes the key as a SecureString and the URL as a String under the prefix, with the target profile, and prints neither', () => {
      const f = fakes();
      run(parseArgs(PS), f.io);
      assert.deepEqual(f.puts.map((p) => [p.name, p.type, p.value]), [
        ['/acme/governor/hook-key', 'SecureString', keyOf(1)],
        ['/acme/governor/hook-url', 'String', URL_OPERATOR_PROD],
      ]);
      for (const p of f.puts) {
        assert.ok(p.argv.includes('--overwrite'), p.argv.join(' '));
        assert.deepEqual(p.argv.slice(p.argv.indexOf('--profile'), p.argv.indexOf('--profile') + 2), ['--profile', 'acme']);
      }
      const said = [...f.out, ...f.err].join('\n');
      assert.equal(said.includes(keyHex), false, 'the key is not printed');
      assert.equal(said.includes(URL_OPERATOR_PROD), false, 'the URL is not printed');
      assert.ok(said.includes('/acme/governor/hook-key') && said.includes('/acme/governor/hook-url'), said);
      assert.ok(said.includes('hook-key-parameter') && said.includes('hook-url-parameter'), said);
      assert.deepEqual(f.gh, [{ argv: ['api', '-H', 'Accept: application/vnd.github.raw', `repos/acme/factory/contents/${CONFIG_PATH}`] }], 'gh only reads the config file');
    });

    test('reads governor\'s stack and secret with --profile, and writes with --target-profile in --target-region', () => {
      const f = fakes();
      run(parseArgs([...PS, '--profile', 'ops', '--target-region', 'eu-west-1']), f.io);
      for (const { argv } of f.aws) {
        const profile = argv[argv.indexOf('--profile') + 1];
        if (argv[0] === 'cloudformation' || argv[1] === 'get-parameter') {
          assert.equal(profile, 'ops', argv.join(' '));
          assert.equal(argv.includes('--region'), false, argv.join(' '));
        } else {
          assert.equal(profile, 'acme', argv.join(' '));
          assert.equal(argv[argv.indexOf('--region') + 1], 'eu-west-1', argv.join(' '));
        }
      }
      assert.equal(f.aws.filter((c) => c.argv[1] === 'put-parameter').length, 2);
    });

    test('the key is in no aws argument, its file is this user\'s alone, and every file is gone after the run', () => {
      const f = fakes();
      run(parseArgs(PS), f.io);
      for (const { argv } of f.aws) assert.equal(argv.some((a) => a.includes(keyHex)), false, argv.join(' '));
      for (const p of f.puts) {
        assert.equal(p.mode, 0o600, p.name);
        assert.equal(existsSync(p.path), false, p.path);
      }
    });

    test('the files are gone when a write fails', () => {
      for (const failPut of ['hook-key', 'hook-url']) {
        const f = fakes({ failPut });
        assert.throws(() => run(parseArgs(PS), f.io));
        assert.ok(f.puts.length > 0);
        for (const p of f.puts) assert.equal(existsSync(p.path), false, `${failPut}: ${p.path}`);
      }
    });

    test('prints the account the target profile reaches before it writes', () => {
      const f = fakes();
      const order: string[] = [];
      const { aws, err, out } = f.io;
      f.io.aws = (argv) => { order.push(argv.slice(0, 2).join(' ')); return aws(argv); };
      f.io.err = (line) => { order.push(`said: ${line}`); err(line); };
      f.io.out = (line) => { order.push(`said: ${line}`); out(line); };
      run(parseArgs(PS), f.io);
      const sts = f.aws.find((c) => c.argv[0] === 'sts')!.argv;
      assert.equal(sts[sts.indexOf('--profile') + 1], 'acme');
      const told = order.findIndex((x) => x.startsWith('said:') && x.includes('123456789012'));
      assert.ok(told >= 0, order.join('\n'));
      assert.ok(told < order.indexOf('ssm put-parameter'), order.join('\n'));
    });

    test('with --target-account naming another account, writes nothing, reads no hook secret, and names both ids', () => {
      const f = fakes({ account: OTHER_ACCOUNT });
      assert.throws(
        () => run(parseArgs([...PS, '--target-account', '123456789012']), f.io),
        (e: Error) => e.message.includes('123456789012') && e.message.includes(OTHER_ACCOUNT),
      );
      assert.deepEqual(f.puts, []);
      assert.equal(f.aws.some((c) => c.argv[1] === 'get-parameter'), false);
    });

    test('with --target-account naming the account it reaches, writes', () => {
      const f = fakes();
      run(parseArgs([...PS, '--target-account', '123456789012']), f.io);
      assert.equal(f.puts.length, 2);
    });

    test('a target profile that cannot sign in stops the run before anything is written', () => {
      const f = fakes({ failSts: 'aws sts get-caller-identity failed: The SSO session has expired' });
      assert.throws(() => run(parseArgs(PS), f.io), /acme.*SSO session has expired/);
      assert.deepEqual(f.puts, []);
      assert.equal(f.aws.some((c) => c.argv[1] === 'get-parameter'), false);
    });

    test('a URL write that fails after the key says which parameter was written and which was not', () => {
      const f = fakes({ failPut: 'hook-url' });
      assert.throws(() => run(parseArgs(PS), f.io), /123456789012 now holds \/acme\/governor\/hook-key, but writing \/acme\/governor\/hook-url failed: .*AccessDenied/);
    });

    test('a second run overwrites both parameters', () => {
      const f = fakes();
      run(parseArgs([...PS, '--version', '1']), f.io);
      run(parseArgs([...PS, '--version', '2']), f.io);
      assert.deepEqual(f.puts.map((p) => [p.name, p.value]), [
        ['/acme/governor/hook-key', keyOf(1)], ['/acme/governor/hook-url', URL_OPERATOR_PROD],
        ['/acme/governor/hook-key', keyOf(2)], ['/acme/governor/hook-url', URL_OPERATOR_PROD],
      ]);
      assert.ok(f.puts.every((p) => p.argv.includes('--overwrite')));
    });

    test('is refused without --target-profile, or beside --env or --repository, naming both flags', () => {
      assert.throws(() => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--parameter-store', '/acme/governor']), /--target-profile/);
      for (const other of [['--env', 'prod'], ['--repository']]) {
        assert.throws(() => parseArgs([...PS, ...other]), (e: Error) => e.message.includes('--parameter-store') && e.message.includes(other[0]!), other.join(' '));
      }
    });

    test('refuses a prefix that does not start with /, or ends with one', () => {
      for (const prefix of ['acme/governor', '/acme/governor/', '/', '', '/acme//governor', '/acme governor']) {
        assert.throws(() => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--parameter-store', prefix, '--target-profile', 'acme']), /--parameter-store/, prefix);
      }
      assert.equal(parseArgs([...PS.slice(0, 5), '/acme', ...PS.slice(6)]).parameterStore, '/acme');
    });

    test('refuses a prefix under AWS\'s reserved aws or ssm, or too deep for its parameters', () => {
      const deep = '/a'.repeat(15);
      for (const prefix of ['/aws', '/AWS/governor', '/ssm/governor', '/Ssm', '/awsome', deep]) {
        assert.throws(() => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', '--parameter-store', prefix, '--target-profile', 'acme']), /--parameter-store/, prefix);
      }
      assert.equal(parseArgs([...PS.slice(0, 5), '/a'.repeat(14), ...PS.slice(6)]).parameterStore, '/a'.repeat(14));
      assert.equal(parseArgs([...PS.slice(0, 5), '/acme/aws', ...PS.slice(6)]).parameterStore, '/acme/aws');
    });

    test('refuses a --target-region that is empty or no region name', () => {
      for (const region of ['', 'eu west 1', 'EU-WEST-1', 'euwest1']) {
        assert.throws(() => parseArgs([...PS, '--target-region', region]), /--target-region/, region);
      }
      assert.equal(parseArgs([...PS, '--target-region', 'us-gov-west-1']).targetRegion, 'us-gov-west-1');
    });

    test('refuses the target flags without --parameter-store, and the GitHub-only flags with it', () => {
      for (const flag of [['--target-profile', 'acme'], ['--target-region', 'eu-west-1'], ['--target-account', '123456789012']]) {
        assert.throws(() => parseArgs(['--repo', 'acme/factory', '--hook', 'operator-prod', ...flag]), /--parameter-store/, flag[0]);
      }
      for (const flag of [['--url-secret'], ['--key-name', 'K'], ['--url-name', 'U']]) {
        assert.throws(() => parseArgs([...PS, ...flag]), (e: Error) => e.message.includes(flag[0]!), flag[0]);
      }
      assert.throws(() => parseArgs([...PS, '--target-account', '12345']), /--target-account/);
    });
  });
});
