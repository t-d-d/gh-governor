/**
 * Governor's own alarms fire its `operator` hook. The deploy job reads the
 * hook's keyVersion from the checked-out config file, derives the hook's key
 * from the stack's hook secret, builds the hook's URL from the stack's
 * WebhookUrl output, masks both, and hands them to the alarm hook's action
 * with the alerts topic (scripts/own-alarm-hook.mjs, .github/workflows/deploy.yml).
 *
 * The script runs here with a stand-in for `aws` that answers the secret,
 * the stack's output and the topic, and records every call.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { REPO_ROOT, appliesStack, usesAction, withId } from './helpers/repo-model.ts';
import { loadWorkflow } from './helpers/workflow.ts';
import { CONFIG_PATH, readConfig, resolveFiles } from '../dispatch/repo-config.mjs';
import { hookKey } from '../dispatch/webhook/hook.mjs';
import { isBuiltin } from 'node:module';
import { importClosure, moduleSpecifiers } from './helpers/imports.ts';

const SCRIPT = resolve(REPO_ROOT, 'scripts/own-alarm-hook.mjs');
const KEY_SCRIPT = resolve(REPO_ROOT, 'scripts/hook-key.mjs');
const SECRET = 'hook-secret-test';
const BASE = 'https://abc123.lambda-url.us-east-1.on.aws/';
const TOPIC = 'arn:aws:sns:us-east-1:123456789012:governor-alerts';
const REPO = 'acme/factory';

const withOperator = (keyVersion: number) => JSON.stringify({
  runsOn: { environment: 'env_01FACTORY' },
  hooks: { sessions: { operator: { prompt: 'An alarm fired.', keyVersion, perHour: 4 } } },
});

// The stand-in for `aws`: records each call on a line, and answers by its
// first two words.
const FAKE_AWS = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$1 $2" in
  "ssm get-parameter") printf '%s\\n' "$FAKE_SECRET" ;;
  "cloudformation describe-stacks") printf '["%s"]\\n' "$FAKE_BASE" ;;
  "cloudformation describe-stack-resource") printf '%s\\n' "$FAKE_TOPIC" ;;
  *) echo "unexpected aws $*" >&2; exit 1 ;;
esac
`;

type Ran = { status: number | null, stdout: string, stderr: string, calls: string[], outputs: Record<string, string> };

/** Runs one script in a folder whose config file is `config`, with the stand-in for `aws` on the path. */
function run(script: string, { config, args = [], env = {} }: { config?: string, args?: string[], env?: Record<string, string> } = {}): Ran {
  const root = mkdtempSync(join(tmpdir(), 'own-alarm-hook-'));
  const bin = join(root, 'bin');
  const work = join(root, 'work');
  mkdirSync(bin);
  mkdirSync(join(work, '.github'), { recursive: true });
  if (config !== undefined) writeFileSync(join(work, CONFIG_PATH), config);
  writeFileSync(join(bin, 'aws'), FAKE_AWS);
  chmodSync(join(bin, 'aws'), 0o755);
  const log = join(root, 'aws.log');
  const output = join(root, 'output');
  writeFileSync(output, '');
  try {
    const done = spawnSync(process.execPath, [script, ...args], {
      cwd: work,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: root,
        FAKE_LOG: log,
        FAKE_SECRET: SECRET,
        FAKE_BASE: BASE,
        FAKE_TOPIC: TOPIC,
        GITHUB_REPOSITORY: REPO,
        GITHUB_OUTPUT: output,
        ...env,
      },
    });
    const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => {
      const at = line.indexOf('=');
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    return {
      status: done.status,
      stdout: done.stdout,
      stderr: done.stderr,
      calls: existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
      outputs,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('scripts/own-alarm-hook.mjs', () => {
  test('derives the key the key script prints for the same secret, repo, hook and version', () => {
    const ours = run(SCRIPT, { config: withOperator(3) });
    assert.equal(ours.status, 0, ours.stderr);
    const theirs = run(KEY_SCRIPT, { args: ['--repo', REPO, '--hook', 'operator', '--version', '3'] });
    assert.equal(theirs.status, 0, theirs.stderr);
    assert.equal(ours.outputs['hook-key'], theirs.stdout.trim());
    assert.equal(ours.outputs['hook-key'], `v3.${hookKey(SECRET, REPO, 'operator', 3)}`);
  });

  test('builds the hook\'s URL from the stack\'s WebhookUrl, and hands on the alerts topic', () => {
    const ran = run(SCRIPT, { config: withOperator(1) });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.outputs['hook-url'], `${BASE}hooks/${REPO}/operator`);
    assert.equal(ran.outputs['topic-arn'], TOPIC);
    assert.equal(ran.outputs.apply, 'true');
    assert.ok(ran.calls.some((c) => /^cloudformation describe-stack-resource --stack-name governor --logical-resource-id AlertsTopic\b/.test(c)), ran.calls.join('\n'));
    assert.ok(ran.calls.some((c) => /^ssm get-parameter --name \/governor\/hook-secret --with-decryption --query Parameter\.Value --output text$/.test(c)), ran.calls.join('\n'));
  });

  test('with a file that lists no operator hook, calls nothing and exits 0', () => {
    for (const config of [
      JSON.stringify({ runsOn: { environment: 'env_01FACTORY' } }),
      JSON.stringify({ runsOn: { environment: 'env_01FACTORY' }, hooks: { sessions: { other: { prompt: 'x', keyVersion: 1 } } } }),
      JSON.stringify({ runsOn: { environment: 'env_01FACTORY' }, hooks: { enabled: false, sessions: { operator: { prompt: 'x', keyVersion: 1 } } } }),
    ]) {
      const ran = run(SCRIPT, { config });
      assert.equal(ran.status, 0, ran.stderr);
      assert.deepEqual(ran.calls, [], config);
      assert.equal(ran.outputs.apply, 'false', config);
      assert.equal(ran.outputs['hook-key'], undefined);
    }
  });

  test('refuses a config file that fails the schema, and calls nothing', () => {
    const ran = run(SCRIPT, { config: '{' });
    assert.equal(ran.status, 1);
    assert.match(ran.stderr, /governor\.json/);
    assert.deepEqual(ran.calls, []);
  });
});

describe('.github/workflows/deploy.yml: governor\'s own alarm hook', () => {
  const { workflow } = loadWorkflow(resolve(REPO_ROOT, '.github/workflows/deploy.yml'));
  const steps: Array<{ id?: string, name?: string, if?: string, run?: string, uses?: string, with?: Record<string, string>, env?: Record<string, string> }> = workflow.jobs.deploy.steps;
  const read = steps.findIndex(withId('operator_hook'));
  const apply = steps.findIndex(usesAction('./.github/actions/alarm-hook'));

  test('reads the key and URL after the main stack\'s apply, then calls the action', () => {
    assert.ok(read > steps.findIndex(appliesStack('governor')), 'the read is not after the main stack\'s apply');
    assert.ok(apply > read, 'the action is not called after the read');
    assert.match(steps[read]?.run ?? '', /^node scripts\/own-alarm-hook\.mjs\s*$/m);
    assert.ok(read < steps.findIndex(withId('probe')) && apply < steps.findIndex(withId('probe')), 'it does not run before the probe: after the probe only the rollback may run');
  });

  // Both run between the apply and the first probe. A hung read or stack
  // apply would otherwise hold the probe until the job's timeout cancels the
  // run before the probe starts, and that cancel neither rolls back nor pages.
  test('each step has a timeout of its own, so a hung one fails and the probe still runs', () => {
    for (const at of [read, apply]) {
      const minutes = (steps[at] as { 'timeout-minutes'?: number })['timeout-minutes'];
      assert.ok(typeof minutes === 'number' && minutes > 0 && minutes <= 15, `${steps[at]?.name} has no timeout of its own`);
    }
  });

  test('installs the task\'s locked packages before it runs the script, since the deploy job installs none of its own', () => {
    const lines = (steps[read]?.run ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
    assert.deepEqual(lines, [
      '(cd dispatch && npm ci --ignore-scripts --omit=dev --no-audit --no-fund)',
      'mv dispatch/node_modules node_modules',
      'node scripts/own-alarm-hook.mjs',
    ]);
    // Every package the script loads, from whichever file, is one the task's
    // lockfile installs. Moved to the root, node finds it from scripts/ and
    // dispatch/ alike.
    const listed = Object.keys(JSON.parse(readFileSync(resolve(REPO_ROOT, 'dispatch/package.json'), 'utf8')).dependencies);
    for (const path of importClosure(REPO_ROOT, 'scripts/own-alarm-hook.mjs')) {
      for (const spec of moduleSpecifiers(readFileSync(resolve(REPO_ROOT, path), 'utf8'))) {
        if (/^\.{0,2}\//.test(spec) || isBuiltin(spec)) continue;
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!;
        assert.ok(listed.includes(name), `${path} imports ${name}, which dispatch/package.json does not list`);
      }
    }
  });

  test('is absent from a probe-only run, and skipped when the file lists no operator hook', () => {
    assert.equal(steps[read]?.if, '${{ !inputs.probe_only }}');
    assert.equal(steps[apply]?.if, '${{ !inputs.probe_only && steps.operator_hook.outputs.apply == \'true\' }}');
  });

  test('passes the alerts topic, the URL, the key and the label governor, and no fallback', () => {
    assert.deepEqual(steps[apply]?.with, {
      'topic-arn': '${{ steps.operator_hook.outputs.topic-arn }}',
      'hook-url': '${{ steps.operator_hook.outputs.hook-url }}',
      'hook-key': '${{ steps.operator_hook.outputs.hook-key }}',
      label: 'governor',
      'stack-name': 'governor-alarm-hook',
    });
  });
});

describe('fitness: the deploy masks governor\'s own hook key and URL before any other line (public-repo.md)', () => {
  test('masks the key and the URL before it writes any other line', () => {
    const ran = run(SCRIPT, { config: withOperator(2) });
    assert.equal(ran.status, 0, ran.stderr);
    const key = `v2.${hookKey(SECRET, REPO, 'operator', 2)}`;
    const url = `${BASE}hooks/${REPO}/operator`;
    const lines = ran.stdout.split('\n').filter(Boolean);
    assert.deepEqual(lines.slice(0, 2), [`::add-mask::${key}`, `::add-mask::${url}`]);
    // Nothing else the script wrote shows either, and stderr is empty.
    for (const line of lines.slice(2)) {
      assert.ok(!line.includes(key) && !line.includes(url), line);
    }
    assert.equal(ran.stderr, '');
  });

  test('the step that reads the key has no env block for a key or URL to show in before the mask', () => {
    const { workflow } = loadWorkflow(resolve(REPO_ROOT, '.github/workflows/deploy.yml'));
    const step = workflow.jobs.deploy.steps.find(withId('operator_hook'));
    assert.ok(step, 'no step reads the key');
    assert.equal(step.env, undefined);
  });
});

describe('this repo\'s operator hook', () => {
  test('is in the config file, valid under the schema, and its prompt file exists', async () => {
    const own = (path: string) => readFileSync(resolve(REPO_ROOT, path), 'utf8');
    const config = readConfig(own(CONFIG_PATH));
    assert.ok(config.ok, JSON.stringify(config));
    assert.equal(config.config.features.hooks, true);
    const operator = config.config.hooks.find((h) => h.name === 'operator');
    assert.deepEqual(operator, { name: 'operator', prompt: { file: '.github/hooks/operator.md' }, keyVersion: 1, perHour: 4 });
    const resolved = await resolveFiles(config.config, async (path) => own(path));
    assert.ok(resolved.ok, JSON.stringify(resolved));
    assert.match(resolved.config.hooks.find((h) => h.name === 'operator')?.prompt ?? '', /unattended/);
  });
});
