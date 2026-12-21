/**
 * The alarm hook's stack template (.github/actions/alarm-hook/alarm-hook.cfn.yml):
 * a function, inline in the template, that takes the notifications of an SNS
 * topic and fires a repo's hook, and sends what governor does not accept to
 * an optional fallback topic.
 *
 * The tests read the function's code out of the template and run it in a
 * fresh context, with its HTTP call, its SNS publish, its clock and its
 * timers faked at their boundary. The signature is checked with the
 * receiver's own verifyHook, and against the known answer in
 * test/dispatch-hook.test.ts.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { hookKey, readSignature, verifyHook } from '../dispatch/webhook/hook.mjs';
import { ACCOUNT_ID_PLACEHOLDER, loadTemplate } from './helpers/cfn.ts';
import { REPO_ROOT } from './helpers/repo-model.ts';

const PATH = '.github/actions/alarm-hook/alarm-hook.cfn.yml';
const template = () => loadTemplate(resolve(REPO_ROOT, PATH), { 'AWS::AccountId': ACCOUNT_ID_PLACEHOLDER, 'AWS::Region': 'us-east-1' });
const code = () => String(template().Resources.Function?.Properties?.Code?.ZipFile ?? '');

// The known answer in test/dispatch-hook.test.ts.
const SECRET = 'hook-secret-fake';
const REPO = 'acme/factory';
const HOOK = 'operator-prod';
const KEY = hookKey(SECRET, REPO, HOOK, 1);
const T = 1790000000;

const FALLBACK = `arn:aws:sns:us-east-1:${ACCOUNT_ID_PLACEHOLDER}:acme-alerts-fallback`;
const ENV = {
  HOOK_URL: `https://receiver.example/hooks/${REPO}/${HOOK}`,
  HOOK_KEY: `v1.${KEY}`,
  LABEL: 'prod',
  FALLBACK_TOPIC_ARN: FALLBACK,
};

type Answer = number | 'none';
type Request = { url: string, method: string, headers: Record<string, string>, body: string, signal: unknown, redirect?: string };
type Log = { level: string, line: string };

/** Runs the template's function once over `event`. Each request takes the next answer, then 202. */
async function run(event: unknown, { env = {}, answers = [], tick = 0 }: { env?: Partial<typeof ENV>, answers?: Answer[], tick?: number } = {}) {
  const requests: Request[] = [];
  const published: Array<Record<string, unknown>> = [];
  const logs: Log[] = [];
  const queue = [...answers];
  const fetch = async (url: string, init: Omit<Request, 'url'>) => {
    requests.push({ url, ...init });
    const answer = queue.shift() ?? 202;
    if (answer === 'none') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    return { status: answer };
  };
  class PublishCommand { input: Record<string, unknown>; constructor(input: Record<string, unknown>) { this.input = input; } }
  class SNSClient { async send(command: PublishCommand) { published.push(command.input); return {}; } }
  const modules: Record<string, unknown> = { 'node:crypto': crypto, '@aws-sdk/client-sns': { SNSClient, PublishCommand } };
  const require = (name: string) => {
    if (!(name in modules)) throw new Error(`the function requires ${name}`);
    return modules[name];
  };
  const record = (level: string) => (...args: unknown[]) => { logs.push({ level, line: args.map(String).join(' ') }); };
  const console = { log: record('info'), info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  // The clock moves `tick` seconds each time the code reads it.
  let reads = 0;
  class FixedDate extends Date { static override now() { return (T + tick * reads++) * 1000; } }
  const module = { exports: {} as { handler?: (event: unknown) => Promise<unknown> } };
  vm.runInNewContext(code(), {
    module, exports: module.exports, require, fetch, console, AbortSignal,
    Date: FixedDate,
    setTimeout: (f: () => void) => setImmediate(f),
    process: { env: { ...ENV, ...env } },
  });
  assert.equal(typeof module.exports.handler, 'function', 'the code exports a handler');
  await module.exports.handler!(event);
  return { requests, published, logs };
}

const alarm = (over: Record<string, unknown> = {}) => ({
  Records: [{
    EventSource: 'aws:sns',
    Sns: {
      Subject: 'ALARM: "api-5xx" in US East (N. Virginia)',
      Message: JSON.stringify({
        AlarmName: 'api-5xx',
        AlarmDescription: 'Read the api log group and find the failing route.',
        NewStateValue: 'ALARM',
        NewStateReason: 'Threshold Crossed: 1 datapoint [12.0] was greater than the threshold (5.0).',
        OldStateValue: 'OK',
        ...over,
      }),
    },
  }],
});

const notice = (Subject: string | undefined, Message: string) => ({
  Records: [{ EventSource: 'aws:sns', Sns: { ...(Subject === undefined ? {} : { Subject }), Message } }],
});

const textOf = (request: Request | undefined) => JSON.parse(String(request?.body)).text as string;

describe('the alarm hook: what it sends', () => {
  test('a CloudWatch alarm that changed to ALARM sends one signed request holding the label, name, reason and description', async () => {
    const { requests, published } = await run(alarm());
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request?.url, ENV.HOOK_URL);
    assert.equal(request?.method, 'POST');
    assert.equal(request?.headers['content-type'], 'application/json');
    assert.ok(request?.signal, 'the request carries a timeout signal');
    const body = JSON.parse(String(request?.body));
    assert.deepEqual(Object.keys(body), ['text']);
    for (const part of ['prod', 'api-5xx', 'Threshold Crossed', 'Read the api log group']) assert.ok(body.text.includes(part), part);
    const signature = readSignature(request?.headers['governor-signature']);
    assert.ok(signature, 'the header reads');
    assert.ok(verifyHook(SECRET, { repo: REPO, hook: HOOK }, signature, Buffer.from(String(request?.body))));
    assert.deepEqual(published, []);
  });

  test('for the known answer\'s secret, repo, hook, body and time, it sends that test\'s header', async () => {
    const { requests } = await run(notice('api 5xx', ''), { env: { LABEL: 'ALARM' } });
    assert.equal(requests[0]?.body, '{"text":"ALARM: api 5xx"}');
    assert.equal(requests[0]?.headers['governor-signature'], 'v=1,t=1790000000,sha256=c1e2dcef847df26ed853c9e8d28795ab208bc950307acd3248c7eaa1c88180ee');
  });

  test('a long alarm stays under 2,000 characters, the description cut and marked before the reason', async () => {
    const reason = 'r'.repeat(1023);
    const description = 'd'.repeat(1024);
    const { requests } = await run(alarm({ NewStateReason: reason, AlarmDescription: description }));
    const text = textOf(requests[0]);
    assert.ok(text.length < 2000, `${text.length} characters`);
    assert.ok(text.includes(reason), 'the reason is whole');
    assert.ok(text.includes('d'.repeat(100)), 'some of the description is kept');
    assert.ok(!text.includes(description), 'the description is cut');
    assert.match(text, /d\s*\[cut\]$/);
  });

  test('an alarm with no description and a long reason marks one cut, in the reason, and none for the missing description', async () => {
    const { requests } = await run(alarm({ NewStateReason: 'r'.repeat(3000), AlarmDescription: '' }));
    const text = textOf(requests[0]);
    assert.ok(text.length < 2000, `${text.length} characters`);
    assert.equal(text.split('[cut]').length - 1, 1, text.slice(-40));
    assert.match(text, /r \[cut\]$/);
  });

  test('a change to OK or to insufficient data sends nothing and publishes nothing', async () => {
    for (const state of ['OK', 'INSUFFICIENT_DATA']) {
      const { requests, published } = await run(alarm({ NewStateValue: state, OldStateValue: 'ALARM' }));
      assert.deepEqual([requests.length, published.length], [0, 0], state);
    }
  });

  test('a notification that is not a CloudWatch alarm is sent as its subject and message, cut the same way', async () => {
    const { requests } = await run(notice('Rollback failed', 'The deploy of api could not roll back.'));
    const text = textOf(requests[0]);
    assert.ok(text.startsWith('prod'), text);
    assert.ok(text.includes('Rollback failed'), text);
    assert.ok(text.includes('The deploy of api could not roll back.'), text);
    const long = await run(notice('Rollback failed', 'm'.repeat(5000)));
    const cut = textOf(long.requests[0]);
    assert.ok(cut.length < 2000 && cut.includes('Rollback failed') && cut.endsWith('[cut]'), `${cut.length}`);
  });
});

