/**
 * The alarm hook's action (.github/actions/alarm-hook/action.yml): the step a
 * served repo's deploy calls to apply the alarm hook's template as a stack of
 * its own. It masks the hook's URL and key before anything else, applies
 * nothing where either is empty, and passes the key to `aws` in a file under
 * the runner's temporary folder, never in an argument.
 *
 * The tests read the action as YAML, and run its script with bash and a
 * stand-in for `aws` that records its arguments and the parameters file.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'js-yaml';
import { REPO_ROOT } from './helpers/repo-model.ts';

const DIR = resolve(REPO_ROOT, '.github/actions/alarm-hook');
const SCRIPT = join(DIR, 'apply.sh');
const TEMPLATE = join(DIR, 'alarm-hook.cfn.yml');

type Step = { name?: string, shell?: string, env?: Record<string, string>, run?: string, uses?: string };
type Action = { inputs: Record<string, { required?: boolean, default?: string }>, runs: { using: string, steps: Step[] } };

const action = () => yaml.load(readFileSync(join(DIR, 'action.yml'), 'utf8')) as Action;

const TOPIC = 'arn:aws:sns:us-east-1:123456789012:acme-alerts';
const FALLBACK = 'arn:aws:sns:us-east-1:123456789012:acme-alerts-email';
const URL = 'https://receiver.example/hooks/acme/factory/operator-prod';
const EMAIL = 'ops@example.com';
const KEY = 'v1.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const INPUTS = {
  TOPIC_ARN: TOPIC,
  HOOK_URL: URL,
  HOOK_KEY: KEY,
  LABEL: 'prod',
  FALLBACK_TOPIC_ARN: FALLBACK,
  FALLBACK_EMAIL: '',
  STACK_NAME: 'alarm-hook',
};

const URL_NAME = '/acme/factory/governor-hook-url';
const KEY_NAME = '/acme/factory/governor-hook-key';
const NAMES = { ...INPUTS, HOOK_URL: '', HOOK_KEY: '', HOOK_URL_PARAMETER: URL_NAME, HOOK_KEY_PARAMETER: KEY_NAME };

// The stand-in for `aws`: each argument on a line of its own, then a copy of
// the parameters file and its mode, then the exit code the test asked for.
const FAKE_AWS = `#!/usr/bin/env bash
for a in "$@"; do printf '%s\\n' "$a" >> "$FAKE_LOG/args"; done
printf -- '--\\n' >> "$FAKE_LOG/args"
for a in "$@"; do
  case "$a" in
    file://*) f="\${a#file://}"; cp "$f" "$FAKE_LOG/params.json"; { stat -c '%a' "$f" 2>/dev/null || stat -f '%Lp' "$f"; } > "$FAKE_LOG/mode"; printf '%s\\n' "$f" > "$FAKE_LOG/path" ;;
  esac
done
if [ "$1" = ssm ]; then printf '%s\\n' "\${FAKE_FOUND:-2}"; exit 0; fi
exit "\${FAKE_EXIT:-0}"
`;

/** Runs the action's script once, with `env` as its inputs. */
function run(env: Partial<typeof NAMES>, { exit = 0, found = 2 }: { exit?: number, found?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'alarm-hook-action-'));
  const bin = join(root, 'bin');
  const log = join(root, 'log');
  const temp = join(root, 'runner-temp');
  for (const d of [bin, log, temp]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, 'aws'), FAKE_AWS);
  chmodSync(join(bin, 'aws'), 0o755);
  try {
    const result = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        RUNNER_TEMP: temp,
        FAKE_LOG: log,
        FAKE_EXIT: String(exit),
        FAKE_FOUND: String(found),
        ...env,
      },
    });
    const read = (name: string) => (existsSync(join(log, name)) ? readFileSync(join(log, name), 'utf8') : null);
    const argsText = read('args');
    const calls = argsText === null ? [] : argsText.split('--\n').filter(Boolean).map((c) => c.replace(/\n$/, '').split('\n'));
    const params = read('params.json');
    return {
      status: result.status,
      out: `${result.stdout}${result.stderr}`,
      calls,
      params: params === null ? null : JSON.parse(params) as Array<{ ParameterKey: string, ParameterValue: string }>,
      mode: read('mode')?.trim() ?? null,
      path: read('path')?.trim() ?? null,
      leftInTemp: readdirSync(temp),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The value given for each flag of a call: `--stack-name x` reads as `{ '--stack-name': ['x'] }`. */
function flags(call: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let at = '';
  for (const a of call) {
    if (a.startsWith('--')) { at = a; out[at] = []; continue; }
    if (at) out[at]!.push(a);
  }
  return out;
}

describe('fitness: the alarm hook action masks the URL, the key and the address before any other step (public-repo.md)', () => {
  test('its first step masks the URL, the key and the address, read from its inputs through env', () => {
    const [first, ...rest] = action().runs.steps;
    assert.ok(first, 'the action has a first step');
    assert.equal(first.env?.HOOK_URL, '${{ inputs.hook-url }}');
    assert.equal(first.env?.HOOK_KEY, '${{ inputs.hook-key }}');
    assert.match(first.run ?? '', /::add-mask::\$HOOK_URL/);
    assert.match(first.run ?? '', /::add-mask::\$HOOK_KEY/);
    assert.equal(first.env?.FALLBACK_EMAIL, '${{ inputs.fallback-email }}');
    assert.match(first.run ?? '', /::add-mask::\$FALLBACK_EMAIL/);
    for (const step of rest) assert.doesNotMatch(step.run ?? '', /add-mask/, 'only the first step masks');
  });

  test('run as bash, the first step masks each value given, and an empty one not at all', () => {
    const first = action().runs.steps[0]!;
    const out = (env: Record<string, string>) =>
      spawnSync('bash', ['-c', first.run ?? ''], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } }).stdout;
    assert.equal(out({ HOOK_URL: URL, HOOK_KEY: KEY, FALLBACK_EMAIL: EMAIL }), `::add-mask::${URL}\n::add-mask::${KEY}\n::add-mask::${EMAIL}\n`);
    assert.equal(out({ HOOK_URL: '', HOOK_KEY: '', FALLBACK_EMAIL: '' }), '');
  });

  test('no input appears inside a run block as an expression', () => {
    for (const step of action().runs.steps) assert.doesNotMatch(step.run ?? '', /\$\{\{/, step.name ?? 'a step');
  });
});

describe('the alarm hook action', () => {
  test('is a composite action with the inputs the template takes', () => {
    const a = action();
    assert.equal(a.runs.using, 'composite');
    assert.deepEqual(Object.keys(a.inputs).sort(), ['fallback-email', 'fallback-topic-arn', 'hook-key', 'hook-key-parameter', 'hook-url', 'hook-url-parameter', 'label', 'stack-name', 'topic-arn']);
    assert.equal(a.inputs['topic-arn']?.required, true);
    assert.equal(a.inputs.label?.required, true);
    assert.equal(a.inputs['stack-name']?.default, 'alarm-hook');
    assert.notEqual(a.inputs['fallback-topic-arn']?.required, true);
    assert.notEqual(a.inputs['fallback-email']?.required, true);
    assert.equal(a.inputs['fallback-email']?.default, '');
  });

  test('its apply step hands every input to the script through env', () => {
    const steps = action().runs.steps;
    const apply = steps.find((s) => /apply\.sh/.test(s.run ?? ''));
    assert.ok(apply, 'a step runs apply.sh');
    assert.deepEqual(apply.env, {
      TOPIC_ARN: '${{ inputs.topic-arn }}',
      HOOK_URL: '${{ inputs.hook-url }}',
      HOOK_KEY: '${{ inputs.hook-key }}',
      LABEL: '${{ inputs.label }}',
      FALLBACK_TOPIC_ARN: '${{ inputs.fallback-topic-arn }}',
      FALLBACK_EMAIL: '${{ inputs.fallback-email }}',
      STACK_NAME: '${{ inputs.stack-name }}',
      HOOK_URL_PARAMETER: '${{ inputs.hook-url-parameter }}',
      HOOK_KEY_PARAMETER: '${{ inputs.hook-key-parameter }}',
    });
  });

  for (const empty of ['HOOK_URL', 'HOOK_KEY'] as const) {
    test(`with an empty ${empty}, the script applies nothing, says so in one line and passes`, () => {
      const r = run({ ...INPUTS, [empty]: '' });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(r.calls, []);
      assert.equal(r.out.trim().split('\n').length, 1, r.out);
      assert.match(r.out, /no hook/i);
    });
  }

  test('with every input given, it calls aws cloudformation deploy once, with each input under its parameter', () => {
    const r = run(INPUTS);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.calls.length, 1);
    const call = r.calls[0]!;
    assert.deepEqual(call.slice(0, 2), ['cloudformation', 'deploy']);
    const f = flags(call);
    assert.deepEqual(f['--template-file'], [TEMPLATE]);
    assert.deepEqual(f['--stack-name'], ['alarm-hook']);
    assert.deepEqual(f['--capabilities'], ['CAPABILITY_IAM']);
    assert.deepEqual(f['--no-fail-on-empty-changeset'], [], 'an unchanged stack passes');
    assert.deepEqual(f['--parameter-overrides'], [`file://${r.path}`]);
    assert.deepEqual(r.params, [
      { ParameterKey: 'TopicArn', ParameterValue: TOPIC },
      { ParameterKey: 'HookUrl', ParameterValue: URL },
      { ParameterKey: 'HookKey', ParameterValue: KEY },
      { ParameterKey: 'Label', ParameterValue: 'prod' },
      { ParameterKey: 'FallbackTopicArn', ParameterValue: FALLBACK },
      { ParameterKey: 'FallbackEmail', ParameterValue: '' },
      // Empty, so a stack that once had the names drops them: deploy keeps a
      // previous value for a parameter it is not given.
      { ParameterKey: 'HookUrlParameter', ParameterValue: '' },
      { ParameterKey: 'HookKeyParameter', ParameterValue: '' },
    ]);
  });

  test('with an address, it passes it as FallbackEmail, and in no argument', () => {
    const r = run({ ...INPUTS, FALLBACK_TOPIC_ARN: '', FALLBACK_EMAIL: EMAIL });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.params?.find((p) => p.ParameterKey === 'FallbackEmail'), { ParameterKey: 'FallbackEmail', ParameterValue: EMAIL });
    for (const arg of r.calls[0]!) assert.ok(!arg.includes(EMAIL), `the address is in ${arg}`);
  });

  // An address removed from the caller is removed from the stack, which then
  // drops the topic and the subscription it made for it.
  test('with no address, it passes FallbackEmail empty, so a stack that had one drops it', () => {
    const r = run({ ...INPUTS, FALLBACK_EMAIL: '' });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.params?.find((p) => p.ParameterKey === 'FallbackEmail'), { ParameterKey: 'FallbackEmail', ParameterValue: '' });
  });

  test('the stack takes the name it is given', () => {
    const r = run({ ...INPUTS, STACK_NAME: 'acme-alarm-hook' });
    assert.deepEqual(flags(r.calls[0]!)['--stack-name'], ['acme-alarm-hook']);
  });

  // `aws cloudformation deploy` keeps a stack's previous value for a
  // parameter it is not given, so a left-out FallbackTopicArn would keep a
  // fallback topic the caller has since removed.
  test('with no fallback topic, it passes FallbackTopicArn empty, so a stack that had one drops it', () => {
    const r = run({ ...INPUTS, FALLBACK_TOPIC_ARN: '' });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.params?.find((p) => p.ParameterKey === 'FallbackTopicArn'), { ParameterKey: 'FallbackTopicArn', ParameterValue: '' });
  });

  test('a value with quotes, spaces and an equals sign reaches its parameter whole', () => {
    const label = 'a "b" c=d';
    const r = run({ ...INPUTS, LABEL: label });
    assert.equal(r.params?.find((p) => p.ParameterKey === 'Label')?.ParameterValue, label);
  });

  for (const exit of [0, 1]) {
    test(`the key is in no argument, and the parameters file is readable by its owner alone and gone after ${exit ? 'a failure' : 'a pass'}`, () => {
      const r = run(INPUTS, { exit });
      assert.equal(r.status === 0, exit === 0, r.out);
      assert.equal(r.calls.length, 1);
      for (const arg of r.calls[0]!) assert.ok(!arg.includes(KEY.slice(3)), `the key is in ${arg}`);
      assert.equal(r.mode, '600');
      assert.ok(r.path?.includes('runner-temp'), `the file is under the runner's temporary folder: ${r.path}`);
      assert.deepEqual(r.leftInTemp, []);
      assert.ok(!r.out.includes(KEY.slice(3)), 'the key is not printed');
    });
  }

  test('the names are optional inputs, not masked, since they are not secrets', () => {
    const a = action();
    for (const name of ['hook-url-parameter', 'hook-key-parameter']) {
      assert.notEqual(a.inputs[name]?.required, true, name);
      assert.equal(a.inputs[name]?.default, '', name);
    }
    assert.doesNotMatch(a.runs.steps[0]?.run ?? '', /PARAMETER/);
  });

  test('given the two names, it asks Parameter Store whether both exist, then passes the names and no values', () => {
    const r = run(NAMES);
    assert.equal(r.status, 0, r.out);
    assert.equal(r.calls.length, 2, JSON.stringify(r.calls));
    const [ask, deploy] = r.calls as [string[], string[]];
    assert.deepEqual(ask.slice(0, 2), ['ssm', 'describe-parameters']);
    assert.ok(!ask.some((a) => /get-parameter|with-decryption/.test(a)), 'it reads no value');
    const filters = flags(ask)['--parameter-filters']?.join(' ') ?? '';
    assert.ok(filters.includes(URL_NAME) && filters.includes(KEY_NAME), filters);
    // Text output applies the query to each page, so a count split over
    // pages would print a line per page. JSON output counts the whole result.
    assert.deepEqual(flags(ask)['--output'], ['json']);
    assert.deepEqual(deploy.slice(0, 2), ['cloudformation', 'deploy']);
    assert.deepEqual(r.params, [
      { ParameterKey: 'TopicArn', ParameterValue: TOPIC },
      { ParameterKey: 'HookUrl', ParameterValue: '' },
      { ParameterKey: 'HookKey', ParameterValue: '' },
      { ParameterKey: 'Label', ParameterValue: 'prod' },
      { ParameterKey: 'FallbackTopicArn', ParameterValue: FALLBACK },
      { ParameterKey: 'FallbackEmail', ParameterValue: '' },
      { ParameterKey: 'HookUrlParameter', ParameterValue: URL_NAME },
      { ParameterKey: 'HookKeyParameter', ParameterValue: KEY_NAME },
    ]);
  });

  for (const found of [0, 1]) {
    test(`given the two names and ${found} of them in Parameter Store, it applies nothing, says so in one line and passes`, () => {
      const r = run(NAMES, { found });
      assert.equal(r.status, 0, r.out);
      assert.equal(r.calls.length, 1);
      assert.deepEqual(r.calls[0]!.slice(0, 2), ['ssm', 'describe-parameters']);
      assert.equal(r.out.trim().split('\n').length, 1, r.out);
      assert.match(r.out, /Parameter Store/);
    });
  }

  const mixes: Array<[string, Partial<typeof NAMES>]> = [
    ['both ways', { ...NAMES, HOOK_URL: URL, HOOK_KEY: KEY }],
    ['a URL and a key name', { ...NAMES, HOOK_URL: URL, HOOK_URL_PARAMETER: '' }],
    ['a key and a URL name', { ...NAMES, HOOK_KEY: KEY, HOOK_KEY_PARAMETER: '' }],
    ['one name alone', { ...NAMES, HOOK_KEY_PARAMETER: '' }],
    ['the same name twice', { ...NAMES, HOOK_KEY_PARAMETER: URL_NAME }],
  ];
  for (const [name, env] of mixes) {
    test(`given ${name}, it fails with a message that says so, and calls aws not at all`, () => {
      const r = run(env);
      assert.notEqual(r.status, 0, r.out);
      assert.deepEqual(r.calls, []);
      assert.match(r.out, /hook-url-parameter/);
      assert.match(r.out, /hook-key-parameter/);
      assert.ok(!r.out.includes(KEY.slice(3)), 'the key is not printed');
    });
  }
});
