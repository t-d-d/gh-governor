/**
 * The script that removes a governor deployment from its AWS account
 * (scripts/remove-governor.mjs). The operator runs it in their own
 * terminal. These tests run it against a stand-in for the aws CLI.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BUILD_BUCKET, ECR_REPOSITORY, STACKS, WAKE_SCHEDULE, parseArgs, removeGovernor } from '../../scripts/remove-governor.mjs';
import { WAKE_SCHEDULE as TASK_WAKE_SCHEDULE } from '../../dispatch/wake.mjs';

const ACCOUNT = '123456789012';
const REGION = 'us-east-1';
const BUCKET = `governor-build-${ACCOUNT}-${REGION}`;

const VALUES = {
  '/governor/alert-email': 'alerts@example.com',
  '/governor/claude-login': '{"claudeAiOauth":{"refreshToken":"fake-refresh-0123"}}',
  '/governor/github-app': '{"appId":"12345","privateKey":"MIIfake"}',
  '/governor/webhook-secret': 'webhook-secret-fake-0123456789',
  '/governor/hook-secret': 'hook-secret-fake-0123456789',
};

/** The verbs that change an account. A plain run sends none of them. */
const CHANGES = ['delete-stack', 'wait', 'delete-schedule', 'delete-parameter', 'delete-repository', 'rm', 'delete-bucket'];

type Options = { stuck?: Record<string, string>; deny?: string[] };

/** A stand-in for the aws CLI over one account in one region. */
const account = (held: { stacks?: Record<string, string>; parameters?: Record<string, string>; schedule?: boolean; repository?: boolean; bucket?: boolean }, options: Options = {}) => {
  const stacks = new Map(Object.entries(held.stacks ?? {}));
  const parameters = new Map(Object.entries(held.parameters ?? {}));
  const state = { schedule: held.schedule ?? false, repository: held.repository ?? false, bucket: held.bucket ?? false };
  const reasons = new Map<string, string>();
  const calls: Array<{ argv: string[]; profile: string | undefined }> = [];
  const lines: string[] = [];
  const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
  const fail = (stderr: string) => ({ status: 254, stdout: '', stderr });
  const flag = (argv: string[], name: string) => argv[argv.indexOf(name) + 1]!;
  return {
    stacks, parameters, state, calls, lines,
    io: {
      aws: (argv: string[], profile: string | undefined) => {
        calls.push({ argv, profile });
        const call = `${argv[0]} ${argv[1]}`;
        if ((options.deny ?? []).includes(call)) return fail(`An error occurred (AccessDenied) when calling ${call}`);
        switch (call) {
          case 'sts get-caller-identity': return ok(`${ACCOUNT}\n`);
          case 'ec2 describe-availability-zones': return ok(`${REGION}\n`);
          case 'cloudformation describe-stacks': {
            const name = flag(argv, '--stack-name');
            if (!stacks.has(name)) return fail(`An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id ${name} does not exist`);
            if (flag(argv, '--query') === 'Stacks[0].[StackStatus,StackStatusReason]') return ok(`${stacks.get(name)}\t${reasons.get(name) ?? 'None'}\n`);
            assert.equal(flag(argv, '--query'), 'Stacks[0].StackStatus');
            return ok(`${stacks.get(name)}\n`);
          }
          case 'cloudformation delete-stack':
            if (stacks.has(flag(argv, '--stack-name'))) stacks.set(flag(argv, '--stack-name'), 'DELETE_IN_PROGRESS');
            return ok();
          case 'cloudformation wait': {
            assert.equal(argv[2], 'stack-delete-complete');
            const name = flag(argv, '--stack-name');
            const reason = options.stuck?.[name];
            if (reason) {
              stacks.set(name, 'DELETE_FAILED');
              reasons.set(name, reason);
              return fail('Waiter StackDeleteComplete failed: Waiter encountered a terminal failure state: For expression "Stacks[].StackStatus" we matched expected path: "DELETE_FAILED" at least once');
            }
            stacks.delete(name);
            return ok();
          }
          case 'ssm describe-parameters':
            assert.equal(flag(argv, '--parameter-filters'), 'Key=Path,Option=Recursive,Values=/governor');
            return ok(`${JSON.stringify([...parameters.keys()])}\n`);
          case 'ssm delete-parameter':
            if (!parameters.delete(flag(argv, '--name'))) return fail('An error occurred (ParameterNotFound) when calling the DeleteParameter operation');
            return ok();
          case 'scheduler get-schedule':
            assert.equal(flag(argv, '--name'), 'governor-wake');
            return state.schedule ? ok('governor-wake\n') : fail('An error occurred (ResourceNotFoundException) when calling the GetSchedule operation: Schedule governor-wake does not exist.');
          case 'scheduler delete-schedule':
            assert.equal(flag(argv, '--name'), 'governor-wake');
            if (!state.schedule) return fail('An error occurred (ResourceNotFoundException) when calling the DeleteSchedule operation: Schedule governor-wake does not exist.');
            state.schedule = false;
            return ok();
          case 'ecr describe-repositories':
            assert.equal(flag(argv, '--repository-names'), 'governor');
            return state.repository ? ok('governor\n') : fail('An error occurred (RepositoryNotFoundException) when calling the DescribeRepositories operation');
          case 'ecr delete-repository':
            assert.ok(argv.includes('--force'), 'deletes the images with the repository');
            state.repository = false;
            return ok('{}\n');
          case 's3api head-bucket':
            assert.equal(flag(argv, '--bucket'), BUCKET);
            return state.bucket ? ok() : fail('An error occurred (404) when calling the HeadBucket operation: Not Found');
          case `s3 rm`:
            assert.deepEqual(argv.slice(2), [`s3://${BUCKET}`, '--recursive', '--quiet']);
            return ok();
          case 's3api delete-bucket':
            assert.equal(flag(argv, '--bucket'), BUCKET);
            state.bucket = false;
            return ok();
          default:
            return assert.fail(`unexpected aws call: ${argv.join(' ')}`);
        }
      },
      log: (line: string) => { lines.push(line); },
    },
  };
};