describe('the alarm hook: what it does with each answer', () => {
  test('202 publishes nothing to the fallback topic, and logs the fire at info', async () => {
    const { requests, published, logs } = await run(alarm(), { answers: [202] });
    assert.equal(requests.length, 1);
    assert.deepEqual(published, []);
    assert.ok(logs.some((l) => l.level === 'info' && l.line.includes('202')), JSON.stringify(logs));
  });

  test('401, 400, 404, 413 and 200 each publish one message to the fallback topic, with no second request', async () => {
    for (const status of [401, 400, 404, 413, 200]) {
      const { requests, published } = await run(alarm(), { answers: [status] });
      assert.equal(requests.length, 1, String(status));
      assert.equal(published.length, 1, String(status));
      const [message] = published;
      assert.equal(message?.TopicArn, FALLBACK);
      assert.ok(String(message?.Message).includes(String(status)), String(status));
      assert.ok(String(message?.Message).includes(textOf(requests[0])), 'the text the hook would have had');
      assert.ok(String(message?.Subject).length <= 100);
    }
  });

  test('429, a 5xx and no answer are tried again, then publish one message to the fallback topic', async () => {
    for (const answer of [429, 503, 500, 'none'] as const) {
      const { requests, published } = await run(alarm(), { answers: [answer, answer, answer, answer, answer] });
      assert.ok(requests.length > 1, `${answer} is tried again`);
      assert.equal(published.length, 1, String(answer));
      assert.equal(published[0]?.TopicArn, FALLBACK);
      assert.ok(String(published[0]?.Message).includes(answer === 'none' ? 'no answer' : String(answer)), String(published[0]?.Message));
    }
  });

  test('a try again resends the same signed bytes, so the queue drops it as one fire even as the clock moves', async () => {
    const { requests } = await run(alarm(), { answers: ['none', 503, 202], tick: 7 });
    assert.equal(requests.length, 3);
    for (const request of requests.slice(1)) {
      assert.equal(request.body, requests[0]?.body);
      assert.equal(request.headers['governor-signature'], requests[0]?.headers['governor-signature']);
    }
  });

  test('a redirect is not followed: it goes to the fallback topic at once, like any other refusal', async () => {
    const { requests, published } = await run(alarm(), { answers: [307] });
    assert.equal(requests[0]?.redirect, 'manual');
    assert.equal(requests.length, 1);
    assert.equal(published.length, 1);
    assert.ok(String(published[0]?.Message).includes('307'));
  });

  test('an answer that clears on a later try publishes nothing', async () => {
    const { requests, published } = await run(alarm(), { answers: [503, 202] });
    assert.equal(requests.length, 2);
    assert.deepEqual(published, []);
  });

  test('with no fallback topic, each refusal logs at error and publishes nothing', async () => {
    for (const answers of [[401], [400], [404], [413], [200], [429, 429, 429, 429], [503, 503, 503, 503], ['none', 'none', 'none', 'none']] as Answer[][]) {
      const { published, logs } = await run(alarm(), { env: { FALLBACK_TOPIC_ARN: '' }, answers });
      assert.deepEqual(published, [], String(answers));
      const errors = logs.filter((l) => l.level === 'error');
      assert.equal(errors.length, 1, String(answers));
      assert.ok(errors[0]?.line.includes('api-5xx'), 'the error line says which alarm fired');
    }
  });

  test('a key that is not v<version>.<hex> sends no request, and is handled as a refusal', async () => {
    for (const bad of ['', KEY, `v1.${KEY.slice(1)}`, `v0.${KEY}`, `v1.${KEY.toUpperCase()}`, `v1.${KEY} `, 'v1.zz']) {
      const withFallback = await run(alarm(), { env: { HOOK_KEY: bad } });
      assert.equal(withFallback.requests.length, 0, bad);
      assert.equal(withFallback.published.length, 1, bad);
      const without = await run(alarm(), { env: { HOOK_KEY: bad, FALLBACK_TOPIC_ARN: '' } });
      assert.equal(without.requests.length, 0, bad);
      assert.deepEqual(without.published, []);
      assert.equal(without.logs.filter((l) => l.level === 'error').length, 1, bad);
    }
  });

  test('no log line and no fallback message holds the key', async () => {
    const runs = await Promise.all([
      run(alarm(), { answers: [202] }),
      run(alarm(), { answers: [401] }),
      run(alarm(), { answers: ['none', 'none', 'none', 'none'] }),
      run(alarm(), { env: { FALLBACK_TOPIC_ARN: '' }, answers: [503, 503, 503, 503] }),
      run(alarm({ NewStateValue: 'OK' })),
      run(alarm(), { env: { HOOK_KEY: `v1.${KEY.slice(2)}` } }),
    ]);
    const written = runs.flatMap((r) => [...r.logs.map((l) => l.line), ...r.published.map((p) => JSON.stringify(p))]);
    assert.ok(written.length > 0);
    for (const line of written) assert.ok(!line.includes(KEY.slice(2, 40)), line);
  });
});

