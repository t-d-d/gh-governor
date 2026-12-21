/**
 * The real dependencies of a turn (dispatch/real-deps.mjs): the CLI
 * children, the fire lane, the sessions API and the archive, each against
 * a fake `claude` on PATH or a fake client. None reaches the network.
 */

import './helpers/git-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliEnv, sqsFires, realDeps, repoGithubs } from '../dispatch/real-deps.mjs';
import { TRUSTED_DEVICE } from '../scripts/lib/session-signoff.mjs';


const ACCOUNT = { accountUuid: 'acc-1', organizationUuid: 'org-1' };

describe('cliEnv', () => {
  test('names the stored org to the CLI, under the task\'s home', () => {
    const env = cliEnv({ PATH: '/usr/bin' }, '/home/dispatch', ACCOUNT);
    assert.equal(env.CLAUDE_CODE_ORGANIZATION_UUID, 'org-1');
    assert.equal(env.HOME, '/home/dispatch');
    assert.equal(env.PATH, '/usr/bin');
  });

  test('with no stored account the CLI looks the org up, as before', () => {
    assert.equal('CLAUDE_CODE_ORGANIZATION_UUID' in cliEnv({ PATH: '/usr/bin' }, '/home/dispatch', null), false);
  });
});

/**
 * Runs `body` with a fake `claude` on PATH, whose script is `lines`, the
 * home and the working directory in a fresh temporary folder, and puts the
 * environment back after.
 */