const deployment = (options: Options = {}) => account({
  stacks: { 'governor-alarm-hook': 'UPDATE_COMPLETE', governor: 'UPDATE_COMPLETE', 'governor-bootstrap': 'UPDATE_COMPLETE' },
  parameters: VALUES,
  schedule: true,
  repository: true,
  bucket: true,
}, options);

const changes = (calls: Array<{ argv: string[] }>) => calls.filter((c) => CHANGES.includes(c.argv[1]!));

const holdsNothing = (a: ReturnType<typeof account>) => {
  assert.deepEqual([...a.stacks.keys()], []);
  assert.deepEqual([...a.parameters.keys()], []);
  assert.deepEqual(a.state, { schedule: false, repository: false, bucket: false });
};

describe('remove-governor', () => {
  test('run plain, lists each thing it would remove and removes nothing', () => {
    const a = deployment();
    removeGovernor(parseArgs([]), a.io);
    const listed = [
      ...STACKS.map((name) => `stack ${name}`), `schedule ${WAKE_SCHEDULE}`, ...Object.keys(VALUES).map((name) => `parameter ${name}`),
      `ECR repository ${ECR_REPOSITORY}`, `bucket ${BUCKET}`,
    ];
    assert.deepEqual(listed.filter((item) => !a.lines.some((l) => l.trim() === item)), []);
    assert.match(a.lines.join('\n'), /--remove/);
    assert.deepEqual(changes(a.calls), []);
    assert.equal(a.stacks.size, 3);
    assert.equal(a.parameters.size, Object.keys(VALUES).length);
    assert.deepEqual(a.state, { schedule: true, repository: true, bucket: true });
  });

  test('with --remove, leaves no stack, no wake schedule, no parameter under /governor/, no build bucket and no ECR repository', () => {
    const a = deployment();
    removeGovernor(parseArgs(['--remove']), a.io);
    holdsNothing(a);
  });

  // The alarm hook's stack subscribes to the main stack's topic, and the
  // bootstrap stack holds the role a deploy would use, so it goes last.
  test('removes the stacks one at a time, the alarm hook first and the bootstrap stack last, before anything else', () => {
    const a = deployment();
    removeGovernor(parseArgs(['--remove']), a.io);
    const order = changes(a.calls).map((c) => [c.argv[1], c.argv[c.argv.indexOf('--stack-name') + 1]].join(' '));
    assert.deepEqual(order.slice(0, 6), [
      'delete-stack governor-alarm-hook', 'wait governor-alarm-hook',
      'delete-stack governor', 'wait governor',
      'delete-stack governor-bootstrap', 'wait governor-bootstrap',
    ]);
    assert.equal(order.length, 6 + 1 + Object.keys(VALUES).length + 3);
  });

  // The task sets the wake at the login's reset outside every stack
  // (dispatch/wake.mjs). Removed after the stacks, so no task left running
  // sets it again.
  test('removes the wake schedule the task set, after the stacks', () => {
    const a = deployment();
    removeGovernor(parseArgs(['--remove']), a.io);
    assert.deepEqual(changes(a.calls)[6]?.argv.slice(0, 4), ['scheduler', 'delete-schedule', '--name', 'governor-wake']);
    assert.equal(WAKE_SCHEDULE, TASK_WAKE_SCHEDULE, 'it looks for the schedule under the name the task gives it');
  });

  test('a wake schedule that fired and deleted itself before the removal reached it is not an error', () => {
    const a = deployment();
    const aws = a.io.aws;
    a.io.aws = (argv: string[], profile: string | undefined) => {
      if (argv[1] === 'delete-schedule') a.state.schedule = false;
      return aws(argv, profile);
    };
    removeGovernor(parseArgs(['--remove']), a.io);
    holdsNothing(a);
  });

  test('removes what a deployment that never got far left behind', () => {
    const a = account({ stacks: { 'governor-bootstrap': 'CREATE_COMPLETE' }, parameters: { '/governor/github-app': VALUES['/governor/github-app'] }, bucket: true });
    removeGovernor(parseArgs(['--remove']), a.io);
    holdsNothing(a);
    assert.ok(!a.calls.some((c) => c.argv[1] === 'delete-stack' && c.argv.includes('governor')), 'deletes no stack that is not there');
  });

  test('with --remove on an account it has already emptied, says nothing is left and ends without an error', () => {
    const a = deployment();
    removeGovernor(parseArgs(['--remove']), a.io);
    const again = account({});
    removeGovernor(parseArgs(['--remove']), again.io);
    assert.ok(again.lines.some((l) => /nothing of governor's is left/i.test(l)), again.lines.join('\n'));
    assert.deepEqual(changes(again.calls), []);
  });

  test('prints no parameter\'s value, and never asks for one', () => {
    for (const argv of [[], ['--remove']]) {
      const a = deployment();
      removeGovernor(parseArgs(argv), a.io);
      const shown = a.lines.join('\n');
      for (const value of Object.values(VALUES)) assert.ok(!shown.includes(value), `${value} was printed`);
      assert.ok(!a.calls.some((c) => c.argv.includes('get-parameter') || c.argv.includes('get-parameters-by-path') || c.argv.includes('--with-decryption')));
    }
  });

  test('its last lines name what is left to remove by hand: the App, the repo\'s secrets and variables, and the claude.ai sign-in', () => {
    for (const a of [deployment(), account({})]) {
      for (const argv of [[], ['--remove']]) {
        a.lines.length = 0;
        removeGovernor(parseArgs(argv), a.io);
        const last = a.lines.slice(-3).join('\n');
        assert.match(last, /GitHub App/);
        assert.match(last, /Actions secrets and variables/);
        assert.match(last, /claude\.ai sign-in/);
      }
    }
  });

  test('a stack that will not delete stops the run with its reason, and a second run removes the rest', () => {
    const a = deployment({ stuck: { governor: 'The following resource(s) failed to delete: [Cluster].' } });
    assert.throws(() => removeGovernor(parseArgs(['--remove']), a.io), /stack governor was not removed: it is DELETE_FAILED: The following resource\(s\) failed to delete: \[Cluster\]\. Its events.*run this again/s);
    assert.ok(a.stacks.has('governor-bootstrap'));
    assert.equal(a.parameters.size, Object.keys(VALUES).length);
    assert.deepEqual(a.state, { schedule: true, repository: true, bucket: true });

    const fixed = account({ stacks: Object.fromEntries(a.stacks), parameters: Object.fromEntries(a.parameters), schedule: true, repository: true, bucket: true });
    removeGovernor(parseArgs(['--remove']), fixed.io);
    holdsNothing(fixed);
  });

  test('a read that fails stops the run before anything is removed', () => {
    for (const deny of ['ssm describe-parameters', 'ecr describe-repositories', 's3api head-bucket', 'cloudformation describe-stacks', 'sts get-caller-identity', 'ec2 describe-availability-zones']) {
      const a = deployment({ deny: [deny] });
      assert.throws(() => removeGovernor(parseArgs(['--remove']), a.io), /AccessDenied/, deny);
      assert.deepEqual(changes(a.calls), [], deny);
    }
  });

  test('names the account and the region before it lists or removes anything', () => {
    const a = deployment();
    removeGovernor(parseArgs(['--remove']), a.io);
    assert.match(a.lines[0] ?? '', new RegExp(`${ACCOUNT}.*${REGION}`));
  });

  test('sends every call to the profile it was given', () => {
    const a = deployment();
    removeGovernor(parseArgs(['--profile', 'admin', '--remove']), a.io);
    assert.ok(a.calls.length > 0);
    assert.ok(a.calls.every((c) => c.profile === 'admin'));
  });

  test('takes --profile and --remove, and nothing else', () => {
    assert.deepEqual(parseArgs(['--profile', 'admin']), { profile: 'admin', remove: false });
    assert.deepEqual(parseArgs(['--remove']), { remove: true });
    assert.deepEqual(parseArgs([]), { remove: false });
    assert.throws(() => parseArgs(['--yes']));
  });

  // The deploy names what it makes, and this script finds each by that name.
  test('looks for the stacks, the build bucket and the ECR repository under the names the deploy gives them', () => {
    const deploy = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
    const made = new Set([...deploy.matchAll(/stack-name:? (governor[\w-]*)/g)].map((m) => m[1]));
    assert.deepEqual([...made].sort(), [...STACKS].sort());
    assert.match(deploy, new RegExp(`repo_name: ${ECR_REPOSITORY}\\n`));
    assert.match(deploy, /BUCKET="governor-build-\$\{ACCOUNT_ID\}-\$\{AWS_REGION\}"/);
    assert.equal(BUILD_BUCKET(ACCOUNT, REGION), BUCKET);
  });

  test('docs/self-hosting.md says how to remove governor with the script, and the README links there', () => {
    const doc = readFileSync(new URL('../../docs/self-hosting.md', import.meta.url), 'utf8');
    const section = doc.split(/^## /m).find((s) => s.startsWith('Removing governor\n')) ?? '';
    assert.match(section, /scripts\/remove-governor\.mjs/);
    assert.match(doc, /\]\(#removing-governor\)/, 'the contents list it');
    const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
    const runYourOwn = readme.split(/^## /m).find((s) => s.startsWith('Run your own\n')) ?? '';
    assert.match(runYourOwn, /\]\(docs\/self-hosting\.md#removing-governor\)/);
  });
});