// --- The template ------------------------------------------------------------

type Json = unknown;
const PSEUDO = new Set(['AWS::AccountId', 'AWS::Region', 'AWS::Partition', 'AWS::StackName', 'AWS::StackId', 'AWS::NoValue', 'AWS::URLSuffix']);

/** Every node of a parsed template, depth first. */
function* nodes(value: Json): Generator<Json> {
  yield value;
  if (Array.isArray(value)) for (const v of value) yield* nodes(v);
  else if (value !== null && typeof value === 'object') for (const v of Object.values(value)) yield* nodes(v);
}

/**
 * The template under one set of parameter values, its conditions and
 * `Fn::If`s resolved, and each resource and output whose condition is false
 * left out. An optional parameter not named is empty, its default.
 */
function resolved(given: Record<string, string>): Record<string, any> {
  const params: Record<string, string> = { FallbackTopicArn: '', FallbackEmail: '', HookUrlParameter: '', HookKeyParameter: '', ...given };
  const tpl = template() as Record<string, any>;
  const noValue = (v: Json) => v !== null && typeof v === 'object' && (v as Record<string, Json>).Ref === 'AWS::NoValue';
  const value = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(value).filter((v) => !noValue(v));
    if (node === null || typeof node !== 'object') return node;
    const o = node as Record<string, Json>;
    if ('Ref' in o && typeof o.Ref === 'string' && o.Ref in params) return params[o.Ref];
    if ('Fn::Equals' in o) { const [a, b] = value(o['Fn::Equals']) as Json[]; return a === b; }
    if ('Fn::Not' in o) return !(value(o['Fn::Not']) as Json[])[0];
    if ('Fn::And' in o) return (value(o['Fn::And']) as Json[]).every(Boolean);
    if ('Fn::Or' in o) return (value(o['Fn::Or']) as Json[]).some(Boolean);
    if ('Condition' in o && Object.keys(o).length === 1) return value(tpl.Conditions[o.Condition as string]);
    if ('Fn::If' in o) {
      const [name, yes, no] = o['Fn::If'] as [string, Json, Json];
      return value(value(tpl.Conditions[name]) ? yes : no);
    }
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, value(v)]).filter(([, v]) => !noValue(v)));
  };
  const out = value(tpl) as Record<string, any>;
  for (const section of ['Resources', 'Outputs']) {
    const kept = Object.entries((tpl[section] ?? {}) as Record<string, { Condition?: string }>)
      .filter(([, r]) => r.Condition === undefined || value(tpl.Conditions[r.Condition]))
      .map(([id]) => [id, out[section][id]]);
    out[section] = Object.fromEntries(kept);
  }
  return out;
}

/** Whether every assertion of the template's rule `name` holds for `params`. */
function ruleHolds(name: string, params: Record<string, string>): boolean {
  const rule = (template() as Record<string, any>).Rules?.[name];
  assert.ok(rule, `the template has the rule ${name}`);
  const value = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(value);
    if (node === null || typeof node !== 'object') return node;
    const o = node as Record<string, Json>;
    if ('Ref' in o) { assert.ok(String(o.Ref) in params, `Ref ${o.Ref}`); return params[String(o.Ref)]!; }
    if ('Fn::Equals' in o) { const [a, b] = value(o['Fn::Equals']) as Json[]; return a === b; }
    if ('Fn::Not' in o) return !(value(o['Fn::Not']) as Json[])[0];
    if ('Fn::And' in o) return (value(o['Fn::And']) as Json[]).every(Boolean);
    if ('Fn::Or' in o) return (value(o['Fn::Or']) as Json[]).some(Boolean);
    throw new Error(`the rule uses ${Object.keys(o).join(', ')}, which this reader does not know`);
  };
  if (rule.RuleCondition !== undefined && !value(rule.RuleCondition)) return true;
  return (rule.Assertions as Array<{ Assert: Json }>).every((a) => value(a.Assert) === true);
}

// A hook given its URL and key as values, the way since 1.0.0.
const VALUES_WAY = { HookUrl: ENV.HOOK_URL, HookKey: ENV.HOOK_KEY, HookUrlParameter: '', HookKeyParameter: '' };

const statementsOf = (tpl: Record<string, any>) => (tpl.Resources.Role.Properties.Policies ?? [])
  .flatMap((p: any) => p.PolicyDocument.Statement as Array<{ Action: string | string[], Resource: Json }>);
const actionsOf = (tpl: Record<string, any>) => statementsOf(tpl).flatMap((s: { Action: string | string[] }) => [s.Action].flat());