const withFakeClaude = async (lines: string[], body: () => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'governor-test-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(join(dir, 'repo'));
  writeFileSync(join(bin, 'claude'), ['#!/usr/bin/env node', ...lines].join('\n'), { mode: 0o755 });
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, DISPATCH_WORKDIR: process.env.DISPATCH_WORKDIR };
  process.env.PATH = `${bin}:${saved.PATH ?? ''}`;
  process.env.HOME = dir;
  process.env.DISPATCH_WORKDIR = join(dir, 'repo');
  try {
    await body();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * One call that spends its sends in a GitHub outage turns resends off for
 * the rest of the turn (scripts/lib/github-app.mjs). That holds only where
 * every GitHub client the turn builds shares the one switch.
 */
describe('fitness: a turn\'s GitHub clients share one resend switch (github-calls.md)', () => {
  test('every GitHub client realDeps builds is handed the turn\'s one resend switch', () => {
    // Every client real-deps.mjs builds, wherever: each call is one line, and one
    // built from a variable (`githubReader(args)`) shows no switch, so fails.
    const source = readFileSync('dispatch/real-deps.mjs', 'utf8');
    assert.equal((source.match(/= turnResends\(\)/g) ?? []).length, 1, 'realDeps makes one switch a turn');
    const calls = [...source.matchAll(/\b(appInstallations|githubReader|installationToken|installationGrant|githubApi)\((.*)$/gm)];
    assert.ok(calls.length >= 4, 'real-deps.mjs builds its GitHub clients');
    for (const [call, name, rest] of calls) assert.match(rest!, /\bresends\b/, `${name} is handed the switch: ${call}`);
    assert.doesNotMatch(readFileSync('dispatch/turn.mjs', 'utf8'), /\b(appInstallations|githubReader|installationToken|installationGrant|githubApi)\(/, 'the turn builds no GitHub client of its own');
  });
});

/**
 * The turn is its decisions, with every I/O injected (`run`); the clients
 * and children it runs on are here, in dispatch/real-deps.mjs, and the
 * state table in dispatch/state-table.mjs.
 */
describe('dispatch/turn.mjs holds no AWS or HTTP adapter', () => {
  test('it imports no AWS client, no child process, no file system, and calls no fetch', () => {
    const source = readFileSync('dispatch/turn.mjs', 'utf8');
    const imported = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.deepEqual(imported.filter((from) => /^@aws-sdk\/|^node:(child_process|fs|os|crypto|zlib|http|https)$/.test(from!)), []);
    assert.doesNotMatch(source, /\bfetch\(/);
    assert.doesNotMatch(source, /\bnew [A-Z]\w*(Client|Command)\(/);
  });
});

/**
 * The real message dependency hands the CLI the text on stdin, never as an
 * argument: the CLI's option parser reads a text that begins with `-` (a
 * markdown list, most review comments) as an option and refuses it
 * ("error: unknown option '- add a test'"). A fake `claude` on PATH
 * answers with what it was handed.
 */
describe('realDeps().cli.message', () => {
  test('sends the text on stdin, with --cloud <session> and the JSON answer asked for', async () => {
    await withFakeClaude([
      "let stdin = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { stdin += chunk; });",
      "process.stdin.on('end', () => { process.stdout.write(`${JSON.stringify({ ok: true, argv: process.argv.slice(2), stdin })}\\n`); });",
    ], async () => {
      const { status, output } = await realDeps().cli.message({ session: 'session_01ABC', text: '- add a test\n- run it\n' });
      assert.equal(status, 0, output);
      const answer = JSON.parse(output.trim().split('\n').pop() ?? '');
      assert.deepEqual(answer.argv, ['-p', '--cloud', 'session_01ABC', '--output-format', 'json']);
      assert.equal(answer.stdin, '- add a test\n- run it\n');
    });
  });
});

/**
 * The real review runner puts governor's system prompt in place of Claude
 * Code's own, for the PR review and the issue reviews alike: the default
 * prompt is written for a coding agent with tools, and a review has none. A
 * fake `claude` on PATH answers with its arguments and the text of the
 * file it was given as the system prompt, read before the runner removes it.
 */
describe('fitness: pr-review.md, the review runner replaces Claude Code\'s system prompt', () => {
  test('passes --system-prompt-file with the system prompt\'s text, never --append-system-prompt-file', async () => {
    await withFakeClaude([
      "const { readFileSync } = require('node:fs');",
      'const argv = process.argv.slice(2);',
      "const at = argv.indexOf('--system-prompt-file');",
      "const system = at === -1 ? null : readFileSync(argv[at + 1], 'utf8');",
      "let stdin = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => { stdin += chunk; });",
      "process.stdin.on('end', () => { process.stdout.write(`${JSON.stringify({ argv, system, stdin })}\\n`); });",
    ], async () => {
      const schema = { type: 'object' };
      const { status, output } = await realDeps().cli.review({ system: 'You review pull requests.\n', prompt: 'PR #7', schema });
      assert.equal(status, 0, output);
      const answer = JSON.parse(output.trim().split('\n').pop() ?? '');
      assert.ok(!answer.argv.includes('--append-system-prompt-file'), `appended to Claude Code's prompt: ${answer.argv.join(' ')}`);
      assert.ok(answer.argv.includes('--system-prompt-file'), `no --system-prompt-file: ${answer.argv.join(' ')}`);
      assert.equal(answer.system, 'You review pull requests.\n');
      assert.equal(answer.stdin, 'PR #7');
      assert.equal(answer.argv[answer.argv.indexOf('--json-schema') + 1], JSON.stringify(schema));
      assert.equal(answer.argv[answer.argv.indexOf('--tools') + 1], '');
    });
  });
});

/**
 * The model and effort a repo's config file sets reach the CLI as its own
 * `--model` and `--effort`: a review's run directly, a session's launch
 * through the launcher script. With no effort the flag is left off, so the
 * run takes its model's own default, as before the keys existed. A fake
 * `claude` on PATH answers with its arguments.
 */
describe('realDeps: the model and effort a launch or a review names reach the CLI', () => {
  const ARGV = [
    'const argv = process.argv.slice(2);',
    "if (argv.includes('--help')) { process.stdout.write('  --cloud [description]  Create a cloud session\\n'); process.exit(0); }",
    "let stdin = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { stdin += chunk; });",
    "const answer = () => { process.stdout.write(`${JSON.stringify({ argv })}\\nResume with: claude --cloud session_01FAKE\\n`); };",
    "if (argv.includes('-p')) process.stdin.on('end', answer); else answer();",
  ];
  const argvOf = (output: string): string[] => JSON.parse(output.split('\n').find((line) => line.includes('"argv"')) ?? '{}').argv;

  test('a review\'s run passes its model, and --effort only where it names one', async () => {
    await withFakeClaude(ARGV, async () => {
      const request = { system: 'You review.\n', prompt: 'PR #7', schema: { type: 'object' } };
      const named = argvOf((await realDeps().cli.review({ ...request, model: 'claude-haiku-5-5', effort: 'low' })).output);
      assert.equal(named[named.indexOf('--model') + 1], 'claude-haiku-5-5');
      assert.equal(named[named.indexOf('--effort') + 1], 'low');
      const bare = argvOf((await realDeps().cli.review({ ...request, model: 'claude-haiku-5-5' })).output);
      assert.equal(bare[bare.indexOf('--model') + 1], 'claude-haiku-5-5');
      assert.ok(!bare.includes('--effort'), bare.join(' '));
      assert.equal(bare[bare.indexOf('--tools') + 1], '', 'still no tools');
    });
  });

  test('a launch passes its model and its environment, and --effort only where it names one, whatever CLAUDE_EFFORT the task inherited', async () => {
    const saved = { grace: process.env.DISPATCH_CONFIRM_GRACE, own: process.env.DISPATCH_EFFORT, inherited: process.env.CLAUDE_EFFORT };
    process.env.DISPATCH_CONFIRM_GRACE = '0.1';
    // What a task started from a Claude Code shell would inherit: not the launch's.
    process.env.CLAUDE_EFFORT = 'max';
    process.env.DISPATCH_EFFORT = 'max';
    try {
      await withFakeClaude(ARGV, async () => {
        const launch = { prompt: 'Do the thing.', sessionName: '#7 t', repo: 'acme/factory', environment: 'env_01FACTORY' };
        const named = await realDeps().cli.launch({ ...launch, model: 'claude-sonnet-5-5', effort: 'xhigh' });
        assert.equal(named.status, 0, named.output);
        const argv = argvOf(named.output);
        assert.equal(argv[argv.indexOf('--model') + 1], 'claude-sonnet-5-5');
        assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');
        assert.deepEqual(JSON.parse(argv[argv.indexOf('--settings') + 1] ?? '{}'), { remote: { defaultEnvironmentId: 'env_01FACTORY' } }, 'the launch names its environment itself: the CLI refuses a machine that a project\'s settings name');
        const bare = await realDeps().cli.launch({ ...launch, model: 'claude-sonnet-5-5' });
        assert.equal(bare.status, 0, bare.output);
        assert.ok(!argvOf(bare.output).includes('--effort'), argvOf(bare.output).join(' '));
      });
    } finally {
      for (const [name, value] of [['DISPATCH_CONFIRM_GRACE', saved.grace], ['DISPATCH_EFFORT', saved.own], ['CLAUDE_EFFORT', saved.inherited]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});

// A login refresh prepares the workspace before the turn knows to
// name its repo; the turn's own prepare still makes the fire's repo its origin.
describe('realDeps().cli.workspace.prepare', () => {
  test('the fire\'s repo is the origin, even after a prepare naming none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'governor-test-'));
    const saved = { HOME: process.env.HOME, DISPATCH_WORKDIR: process.env.DISPATCH_WORKDIR };
    process.env.HOME = dir;
    process.env.DISPATCH_WORKDIR = join(dir, 'repo');
    const origin = () => spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: join(dir, 'repo'), encoding: 'utf8' }).stdout.trim();
    try {
      const { workspace } = realDeps().cli;
      workspace.prepare();
      assert.equal(origin(), '', 'the bare schedule fire\'s workspace has no origin');
      workspace.prepare('acme/widget');
      assert.equal(origin(), 'https://github.com/acme/widget.git');
    } finally {
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      if (saved.DISPATCH_WORKDIR === undefined) delete process.env.DISPATCH_WORKDIR; else process.env.DISPATCH_WORKDIR = saved.DISPATCH_WORKDIR;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('realDeps: the fire lane, the sessions API and the archive', () => {
  test('the lane counts the fires waiting and the ones in flight', async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    const client = {
      send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: command.constructor.name, input: command.input });
        return { Attributes: { ApproximateNumberOfMessages: '2', ApproximateNumberOfMessagesNotVisible: '1' } };
      },
    };
    assert.equal(await sqsFires(client as never, 'https://sqs/q.fifo').waiting(), 3);
    assert.deepEqual(sent, [{ name: 'GetQueueAttributesCommand', input: { QueueUrl: 'https://sqs/q.fifo', AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'] } }]);
    const empty = sqsFires({ send: async () => ({ Attributes: { ApproximateNumberOfMessages: '0', ApproximateNumberOfMessagesNotVisible: '0' } }) } as never, 'q');
    assert.equal(await empty.waiting(), 0);
    const blank = sqsFires({ send: async () => ({}) } as never, 'q');
    await assert.rejects(blank.waiting(), /ApproximateNumberOfMessages/);
  });

  test('no DISPATCH_FIRES_QUEUE_URL, no lane, so no wait', () => {
    const saved = process.env.DISPATCH_FIRES_QUEUE_URL;
    delete process.env.DISPATCH_FIRES_QUEUE_URL;
    try {
      assert.equal(realDeps().lane.fires, undefined);
      process.env.DISPATCH_FIRES_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/1/governor-fires.fifo';
      assert.ok(realDeps().lane.fires);
    } finally {
      if (saved === undefined) delete process.env.DISPATCH_FIRES_QUEUE_URL; else process.env.DISPATCH_FIRES_QUEUE_URL = saved;
    }
  });

  test('the archive posts to the session\'s cse_ id under the bearer token, as the CLI does', async () => {
    const saved = globalThis.fetch;
    const seen: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response('{"ok":true}', { status: 200 });
    }) as typeof fetch;
    try {
      assert.deepEqual(await realDeps().anthropic.archive({ session: 'session_01DONE', token: 'sk-ant-oat01-a' }), { status: 200, body: '{"ok":true}' });
    } finally {
      globalThis.fetch = saved;
    }
    assert.equal(seen[0]!.url, 'https://api.anthropic.com/v1/code/sessions/cse_01DONE/archive');
    assert.equal(seen[0]!.init.method, 'POST');
    const headers = seen[0]!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer sk-ant-oat01-a');
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.ok(seen[0]!.init.signal, 'a request with no timeout could hold the turn past its deadline');
  });

  test('refuses an id that is not a session id rather than building a URL from it', async () => {
    await assert.rejects(realDeps().anthropic.archive({ session: '../x', token: 't' }), /not a session id/);
  });

  test('a session\'s events are read under the bearer token, and a refusal names its status, never its body', async () => {
    const saved = globalThis.fetch;
    const seen: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if (url.includes('cse_01BAD')) return new Response('Signing off.', { status: 200 });
      return url.includes('cse_01DOWN') ? new Response('{"result":"Signing off."}', { status: 500 }) : new Response('{"data":[]}', { status: 200 });
    }) as typeof fetch;
    try {
      assert.deepEqual(await realDeps().anthropic.sessions.events('cse_01UP', 'sk-ant-oat01-a'), { data: [] });
      await realDeps().anthropic.sessions.events('cse_01UP', 'sk-ant-oat01-a', 'a1b2-c3/d');
      await assert.rejects(realDeps().anthropic.sessions.events('cse_01DOWN', 'sk-ant-oat01-a'), (error: Error) => /: 500$/.test(error.message) && !/Signing off/.test(error.message));
      await assert.rejects(realDeps().anthropic.sessions.events('cse_01BAD', 'sk-ant-oat01-a'), (error: Error) => !/Signing off/.test(error.message));
      await assert.rejects(realDeps().anthropic.sessions.events('../x', 't'), /not a session id/);
    } finally {
      globalThis.fetch = saved;
    }
    assert.equal(seen[0]!.url, 'https://api.anthropic.com/v1/code/sessions/cse_01UP/events?limit=100&sort_order=desc');
    assert.equal(seen[1]!.url, 'https://api.anthropic.com/v1/code/sessions/cse_01UP/events?limit=100&sort_order=desc&cursor=a1b2-c3%2Fd', 'the page a next_cursor names, as the CLI reads it (#979)');
    assert.equal((seen[0]!.init.headers as Record<string, string>).Authorization, 'Bearer sk-ant-oat01-a');
    assert.ok(seen[0]!.init.signal, 'a request with no timeout could hold the turn past its deadline');
  });

  // The backend keeps a session elevated to the owner's trusted devices
  // from governor for good, and says so in a 403's body. The error names
  // that in fixed words, so the sweep can tell it from any other refusal,
  // and still quotes nothing of the body.
  test('an events read refused for a trusted device says so in fixed words, and a 403 of any other kind names its status alone', async () => {
    const saved = globalThis.fetch;
    globalThis.fetch = (async (url: string) => (url.includes('cse_01ELEVATED')
      ? new Response('{"type":"error","error":{"type":"permission_error","message":"elevated session requires a trusted device; Signing off."}}', { status: 403 })
      : new Response('{"error":"Signing off."}', { status: 403 }))) as typeof fetch;
    try {
      await assert.rejects(realDeps().anthropic.sessions.events('cse_01ELEVATED', 't'), (error: Error) => error.message === 'GET /v1/code/sessions/cse_01ELEVATED/events: 403, elevated session requires a trusted device' && TRUSTED_DEVICE.test(error.message));
      await assert.rejects(realDeps().anthropic.sessions.events('cse_01OTHER', 't'), (error: Error) => error.message === 'GET /v1/code/sessions/cse_01OTHER/events: 403' && !TRUSTED_DEVICE.test(error.message));
    } finally {
      globalThis.fetch = saved;
    }
  });

  test('the sessions API is read as the CLI reads it: the list and one record under the bearer token, a 404 null and any other refusal thrown', async () => {
    const saved = globalThis.fetch;
    const seen: Array<{ url: string; init: RequestInit }> = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return url.endsWith('cse_01GONE') ? new Response('{"error":"not found"}', { status: 404 }) : url.endsWith('cse_01DOWN') ? new Response('upstream', { status: 503 }) : new Response('{"data":[]}', { status: 200 });
    }) as typeof fetch;
    try {
      const { sessions } = realDeps().anthropic;
      assert.deepEqual(await sessions.list('sk-ant-oat01-a'), { data: [] });
      assert.deepEqual(await sessions.list('sk-ant-oat01-a', 'cse_01LAST'), { data: [] }, 'the next page, after the last row of this one');
      assert.deepEqual(await sessions.get('cse_01LOCAL', 'sk-ant-oat01-a'), { data: [] });
      assert.equal(await sessions.get('cse_01GONE', 'sk-ant-oat01-a'), null, 'a session the API does not have');
      await assert.rejects(sessions.get('cse_01DOWN', 'sk-ant-oat01-a'), /503/);
      assert.throws(() => sessions.get('../x', 't'), /not a session id/);
    } finally {
      globalThis.fetch = saved;
    }
    assert.deepEqual(seen.map((s) => s.url), [
      'https://api.anthropic.com/v1/code/sessions?limit=100',
      'https://api.anthropic.com/v1/code/sessions?limit=100&after_id=cse_01LAST',
      'https://api.anthropic.com/v1/code/sessions/cse_01LOCAL',
      'https://api.anthropic.com/v1/code/sessions/cse_01GONE',
      'https://api.anthropic.com/v1/code/sessions/cse_01DOWN',
    ]);
    const headers = seen[0]!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer sk-ant-oat01-a');
    assert.equal(headers['anthropic-version'], '2023-06-01');
    assert.ok(seen[0]!.init.signal, 'a request with no timeout could hold the turn past its deadline');
  });
});


/**
 * Each repo's GitHub (`repoGithubs`, dispatch/real-deps.mjs) builds its
 * reader with the App id from the App's secret, which lets the reader tell
 * governor's own comments from another App's, and with the token minted for
 * that repo. A fake `taskGithub` records what each reader is built with.
 */
describe('repoGithubs', () => {
  const fakeGithub = () => {
    const built: Array<{ token: string, appId: number, repo: string }> = [];
    const minted: string[] = [];
    const github = {
      githubToken: async (repo: string) => { minted.push(repo); return `ghs_${repo}`; },
      reader: (token: string, appId: number, repo: string) => {
        built.push({ token, appId, repo });
        return { token, appId, repo };
      },
      configFile: async () => null,
    };
    return { built, minted, github };
  };

  test("builds each repo's reader with the App id and that repo's own token", async () => {
    const { built, minted, github } = fakeGithub();
    const repo = repoGithubs({ app: async () => ({ appId: '4242', privateKey: 'pem' }), github: github as never });
    const acme = repo('acme/factory');
    const other = repo('acme/other');
    await other.token();
    await acme.reader();
    await other.reader();
    assert.deepEqual(built, [
      { token: await acme.token(), appId: 4242, repo: 'acme/factory' },
      { token: await other.token(), appId: 4242, repo: 'acme/other' },
    ]);
    assert.notEqual(await acme.token(), await other.token());
    assert.deepEqual(minted, ['acme/other', 'acme/factory'], "each repo's token is minted once, however often its reader and token are asked for");
  });

  test("refuses a secret whose appId is not an App ID", async () => {
    const { github } = fakeGithub();
    const repo = repoGithubs({ app: async () => ({ appId: 'nope' }), github: github as never });
    await assert.rejects(repo('acme/factory').reader(), /not an App ID/);
  });

  test('refuses an appId that only Number() reads as an id, and builds no reader', async () => {
    for (const appId of [true, '0x10', ' 42 ', '', '1e3', '42.0', 4.2, -4, '-4', '0']) {
      const { built, github } = fakeGithub();
      const repo = repoGithubs({ app: async () => ({ appId }), github: github as never });
      await assert.rejects(repo('acme/factory').reader(), /not an App ID/, `appId ${JSON.stringify(appId)}`);
      assert.deepEqual(built, [], `no reader is built for appId ${JSON.stringify(appId)}`);
    }
  });

  test('takes an App id held as a number', async () => {
    const { built, github } = fakeGithub();
    const repo = repoGithubs({ app: async () => ({ appId: 4242 }), github: github as never });
    await repo('acme/factory').reader();
    assert.equal(built[0]?.appId, 4242);
  });
});