describe('the alarm hook: the template', () => {
  test(`${PATH} parses under the CloudFormation schema the other stacks load with, and every reference resolves`, () => {
    const tpl = template() as Record<string, any>;
    assert.equal(tpl.AWSTemplateFormatVersion, '2010-09-09');
    const params = new Set(Object.keys(tpl.Parameters ?? {}));
    const resources = new Set(Object.keys(tpl.Resources ?? {}));
    const conditions = new Set(Object.keys(tpl.Conditions ?? {}));
    for (const node of nodes(tpl)) {
      if (node === null || typeof node !== 'object' || Array.isArray(node)) continue;
      const o = node as Record<string, Json>;
      if (typeof o.Ref === 'string') assert.ok(params.has(o.Ref) || resources.has(o.Ref) || PSEUDO.has(o.Ref), `Ref ${o.Ref}`);
      if (Array.isArray(o['Fn::GetAtt'])) assert.ok(resources.has(String(o['Fn::GetAtt'][0])), `GetAtt ${o['Fn::GetAtt']}`);
      if (Array.isArray(o['Fn::If'])) assert.ok(conditions.has(String(o['Fn::If'][0])), `If ${o['Fn::If'][0]}`);
      if (typeof o.Condition === 'string') assert.ok(conditions.has(o.Condition), `Condition ${o.Condition}`);
      for (const key of Object.keys(o)) if (key.startsWith('Fn::')) assert.ok(['Fn::GetAtt', 'Fn::If', 'Fn::Not', 'Fn::Equals', 'Fn::And', 'Fn::Or', 'Fn::Sub'].includes(key), key);
    }
    for (const [id, r] of Object.entries(tpl.Resources as Record<string, { Type: string }>)) assert.match(r.Type, /^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/, id);
    // A short-form tag would stop the plain YAML read every file under
    // .github/actions gets (test/action-pins.test.ts).
    assert.doesNotMatch(readFileSync(resolve(REPO_ROOT, PATH), 'utf8'), /^[^#\n]*:\s*!\w/m);
  });

  test('its parameters: the topic, the hook\'s URL, the key as NoEcho, a label, an optional fallback topic and an optional address as NoEcho', () => {
    const p = template().Parameters ?? {};
    assert.deepEqual(Object.keys(p).sort(), ['FallbackEmail', 'FallbackTopicArn', 'HookKey', 'HookKeyParameter', 'HookUrl', 'HookUrlParameter', 'Label', 'TopicArn']);
    assert.equal((p.HookKey as { NoEcho?: unknown }).NoEcho, true);
    assert.equal((p.FallbackEmail as { NoEcho?: unknown }).NoEcho, true);
    assert.equal(p.FallbackTopicArn?.Default, '');
    assert.equal(p.FallbackEmail?.Default, '');
    const pattern = new RegExp(String((p.FallbackEmail as { AllowedPattern?: string }).AllowedPattern));
    for (const ok of ['', 'ops@example.com']) assert.match(ok, pattern, ok);
    for (const bad of ['ops', 'ops@', '@example.com', 'ops@example.com other@example.com']) assert.doesNotMatch(bad, pattern, bad);
    for (const name of ['TopicArn', 'HookUrl', 'HookKey', 'Label']) assert.equal(p[name]?.Default, undefined, name);
  });

  test('the function\'s code fits inline, under 4,096 characters', () => {
    assert.ok(code().length > 0);
    assert.ok(code().length <= 4096, `${code().length} characters`);
  });

  test('it holds the function, its role, its log group with a retention, its subscription and SNS\'s permission to invoke it', () => {
    const tpl = resolved({ TopicArn: 'topic' });
    const types = Object.fromEntries(Object.entries(tpl.Resources as Record<string, { Type: string }>).map(([id, r]) => [id, r.Type]));
    assert.deepEqual(types, {
      Function: 'AWS::Lambda::Function',
      Role: 'AWS::IAM::Role',
      LogGroup: 'AWS::Logs::LogGroup',
      Subscription: 'AWS::SNS::Subscription',
      InvokePermission: 'AWS::Lambda::Permission',
      InvokeConfig: 'AWS::Lambda::EventInvokeConfig',
    });
    const r = tpl.Resources;
    assert.ok(Number(r.LogGroup.Properties.RetentionInDays) > 0);
    assert.deepEqual(r.Function.Properties.LoggingConfig, { LogGroup: { Ref: 'LogGroup' } });
    assert.equal(r.Subscription.Properties.Protocol, 'lambda');
    assert.equal(r.Subscription.Properties.TopicArn, 'topic');
    assert.equal(r.InvokePermission.Properties.Principal, 'sns.amazonaws.com');
    assert.equal(r.InvokePermission.Properties.SourceArn, 'topic');
    assert.equal(r.InvokePermission.Properties.Action, 'lambda:InvokeFunction');
    // The function tries again itself, so AWS does not: a second invocation
    // would send the request again and could reach the fallback twice.
    assert.equal(r.InvokeConfig.Properties.MaximumRetryAttempts, 0);
    // Three tries of 10 seconds and the waits between them fit.
    assert.ok(Number(r.Function.Properties.Timeout) >= 45);
    assert.deepEqual(r.Function.Properties.Environment.Variables, {
      HOOK_URL: { Ref: 'HookUrl' },
      HOOK_KEY: { Ref: 'HookKey' },
      LABEL: { Ref: 'Label' },
      FALLBACK_TOPIC_ARN: '',
    });
    assert.deepEqual(tpl.Outputs, {});
  });

  test('with no fallback topic the role may publish nowhere; with one it may publish there alone, and it is the failure destination', () => {
    const without = resolved({ TopicArn: 'topic' });
    assert.ok(!actionsOf(without).some((a: string) => a.startsWith('sns:')), JSON.stringify(actionsOf(without)));
    assert.equal(without.Resources.InvokeConfig.Properties.DestinationConfig, undefined);
    assert.equal(without.Resources.Function.Properties.Environment.Variables.FALLBACK_TOPIC_ARN, '');

    const withTopic = resolved({ TopicArn: 'topic', FallbackTopicArn: 'fallback' });
    const publish = statementsOf(withTopic).filter((s: { Action: string | string[] }) => [s.Action].flat().some((a) => a.startsWith('sns:')));
    assert.deepEqual(publish.map((s: { Action: Json, Resource: Json }) => [s.Action, s.Resource]), [['sns:Publish', 'fallback']]);
    assert.deepEqual(withTopic.Resources.InvokeConfig.Properties.DestinationConfig, { OnFailure: { Destination: 'fallback' } });
    assert.equal(withTopic.Resources.Function.Properties.Environment.Variables.FALLBACK_TOPIC_ARN, 'fallback');

    for (const tpl of [without, withTopic]) {
      for (const a of actionsOf(tpl)) assert.ok(a === 'sns:Publish' || a.startsWith('logs:'), a);
      const types = Object.values(tpl.Resources as Record<string, { Type: string, Properties: Record<string, Json> }>);
      assert.ok(!types.some((r) => r.Type === 'AWS::SNS::Topic'), 'the stack makes no topic');
      assert.ok(!types.some((r) => r.Type === 'AWS::SNS::Subscription' && r.Properties.Protocol === 'email'), 'the stack makes no email subscription');
      assert.deepEqual(tpl.Outputs, {});
    }
  });

  test('with an address, the stack makes a topic and an email subscription to it; the role may publish there alone, and it is the failure destination', () => {
    const tpl = resolved({ TopicArn: 'topic', FallbackEmail: 'ops@example.com' });
    const r = tpl.Resources as Record<string, { Type: string, Properties: Record<string, any> }>;
    const topics = Object.entries(r).filter(([, x]) => x.Type === 'AWS::SNS::Topic');
    assert.equal(topics.length, 1, 'one topic');
    const [topicId] = topics[0]!;
    const ref = { Ref: topicId };
    const emails = Object.values(r).filter((x) => x.Type === 'AWS::SNS::Subscription' && x.Properties.Protocol === 'email');
    assert.equal(emails.length, 1, 'one email subscription');
    assert.deepEqual(emails[0]!.Properties, { Protocol: 'email', TopicArn: ref, Endpoint: 'ops@example.com' });

    const publish = statementsOf(tpl).filter((s: { Action: string | string[] }) => [s.Action].flat().some((a) => a.startsWith('sns:')));
    assert.deepEqual(publish.map((s: { Action: Json, Resource: Json }) => [s.Action, s.Resource]), [['sns:Publish', ref]]);
    assert.deepEqual(r.InvokeConfig!.Properties.DestinationConfig, { OnFailure: { Destination: ref } });
    assert.deepEqual(r.Function!.Properties.Environment.Variables.FALLBACK_TOPIC_ARN, ref);
    for (const a of actionsOf(tpl)) assert.ok(a === 'sns:Publish' || a.startsWith('logs:'), a);

    // The stack outputs the topic it made, and only that.
    assert.deepEqual(Object.values(tpl.Outputs).map((o: any) => o.Value), [ref]);
  });

  test('with an address, the function publishes its fallback message to the topic the stack made', async () => {
    const tpl = resolved({ TopicArn: 'topic', FallbackEmail: 'ops@example.com' });
    const made = `arn:aws:sns:us-east-1:${ACCOUNT_ID_PLACEHOLDER}:alarm-hook-FallbackTopic-ABC123`;
    const variable = tpl.Resources.Function.Properties.Environment.Variables.FALLBACK_TOPIC_ARN as { Ref: string };
    assert.equal(tpl.Resources[variable.Ref]?.Type, 'AWS::SNS::Topic', 'the function reads the topic the stack made');
    const { published } = await run(alarm(), { env: { FALLBACK_TOPIC_ARN: made }, answers: [401] });
    assert.equal(published.length, 1);
    assert.equal(published[0]?.TopicArn, made);
  });

  test('applying the stack with both an address and a fallback topic is refused by a rule that names both', () => {
    const rules = (template() as Record<string, any>).Rules ?? {};
    const refusing = Object.keys(rules).filter((name) => !ruleHolds(name, { ...VALUES_WAY, FallbackEmail: 'ops@example.com', FallbackTopicArn: 'fallback' }));
    assert.equal(refusing.length, 1, 'one rule refuses both');
    const name = refusing[0]!;
    for (const params of [
      { FallbackEmail: '', FallbackTopicArn: '' },
      { FallbackEmail: 'ops@example.com', FallbackTopicArn: '' },
      { FallbackEmail: '', FallbackTopicArn: 'fallback' },
    ]) assert.ok(ruleHolds(name, { ...VALUES_WAY, ...params }), JSON.stringify(params));
    for (const a of rules[name].Assertions as Array<{ AssertDescription?: string }>) {
      assert.match(a.AssertDescription ?? '', /FallbackEmail/);
      assert.match(a.AssertDescription ?? '', /FallbackTopicArn/);
    }
  });
});

// --- Parameter Store ---------------------------------------------------------

const URL_NAME = '/acme/factory/governor-hook-url';
const KEY_NAME = '/acme/factory/governor-hook-key';
const KEY_2 = hookKey(SECRET, REPO, HOOK, 2);
const NAMES_ENV = { HOOK_URL_PARAMETER: URL_NAME, HOOK_KEY_PARAMETER: KEY_NAME, LABEL: 'prod', FALLBACK_TOPIC_ARN: FALLBACK };

type Store = { values: Record<string, string>, fails?: boolean };

/**
 * One warm function, given the two names: its handler can be called again,
 * as AWS calls a warm one, with the clock moved between calls. Parameter
 * Store is faked at its client, and records each read.
 */
function warm(store: Store, { env = {} }: { env?: Record<string, string> } = {}) {
  const requests: Request[] = [];
  const published: Array<Record<string, unknown>> = [];
  const logs: Log[] = [];
  const reads: Array<Record<string, unknown>> = [];
  let queue: Answer[] = [];
  let now = T * 1000;
  const fetch = async (url: string, init: Omit<Request, 'url'>) => {
    requests.push({ url, ...init });
    const answer = queue.shift() ?? 202;
    if (answer === 'none') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    return { status: answer };
  };
  class PublishCommand { input: Record<string, unknown>; constructor(input: Record<string, unknown>) { this.input = input; } }
  class SNSClient { async send(command: PublishCommand) { published.push(command.input); return {}; } }
  class GetParametersCommand { input: { Names: string[], WithDecryption?: boolean }; constructor(input: { Names: string[], WithDecryption?: boolean }) { this.input = input; } }
  class SSMClient {
    async send(command: GetParametersCommand) {
      reads.push(command.input);
      if (store.fails) throw Object.assign(new Error('not authorized to perform ssm:GetParameters'), { name: 'AccessDeniedException' });
      const names = command.input.Names;
      return {
        Parameters: names.filter((n) => n in store.values).map((n) => ({ Name: n, Type: n === KEY_NAME ? 'SecureString' : 'String', Value: store.values[n] })),
        InvalidParameters: names.filter((n) => !(n in store.values)),
      };
    }
  }
  const modules: Record<string, unknown> = {
    'node:crypto': crypto,
    '@aws-sdk/client-sns': { SNSClient, PublishCommand },
    '@aws-sdk/client-ssm': { SSMClient, GetParametersCommand },
  };
  const require = (name: string) => {
    if (!(name in modules)) throw new Error(`the function requires ${name}`);
    return modules[name];
  };
  const record = (level: string) => (...args: unknown[]) => { logs.push({ level, line: args.map(String).join(' ') }); };
  const console = { log: record('info'), info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
  class Clock extends Date { static override now() { return now; } }
  const module = { exports: {} as { handler?: (event: unknown) => Promise<unknown> } };
  vm.runInNewContext(code(), {
    module, exports: module.exports, require, fetch, console, AbortSignal,
    Date: Clock,
    setTimeout: (f: () => void) => setImmediate(f),
    process: { env: { ...NAMES_ENV, ...env } },
  });
  return {
    requests, published, logs, reads,
    /** Calls the handler once with `event`; each request takes the next answer, then 202. */
    fire: async (event: unknown, answers: Answer[] = []) => { queue = [...answers]; await module.exports.handler!(event); },
    later: (seconds: number) => { now += seconds * 1000; },
  };
}

const stored = (key = `v1.${KEY}`): Store => ({ values: { [URL_NAME]: ENV.HOOK_URL, [KEY_NAME]: key } });
const signedWith = (request: Request | undefined, version: number) => {
  const signature = readSignature(request?.headers['governor-signature']);
  assert.ok(signature, 'the header reads');
  assert.equal(signature.version, version);
  return verifyHook(SECRET, { repo: REPO, hook: HOOK }, signature, Buffer.from(String(request?.body)));
};

describe('the alarm hook: the URL and key from Parameter Store', () => {
  test('given the two names, an alarm sends one request to the URL parameter\'s value, signed with the key parameter\'s value', async () => {
    const f = warm(stored());
    await f.fire(alarm());
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0]?.url, ENV.HOOK_URL);
    assert.ok(signedWith(f.requests[0], 1), 'verifyHook accepts it');
    assert.deepEqual(f.published, []);
    assert.equal(f.reads.length, 1);
    assert.deepEqual([...(f.reads[0]?.Names as string[])].sort(), [KEY_NAME, URL_NAME].sort());
    assert.equal(f.reads[0]?.WithDecryption, true, 'the key is a SecureString');
  });

  test('a second alarm inside five minutes reads Parameter Store no second time; one after it reads again', async () => {
    const f = warm(stored());
    await f.fire(alarm());
    f.later(299);
    await f.fire(alarm());
    assert.equal(f.reads.length, 1);
    f.later(2);
    await f.fire(alarm());
    assert.equal(f.reads.length, 2);
    assert.equal(f.requests.length, 3);
  });

  test('after a 401 it reads both parameters again and tries once more, with the new key; a 202 then publishes nothing', async () => {
    const store = stored();
    const f = warm(store);
    await f.fire(alarm());
    store.values[KEY_NAME] = `v2.${KEY_2}`;
    await f.fire(alarm(), [401, 202]);
    assert.equal(f.reads.length, 2, 'read again after the 401');
    assert.equal(f.requests.length, 3);
    assert.ok(signedWith(f.requests[1], 1), 'the first try used the kept key');
    assert.ok(signedWith(f.requests[2], 2), 'the second try used the key read again');
    assert.deepEqual(f.published, []);
  });

  test('a second 401 goes to the fallback once, and to one error line where there is none', async () => {
    const f = warm(stored());
    await f.fire(alarm(), [401, 401]);
    assert.equal(f.reads.length, 2);
    assert.equal(f.requests.length, 2);
    assert.equal(f.published.length, 1);
    assert.ok(String(f.published[0]?.Message).includes('401'));

    const without = warm(stored(), { env: { FALLBACK_TOPIC_ARN: '' } });
    await without.fire(alarm(), [401, 401]);
    assert.equal(without.requests.length, 2);
    assert.deepEqual(without.published, []);
    assert.equal(without.logs.filter((l) => l.level === 'error').length, 1);
  });

  test('a 400 is not read again: only a 401 might be a new key', async () => {
    const f = warm(stored());
    await f.fire(alarm(), [400]);
    assert.deepEqual([f.reads.length, f.requests.length, f.published.length], [1, 1, 1]);
  });

  test('a parameter that does not exist, or cannot be read, sends no request and goes to the fallback, or to an error line', async () => {
    const missingKey: Store = { values: { [URL_NAME]: ENV.HOOK_URL } };
    const missingUrl: Store = { values: { [KEY_NAME]: `v1.${KEY}` } };
    const denied: Store = { ...stored(), fails: true };
    const notHttps: Store = { values: { [URL_NAME]: 'http://receiver.example/hooks/acme/factory/operator-prod', [KEY_NAME]: `v1.${KEY}` } };
    const badKey = stored(KEY);
    for (const [name, store] of Object.entries({ missingKey, missingUrl, denied, notHttps, badKey })) {
      const f = warm(store);
      await f.fire(alarm());
      assert.equal(f.requests.length, 0, name);
      assert.equal(f.published.length, 1, name);
      const without = warm(store, { env: { FALLBACK_TOPIC_ARN: '' } });
      await without.fire(alarm());
      assert.equal(without.requests.length, 0, name);
      assert.deepEqual(without.published, [], name);
      assert.equal(without.logs.filter((l) => l.level === 'error').length, 1, name);
    }
  });

  test('a missing parameter is named, with no value, in one warn line and in the fallback message', async () => {
    const url = { [URL_NAME]: ENV.HOOK_URL }, key = { [KEY_NAME]: `v1.${KEY}` };
    for (const [values, missing] of [[url, [KEY_NAME]], [key, [URL_NAME]], [{}, [URL_NAME, KEY_NAME]]] as Array<[Record<string, string>, string[]]>) {
      const f = warm({ values });
      await f.fire(alarm());
      const warned = f.logs.filter((l) => l.line.includes('alarm-hook-unread'));
      assert.equal(warned.length, 1, String(missing));
      assert.equal(warned[0]?.level, 'warn');
      assert.equal(JSON.parse(warned[0]!.line).why, `no ${missing.join(' or ')} in Parameter Store`);
      assert.equal(f.published.length, 1);
      const message = String(f.published[0]?.Message);
      assert.ok(message.includes(`no ${missing.join(' or ')} in Parameter Store`), message);
      assert.ok(!message.includes('v<version>.<hex>'), message);
      for (const written of [...f.logs.map((l) => l.line), JSON.stringify(f.published)]) {
        for (const value of Object.values(values)) assert.ok(!written.includes(value), written);
        for (const name of [URL_NAME, KEY_NAME]) if (!missing.includes(name)) assert.ok(!written.includes(name), written);
      }
    }
  });

  test('a read that fails says so in the fallback message, by the error\'s name, and a stored bad key still says its own', async () => {
    const denied = warm({ ...stored(), fails: true });
    await denied.fire(alarm());
    const unread = String(denied.published[0]?.Message);
    assert.ok(unread.includes('Parameter Store could not be read (AccessDeniedException)'), unread);
    assert.ok(!unread.includes('v<version>.<hex>'), unread);
    assert.ok(denied.logs.some((l) => l.level === 'warn' && l.line.includes('AccessDeniedException')));

    const bad = warm(stored(KEY));
    await bad.fire(alarm());
    const badKey = String(bad.published[0]?.Message);
    assert.ok(badKey.includes('v<version>.<hex>'), badKey);
    assert.ok(!badKey.includes('Parameter Store'), badKey);
  });

  test('with no fallback topic, the error line says which parameter is missing', async () => {
    const f = warm({ values: { [URL_NAME]: ENV.HOOK_URL } }, { env: { FALLBACK_TOPIC_ARN: '' } });
    await f.fire(alarm());
    const errors = f.logs.filter((l) => l.level === 'error');
    assert.equal(errors.length, 1);
    assert.ok(errors[0]?.line.includes(`no ${KEY_NAME} in Parameter Store`), errors[0]?.line);
  });

  test('a failed read is not kept: the next alarm reads again', async () => {
    const store: Store = { ...stored(), fails: true };
    const f = warm(store);
    await f.fire(alarm());
    store.fails = false;
    await f.fire(alarm());
    assert.equal(f.reads.length, 2);
    assert.equal(f.requests.length, 1);
  });

  test('a read again after a 401 that fails is not kept either: the next alarm inside five minutes reads again', async () => {
    const store = stored();
    const f = warm(store);
    await f.fire(alarm());
    store.fails = true;
    await f.fire(alarm(), [401]);
    assert.equal(f.published.length, 1);
    store.fails = false;
    f.later(10);
    await f.fire(alarm());
    assert.equal(f.reads.length, 3);
    assert.equal(f.requests.length, 3);
    assert.equal(f.published.length, 1);
  });

  test('no log line and no fallback message holds the key read from Parameter Store', async () => {
    const runs = [warm(stored()), warm(stored()), warm(stored(), { env: { FALLBACK_TOPIC_ARN: '' } }), warm({ ...stored(), fails: true }), warm(stored(`v1.${KEY.slice(2)}`))];
    await runs[0]!.fire(alarm());
    await runs[1]!.fire(alarm(), [401, 401]);
    await runs[2]!.fire(alarm(), ['none', 'none', 'none', 'none']);
    await runs[3]!.fire(alarm());
    await runs[4]!.fire(alarm());
    const written = runs.flatMap((r) => [...r.logs.map((l) => l.line), ...r.published.map((p) => JSON.stringify(p))]);
    assert.ok(written.length > 0);
    for (const line of written) assert.ok(!line.includes(KEY.slice(2, 40)), line);
  });

  test('given the values, the function never loads the Parameter Store client', async () => {
    // run() offers no Parameter Store client, so loading one would throw.
    const { requests } = await run(alarm());
    assert.equal(requests.length, 1);
  });
});

/** A `Fn::Sub` string with the stack's pseudo parameters and `params` put in. */
const sub = (node: Json, params: Record<string, string>) => {
  const o = node as { 'Fn::Sub'?: string };
  assert.equal(typeof o?.['Fn::Sub'], 'string', JSON.stringify(node));
  const values: Record<string, string> = { 'AWS::Partition': 'aws', 'AWS::Region': 'us-east-1', 'AWS::AccountId': ACCOUNT_ID_PLACEHOLDER, ...params };
  return o['Fn::Sub']!.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
    assert.ok(name in values, `Sub names ${name}`);
    return values[name]!;
  });
};

describe('the alarm hook: the template, given the two names', () => {
  const NAMES_WAY = { HookUrl: '', HookKey: '', HookUrlParameter: URL_NAME, HookKeyParameter: KEY_NAME };

  test('the names are optional, and a name is a path from the root of Parameter Store', () => {
    const p = template().Parameters ?? {};
    for (const name of ['HookUrlParameter', 'HookKeyParameter']) {
      assert.equal(p[name]?.Default, '', name);
      const pattern = new RegExp(String((p[name] as { AllowedPattern?: string }).AllowedPattern));
      for (const ok of ['', '/governor-hook-key', '/acme/factory/governor-hook-key', '/a_b.c-d']) assert.match(ok, pattern, ok);
      for (const bad of ['governor-hook-key', '/', '/a//b', '/a/', '/a b', 'arn:aws:ssm:us-east-1:123456789012:parameter/a']) assert.doesNotMatch(bad, pattern, bad);
    }
    const url = new RegExp(String((p.HookUrl as { AllowedPattern?: string }).AllowedPattern));
    for (const ok of ['', ENV.HOOK_URL]) assert.match(ok, url, ok);
    assert.doesNotMatch('http://receiver.example/', url);
  });

  test('the function\'s settings hold the names and no HOOK_URL or HOOK_KEY', () => {
    const tpl = resolved({ TopicArn: 'topic', ...NAMES_WAY });
    assert.deepEqual(tpl.Resources.Function.Properties.Environment.Variables, {
      HOOK_URL_PARAMETER: URL_NAME,
      HOOK_KEY_PARAMETER: KEY_NAME,
      LABEL: { Ref: 'Label' },
      FALLBACK_TOPIC_ARN: '',
    });
  });

  test('the role may read those two parameters and nothing else in Parameter Store', () => {
    const tpl = resolved({ TopicArn: 'topic', ...NAMES_WAY });
    const reading = statementsOf(tpl).filter((s: { Action: string | string[] }) => [s.Action].flat().some((a) => /^(ssm|kms):/.test(a)));
    assert.equal(reading.length, 1, JSON.stringify(reading));
    const [statement] = reading as Array<{ Effect: string, Action: string | string[], Resource: Json }>;
    assert.equal(statement!.Effect, 'Allow');
    assert.deepEqual([statement!.Action].flat(), ['ssm:GetParameters']);
    const arns = ([statement!.Resource].flat() as Json[]).map((r) => sub(r, { HookUrlParameter: URL_NAME, HookKeyParameter: KEY_NAME })).sort();
    assert.deepEqual(arns, [
      `arn:aws:ssm:us-east-1:${ACCOUNT_ID_PLACEHOLDER}:parameter${KEY_NAME}`,
      `arn:aws:ssm:us-east-1:${ACCOUNT_ID_PLACEHOLDER}:parameter${URL_NAME}`,
    ]);
    for (const a of actionsOf(tpl)) assert.ok(a === 'ssm:GetParameters' || a === 'sns:Publish' || a.startsWith('logs:'), a);
  });

  test('given the values, the role may read nothing in Parameter Store', () => {
    const tpl = resolved({ TopicArn: 'topic', ...VALUES_WAY });
    for (const a of actionsOf(tpl)) assert.ok(!/^(ssm|kms):/.test(a), a);
  });

  test('applying the stack with a mix of the two ways, or with both, is refused by one rule that says so', () => {
    const rules = (template() as Record<string, any>).Rules ?? {};
    const fallbacks = { FallbackEmail: '', FallbackTopicArn: '' };
    const holds = (name: string, params: Record<string, string>) => ruleHolds(name, { ...fallbacks, ...params });
    const both = { HookUrl: ENV.HOOK_URL, HookKey: ENV.HOOK_KEY, HookUrlParameter: URL_NAME, HookKeyParameter: KEY_NAME };
    const refusing = Object.keys(rules).filter((name) => !holds(name, both));
    assert.equal(refusing.length, 1, 'one rule refuses both ways');
    const name = refusing[0]!;
    assert.ok(holds(name, VALUES_WAY), 'the values');
    assert.ok(holds(name, NAMES_WAY), 'the names');
    const mixes = [
      { ...VALUES_WAY, HookUrl: '', HookUrlParameter: URL_NAME },
      { ...VALUES_WAY, HookKey: '', HookKeyParameter: KEY_NAME },
      { ...VALUES_WAY, HookKeyParameter: KEY_NAME },
      { ...NAMES_WAY, HookKey: ENV.HOOK_KEY },
      { ...NAMES_WAY, HookUrlParameter: '' },
      { ...VALUES_WAY, HookKey: '' },
      { HookUrl: '', HookKey: '', HookUrlParameter: '', HookKeyParameter: '' },
    ];
    for (const mix of mixes) assert.ok(!holds(name, mix), JSON.stringify(mix));
    for (const a of rules[name].Assertions as Array<{ AssertDescription?: string }>) {
      for (const p of ['HookUrl', 'HookKey', 'HookUrlParameter', 'HookKeyParameter']) assert.match(a.AssertDescription ?? '', new RegExp(`\\b${p}\\b`), p);
    }
  });
});

describe('the alarm hook: the docs', () => {
  test('docs/hooks.md describes the template, its parameters, the answers and the two shapes', () => {
    const doc = readFileSync(resolve(REPO_ROOT, 'docs/hooks.md'), 'utf8');
    for (const part of [PATH, 'TopicArn', 'HookUrl', 'HookKey', 'Label', 'FallbackTopicArn', 'FallbackEmail', 'fallback-email', 'aws cloudformation deploy', 'Email and hook for every alarm', 'Email only when the hook fails']) {
      assert.ok(doc.includes(part), part);
    }
  });

  test('docs/hooks.md describes the two parameters, the two inputs, why a public repo uses them, and the deploy role\'s extra permission', () => {
    const doc = readFileSync(resolve(REPO_ROOT, 'docs/hooks.md'), 'utf8');
    for (const part of ['HookUrlParameter', 'HookKeyParameter', 'hook-url-parameter', 'hook-key-parameter', 'SecureString', 'ssm:DescribeParameters', 'ssm:GetParameters', 'A public repo']) {
      assert.ok(doc.includes(part), part);
    }
  });

  test('docs/hooks.md gives the log group\'s and the function\'s names in the shape CloudFormation makes from the template', () => {
    const doc = readFileSync(resolve(REPO_ROOT, 'docs/hooks.md'), 'utf8');
    const resources = template().Resources as Record<string, { Type: string, Properties?: Record<string, unknown> }>;
    for (const [type, nameProperty] of [['AWS::Logs::LogGroup', 'LogGroupName'], ['AWS::Lambda::Function', 'FunctionName']]) {
      const found = Object.entries(resources).filter(([, resource]) => resource.Type === type);
      assert.equal(found.length, 1, type);
      const [id, resource] = found[0] ?? ['', { Type: '' }];
      // A name of its own would make the shape in the docs wrong.
      assert.equal(resource.Properties?.[nameProperty ?? ''], undefined, `${id} has no ${nameProperty}`);
      assert.ok(doc.includes(`\`<stack name>-${id}-<suffix>\``), `${id}'s shape`);
    }
  });

  test('docs/hooks.md grants logs:DescribeLogGroups on `*` each time it names it, since AWS takes no narrower resource for it', () => {
    const doc = readFileSync(resolve(REPO_ROOT, 'docs/hooks.md'), 'utf8');
    const named = doc.split('\n').filter((line) => line.includes('DescribeLogGroups'));
    assert.equal(named.length, 2, 'the deploy role\'s list and the part on reading the log');
    for (const line of named) assert.match(line, /`logs:DescribeLogGroups`, which lists log groups\. It takes no resource but `\*`/);
  });

  test('docs/hooks.md says the function logs to the stack\'s own log group, and how to recover a failed first apply', () => {
    const doc = readFileSync(resolve(REPO_ROOT, 'docs/hooks.md'), 'utf8');
    const logging = template().Resources.Function?.Properties?.LoggingConfig as { LogGroup?: { Ref?: string } } | undefined;
    assert.equal(logging?.LogGroup?.Ref, 'LogGroup');
    for (const part of ['/aws/lambda/<function>', 'logs:FilterLogEvents', 'ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'cloudformation:DeleteStack', 'delete-stack --stack-name', '--retain-resources']) {
      assert.ok(doc.includes(part), part);
    }
  });
});
