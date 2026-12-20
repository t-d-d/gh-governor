/**
 * The dispatcher stack and the workflow that ships it, held to what their
 * headers promise (infra/governor.cfn.yml, .github/workflows/deploy.yml).
 *
 * The facts span three files: the template, the workflow and the
 * Dockerfile. The grants are what keep a stored full claude.ai login
 * readable by one task and writable by that task alone; the image tag is
 * honest only while the workflow hashes exactly what the Dockerfile copies.
 * None of that is visible to a green deploy, so it is a fitness sweep.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOGIN_EXPIRY_WARNING_MS } from '../scripts/lib/claude-login.mjs';
import { PARAMETERS } from '../scripts/lib/parameter-store.mjs';
import { ENVIRONMENT_ALIASES } from '../scripts/lib/environment-aliases.mjs';
import {
  ACCOUNT_ID_PLACEHOLDER,
  asList,
  inlinePolicyStatements,
  loadTemplate,
  resourcesOfType,
  type Statement,
} from './helpers/cfn.ts';
import { loadWorkflow, type WorkflowStep } from './helpers/workflow.ts';
import { appliesStack, runsCommand, runsScript, usesAction, withId } from './helpers/repo-model.ts';
import { importClosure, relativeImports } from './helpers/imports.ts';
import { OUTPUT_KEYS, START_BUDGET_MS } from '../scripts/run-turn.mjs';
import { DEADLINE_MS } from '../dispatch/cli.mjs';
import { STATE_TTL_ATTRIBUTE } from '../dispatch/state-table.mjs';
import { SESSION_LATE, SESSION_UNRECORDED } from '../dispatch/launcher.mjs';
import { MESSAGE_CAPPED, MESSAGE_HELD } from '../dispatch/deliveries.mjs';
import { MESSAGE_CEILING } from '../dispatch/turn.mjs';
import { WAKE_SCHEDULE } from '../dispatch/wake.mjs';
import { MAX_START_ATTEMPTS } from '../dispatch/webhook/starter.mjs';
import { HOOK_EVENTS } from '../dispatch/webhook/route.mjs';
import { HOOK_KEY_STALE } from '../dispatch/webhook/hook-table.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const substitutions = { 'AWS::AccountId': ACCOUNT_ID_PLACEHOLDER, 'AWS::Region': 'us-east-1' };
const template = loadTemplate(resolve(ROOT, 'infra/governor.cfn.yml'), substitutions);
const { workflow, codeOnly } = loadWorkflow(resolve(ROOT, '.github/workflows/deploy.yml'));
const steps: WorkflowStep[] = workflow.jobs?.deploy?.steps ?? [];
/** The step that builds and pushes the task image, through the shared action. */
const buildsImage = usesAction('./.github/actions/image');
const dockerfile = readFileSync(resolve(ROOT, 'dispatch/Dockerfile'), 'utf8');

const taskDefinition = template.Resources.DispatchTaskDefinition;
const container = taskDefinition?.Properties?.ContainerDefinitions?.[0];
const actionsOf = (s: Statement) => asList(s.Action);
const sidOf = (s: Statement) => String((s as { Sid?: string }).Sid ?? '');
const resourcesOf = (s: Statement) => asList(s.Resource).map(String);
const ACCOUNT = ACCOUNT_ID_PLACEHOLDER;
// The secrets are SecureString parameters the operator writes
// (scripts/lib/parameter-store.mjs). No stack creates one, so this stack
// names them. A parameter's ARN joins `parameter` to its name, which starts
// with a slash.
const loginName = PARAMETERS['claude-login'];
const appName = PARAMETERS['github-app'];
const writerName = PARAMETERS['session-log-writer'];
const arnOfParameter = (name: string) => `arn:aws:ssm:us-east-1:${ACCOUNT}:parameter${name}`;
const loginArn = arnOfParameter(loginName);
const appArn = arnOfParameter(appName);
const writerArn = arnOfParameter(writerName);
// The environment aliases are a String the operator writes
// (scripts/environment-alias.mjs): names kept out of public files, no secret.
const aliasesArn = arnOfParameter(ENVIRONMENT_ALIASES);
const LOG_GROUP = '/governor';
/** An EventBridge rule's target that writes into the dispatch log group. */
const DISPATCH_LOG_TARGET = `arn:aws:logs:us-east-1:${ACCOUNT}:log-group:\${DispatchLogGroup}`;


describe('infra/governor.cfn.yml — the task', () => {
  test('is a Fargate task on arm64 running the image the workflow resolves; the Lambdas are the receiver and the starter', () => {
    assert.equal(taskDefinition?.Type, 'AWS::ECS::TaskDefinition');
    assert.deepEqual(taskDefinition?.Properties?.RequiresCompatibilities, ['FARGATE']);
    assert.equal(taskDefinition?.Properties?.NetworkMode, 'awsvpc');
    assert.equal(taskDefinition?.Properties?.RuntimePlatform?.CpuArchitecture, 'ARM64');
    assert.equal(taskDefinition?.Properties?.Family, 'governor');
    assert.equal(container?.Image, '${ImageUri}');
    assert.equal(template.Resources.DispatchCluster?.Type, 'AWS::ECS::Cluster');
    // A Lambda has no pseudo-terminal devices: the turn runs as a task, and
    // the Lambdas here are the webhook receiver and the starter that starts
    // the task. The task takes its own fires off the lane.
    const lambdas = Object.entries(template.Resources).filter(([, r]) => r.Type === 'AWS::Lambda::Function').map(([id]) => id);
    assert.deepEqual(lambdas.sort(), ['StarterFunction', 'WebhookFunction']);
  });

  /**
   * node is the container's PID 1, and PID 1 gets no default signal
   * handling: a stop-task's SIGTERM is dropped and the task lives on until
   * the SIGKILL thirty seconds later; the launcher's orphaned grandchildren
   * are never reaped. Fargate's init process forwards the one and reaps the
   * other.
   */
  test('runs under an init process, so a stop reaches node and orphans are reaped', () => {
    assert.equal(container?.LinuxParameters?.InitProcessEnabled, true);
  });

  test('logs to its own group, whose lines the metric filter and the probe read', () => {
    const group = template.Resources.DispatchLogGroup;
    assert.equal(group?.Type, 'AWS::Logs::LogGroup');
    assert.equal(group?.Properties?.LogGroupName, LOG_GROUP);
    assert.equal(container?.LogConfiguration?.LogDriver, 'awslogs');
    assert.equal(container?.LogConfiguration?.Options?.['awslogs-group'], '${DispatchLogGroup}');
    assert.ok(container?.LogConfiguration?.Options?.['awslogs-stream-prefix'], 'no stream prefix: the probe cannot name the stream to tail');
  });

  test('carries every setting the turn reads, and no credential in its environment', () => {
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    for (const name of ['CLAUDE_LOGIN_PARAMETER', 'GITHUB_APP_PARAMETER', 'DISPATCH_OWNERS', 'DISPATCH_CAP', 'MESSAGE_CEILING', 'SESSION_LOG_PARAMETER', 'SESSION_LOG_URL', 'ENVIRONMENT_ALIASES_PARAMETER']) {
      assert.ok(env.has(name), `${name} missing from the container environment`);
    }
    // Every fire names its repo, and the bare schedule fire sweeps the served ones.
    assert.ok(!env.has('GITHUB_REPOSITORY'), 'the task has no repo of its own to fall back to');
    assert.equal(template.Parameters?.GitHubRepository, undefined, 'nothing reads GitHubRepository');
    for (const name of env.keys()) {
      assert.doesNotMatch(name, /TOKEN|KEY$|PASSWORD|LOGIN_JSON/, `${name} puts a credential in the environment`);
    }
    assert.ok(!env.has('DISPATCH_EVENT'), 'a task without the event reads the lane; only a probe sets it');
  });

  // The PR review's transcripts go to the drop box under a writer of
  // governor's own, named so a reader tells them from a session's.
  test('writes review transcripts to the drop box under its own writer', () => {
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('SESSION_LOG_PARAMETER'), writerName);
    assert.equal(env.get('SESSION_LOG_URL'), '${DropBoxUrl}');
    assert.equal(template.Parameters?.DropBoxUrl?.Default, '', 'the drop box is optional');
  });

  test('runs under the task role for its secrets and the execution role for the pull and the logs', () => {
    assert.equal(taskDefinition?.Properties?.TaskRoleArn, '${DispatchRole.Arn}');
    assert.equal(taskDefinition?.Properties?.ExecutionRoleArn, '${DispatchExecutionRole.Arn}');
    for (const id of ['DispatchRole', 'DispatchExecutionRole']) {
      const trusted = template.Resources[id]?.Properties?.AssumeRolePolicyDocument?.Statement?.[0]?.Principal?.Service;
      assert.equal(trusted, 'ecs-tasks.amazonaws.com', `${id} is not assumable by ECS tasks`);
    }
  });

  test('outputs exactly what scripts/run-turn.mjs reads to start one by hand', () => {
    for (const key of Object.values(OUTPUT_KEYS)) {
      assert.ok(template.Outputs?.[key], `the script reads output ${key}, which the template does not declare`);
    }
    assert.equal(template.Outputs?.[OUTPUT_KEYS.container]?.Value, container?.Name);
    assert.equal(template.Outputs?.[OUTPUT_KEYS.logStreamPrefix]?.Value, container?.LogConfiguration?.Options?.['awslogs-stream-prefix']);
    assert.equal(template.Outputs?.[OUTPUT_KEYS.firesQueueUrl]?.Value, '${DispatchFiresQueue}', 'a by-hand fire queues on the lane the task reads');
    assert.equal(template.Outputs?.[OUTPUT_KEYS.logGroup]?.Value, '${DispatchLogGroup}', 'a by-hand fire finds its turn by the task\'s line for it');
  });
});

/**
 * A record one dispatcher turn writes for a later one lives in
 * the stack's one table; logs are never read back as state.
 */
describe('fitness: the dispatcher keeps its state in one table, and the receiver its own (dispatcher-state.md)', () => {
  const tables = Object.entries(template.Resources).filter(([, r]) => r?.Type === 'AWS::DynamoDB::Table');
  const taskStatements = inlinePolicyStatements(template, 'DispatchRole');
  const receiverStatements = inlinePolicyStatements(template, 'WebhookRole');
  const dynamoGrants = (statements: Statement[]) => statements.filter((s) => actionsOf(s).some((a) => a.startsWith('dynamodb:')));
  const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));

  // The receiver is the internet-facing function: a different access
  // boundary, the one exception the file names to a table per use.
  test('two tables: the state table, and the hook table the receiver reads', () => {
    assert.deepEqual(tables.map(([id]) => id).sort(), ['DispatchHookTable', 'DispatchStateTable']);
  });

  test('each is on demand, keyed pk/sk, with a TTL, and named by CloudFormation', () => {
    for (const [id, table] of tables) {
      assert.equal(table.Properties?.BillingMode, 'PAY_PER_REQUEST', id);
      assert.equal(table.Properties?.TableName, undefined, `${id}: a named table cannot be re-created`);
      assert.equal(table.Properties?.TimeToLiveSpecification?.Enabled, true, id);
      assert.equal(
        table.Properties?.TimeToLiveSpecification?.AttributeName, STATE_TTL_ATTRIBUTE,
        `${id} expires the attribute the delivered records are stamped with`,
      );
      assert.deepEqual(table.Properties?.KeySchema, [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], id);
    }
  });

  test('the task is handed both, and the receiver the hook table alone', () => {
    assert.equal(env.get('DISPATCH_STATE_TABLE'), '${DispatchStateTable}');
    assert.equal(env.get('DISPATCH_HOOK_TABLE'), '${DispatchHookTable}');
    const receiver = template.Resources.WebhookFunction?.Properties?.Environment?.Variables ?? {};
    assert.equal(receiver.HOOK_TABLE, '${DispatchHookTable}');
    assert.ok(!JSON.stringify(receiver).includes('DispatchStateTable'), 'the receiver is not told of the state table');
  });

  test('the task reaches the state table\'s items, and only puts the hook table\'s', () => {
    const items = new Set(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:Query']);
    const grants = dynamoGrants(taskStatements);
    const onState = grants.filter((s) => resourcesOf(s).includes('${DispatchStateTable.Arn}'));
    const onHooks = grants.filter((s) => resourcesOf(s).includes('${DispatchHookTable.Arn}'));
    assert.ok(onState.length > 0);
    for (const s of grants) {
      for (const a of actionsOf(s)) assert.ok(items.has(a), `${a} is not an item action`);
      assert.equal(resourcesOf(s).length, 1, 'one table per statement');
    }
    assert.deepEqual(onHooks.flatMap(actionsOf), ['dynamodb:PutItem']);
    assert.equal(onState.length + onHooks.length, grants.length, 'the task reaches no other table');
  });

  test('the receiver holds GetItem and UpdateItem on the hook table, and nothing on the state table', () => {
    const grants = dynamoGrants(receiverStatements);
    assert.deepEqual(grants.flatMap(actionsOf).sort(), ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    assert.deepEqual([...new Set(grants.flatMap(resourcesOf))], ['${DispatchHookTable.Arn}']);
    assert.ok(!JSON.stringify(receiverStatements).includes('DispatchStateTable'));
  });

  test('the task reads no log back', () => {
    const reads = taskStatements.flatMap(actionsOf).filter((a) => a.startsWith('logs:'));
    assert.deepEqual(reads, []);
    for (const file of readdirSync(resolve(ROOT, 'dispatch'), { recursive: true }).map(String).filter((f) => f.endsWith('.mjs') && !f.includes('node_modules'))) {
      assert.doesNotMatch(readFileSync(resolve(ROOT, 'dispatch', file), 'utf8'), /client-cloudwatch-logs/, `dispatch/${file} reads the logs`);
    }
  });
});

describe('infra/governor.cfn.yml — the grants', () => {
  const taskStatements = inlinePolicyStatements(template, 'DispatchRole');
  const executionStatements = inlinePolicyStatements(template, 'DispatchExecutionRole');
  const webhookStatements = inlinePolicyStatements(template, 'WebhookRole');

  test('every role holds its policy inline, where this test can read all of it', () => {
    for (const id of ['DispatchRole', 'DispatchExecutionRole', 'WebhookRole', 'StarterRole', 'WakeRole']) {
      assert.equal(template.Resources[id]?.Properties?.ManagedPolicyArns, undefined, `${id} attaches a managed policy`);
      assert.ok(inlinePolicyStatements(template, id).length > 0, `no inline statements on ${id}`);
    }
  });

  // The task is the lane's only reader (dispatch/lane.mjs): it takes each
  // fire and deletes it. The sign-off sweep waits for replies only while no
  // fire is queued (scripts/lib/session-signoff.mjs): it counts the lane. A
  // close queues an `unblocked` fire per ticket it blocked
  // (dispatch/unblocked.mjs). A fire the task refuses goes to the
  // dead-letter queue, which it may only send to.
  test('the task takes fires off the lane, counts it and sends to it, and only sends to its dead-letter queue', () => {
    const sqs = taskStatements.filter((s) => actionsOf(s).some((a) => a.startsWith('sqs:')));
    const on = (arn: string) => sqs.filter((s) => resourcesOf(s).includes(arn)).flatMap(actionsOf).sort();
    assert.deepEqual(on('${DispatchFiresQueue.Arn}'), ['sqs:DeleteMessage', 'sqs:GetQueueAttributes', 'sqs:ReceiveMessage', 'sqs:SendMessage']);
    assert.deepEqual(on('${DispatchFiresDeadQueue.Arn}'), ['sqs:SendMessage']);
    for (const statement of sqs) assert.equal(resourcesOf(statement).length, 1, `${sidOf(statement)} names more than one queue`);
    const container = template.Resources.DispatchTaskDefinition?.Properties?.ContainerDefinitions?.[0];
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('DISPATCH_FIRES_QUEUE_URL'), '${DispatchFiresQueue}');
    assert.equal(env.get('DISPATCH_FIRES_DEAD_QUEUE_URL'), '${DispatchFiresDeadQueue}');
  });

  test('names the environment aliases parameter to the task', () => {
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('ENVIRONMENT_ALIASES_PARAMETER'), ENVIRONMENT_ALIASES);
  });

  test('the task reads its three secrets and the environment aliases, writes the login alone, and nothing else', () => {
    assert.deepEqual(
      [...new Set(taskStatements.flatMap(actionsOf))].sort(),
      ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query', 'dynamodb:UpdateItem', 'ecs:DescribeTaskDefinition', 'iam:PassRole', 'scheduler:CreateSchedule', 'scheduler:UpdateSchedule', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes', 'sqs:ReceiveMessage', 'sqs:SendMessage', 'ssm:GetParameter', 'ssm:PutParameter'],
    );
    const puts = taskStatements.filter((s) => actionsOf(s).includes('ssm:PutParameter'));
    assert.equal(puts.length, 1);
    assert.deepEqual(resourcesOf(puts[0]!), [loginArn], 'PutParameter reaches a parameter that is not the login');
    const gets = taskStatements.filter((s) => actionsOf(s).includes('ssm:GetParameter'));
    assert.deepEqual(new Set(gets.flatMap(resourcesOf)), new Set([loginArn, appArn, writerArn, aliasesArn]));
  });

  // The sweep reads each session's sign-off from the session's own events
  // (scripts/lib/session-signoff.mjs); no session writes a record for it.
  describe('fitness: the task role holds no grant on sign-off keys (session-signoff.md)', () => {
    test('no statement reaches the drop box, and the task is not told where it is', () => {
      const s3 = taskStatements.filter((s) => actionsOf(s).some((a) => a.startsWith('s3:')) || resourcesOf(s).some((r) => /session-logs|signoff/.test(r)));
      assert.deepEqual(s3, [], JSON.stringify(s3));
      const container = template.Resources.DispatchTaskDefinition?.Properties?.ContainerDefinitions?.[0];
      const names = (container?.Environment ?? []).map((e: { Name: string }) => e.Name);
      assert.ok(!names.includes('SESSION_LOG_BUCKET'), names.join());
    });
  });

  test('the execution role pulls the one image and writes the one log group', () => {
    const pulls = executionStatements.filter((s) => actionsOf(s).includes('ecr:BatchGetImage'));
    assert.equal(pulls.length, 1);
    const repo = (steps.find(buildsImage)?.with?.repo_name ?? '') as string;
    assert.deepEqual(resourcesOf(pulls[0]!), [`arn:aws:ecr:us-east-1:${ACCOUNT}:repository/${repo}`], 'the pull grant names a repository the workflow does not push to');
    // `!GetAtt LogGroup.Arn` is `…:log-group:<name>:*`; appending another
    // `:*` demands two segments after the name and misses the group itself.
    const logs = executionStatements.filter((s) => actionsOf(s).includes('logs:PutLogEvents'));
    assert.equal(logs.length, 1);
    assert.deepEqual(resourcesOf(logs[0]!), ['${DispatchLogGroup.Arn}']);
  });

  test('no statement is a wildcard, except the three calls that take no resource', () => {
    for (const s of [...taskStatements, ...executionStatements, ...webhookStatements, ...inlinePolicyStatements(template, 'WakeRole')]) {
      assert.ok(!actionsOf(s).some((a) => a === '*' || a.endsWith(':*')), `wildcard action in ${sidOf(s)}`);
      if (resourcesOf(s).includes('*')) {
        // DescribeTaskDefinition: the lane asks for its family's newest
        // revision, to leave once a deploy has replaced it (dispatch/lane.mjs).
        assert.ok(['ecr:GetAuthorizationToken', 'ecs:ListTasks', 'ecs:DescribeTaskDefinition'].includes(actionsOf(s).join()), `wildcard resource in ${sidOf(s)}`);
        if (actionsOf(s).join() === 'ecs:ListTasks') assert.ok(s.Condition?.ArnEquals?.['ecs:cluster'], 'ListTasks on every cluster');
      }
    }
  });

  // A failed first create is cleared by deleting this stack, which must not
  // take the login, the App key or the writer with it.
  test('creates no parameter: CloudFormation writes only a String, which would store a secret unencrypted', () => {
    assert.deepEqual(resourcesOfType(template, 'AWS::SSM::Parameter'), []);
  });

  describe('fitness: nothing reads Secrets Manager, and no role may (public-repo.md)', () => {
    test('no stack defines a Secrets Manager secret', () => {
      for (const file of ['infra/governor.cfn.yml', 'infra/bootstrap.cfn.yml']) {
        const stack = loadTemplate(resolve(ROOT, file), substitutions);
        assert.deepEqual(resourcesOfType(stack, 'AWS::SecretsManager::Secret').map(([id]) => id), [], `${file} defines a secret`);
      }
    });

    test('no role\'s policy in either stack names a Secrets Manager action, and nothing refers to the two dropped secrets', () => {
      for (const file of ['infra/governor.cfn.yml', 'infra/bootstrap.cfn.yml']) {
        const text = readFileSync(resolve(ROOT, file), 'utf8').split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
        assert.doesNotMatch(text, /secretsmanager:/, `${file} allows a Secrets Manager action`);
        assert.doesNotMatch(text, /(!Ref|!GetAtt|\$\{)\s*(Webhook|Hook)Secret\b/, `${file} still refers to one of the two dropped secrets`);
      }
    });

    test('no code that runs calls Secrets Manager, but the script that moves the old values out', () => {
      const files = ['dispatch', 'scripts', '.github/workflows', '.github/actions'].flatMap((dir) =>
        readdirSync(resolve(ROOT, dir), { recursive: true, encoding: 'utf8' }).map((f) => `${dir}/${f}`))
        .filter((f) => /\.(mjs|cjs|py|yml|json)$/.test(f) && !f.includes('node_modules') && f !== 'scripts/move-secrets.mjs');
      for (const file of files) {
        assert.doesNotMatch(readFileSync(resolve(ROOT, file), 'utf8'), /secretsmanager|client-secrets-manager|SecretsManagerClient/, file);
      }
    });
  });
});

describe('infra/governor.cfn.yml — the schedule', () => {
  const rule = template.Resources.ScheduleRule;
  const target = rule?.Properties?.Targets?.[0];

  /**
   * The rule invokes the receiver rather than RunTask directly, so the
   * schedule and a webhook delivery share one running-task guard: a task a
   * delivery started at :10 is still running at :17, and a rule that ran
   * the task itself would start a second turn refreshing the same login.
   */
  test('fires the receiver with the schedule event, and is allowed to', () => {
    assert.equal(rule?.Type, 'AWS::Events::Rule');
    assert.equal(rule?.Properties?.State, 'ENABLED');
    assert.equal(target?.Arn, '${WebhookFunction.Arn}');
    assert.equal(target?.EcsParameters, undefined, 'the rule must not start the task itself');
    assert.deepEqual(JSON.parse(target?.Input ?? 'null'), { kind: 'schedule' });
    // A receiver EventBridge could not invoke is retried, inside the lane's
    // five-minute deduplication window, so a retry of a fire it did queue is
    // not a second fire.
    assert.ok(Number(target?.RetryPolicy?.MaximumRetryAttempts) >= 1, 'a throttled invoke loses the schedule fire for an hour');
    assert.ok(Number(target?.RetryPolicy?.MaximumEventAgeInSeconds) <= 300, 'a retry past the deduplication window could queue a second fire');
    const permission = template.Resources.SchedulePermission?.Properties;
    assert.equal(permission?.Principal, 'events.amazonaws.com');
    assert.equal(permission?.FunctionName, '${WebhookFunction}');
    assert.equal(permission?.SourceArn, '${ScheduleRule.Arn}');
    assert.equal(template.Resources.DispatchEventsRole, undefined, 'no role starts the task but the receiver\'s');
    assert.equal(template.Parameters?.SubnetIds?.Type, 'List<AWS::EC2::Subnet::Id>');
  });

  // `aws cloudformation deploy` keeps a parameter it is not given, so a new
  // default alone would leave a deployed stack on its old schedule.
  test('fires every hour at :17, and the deploy passes that schedule', () => {
    const hourly = 'cron(17 * * * ? *)';
    assert.equal(template.Parameters?.ScheduleExpression?.Default, hourly);
    assert.equal(rule?.Properties?.ScheduleExpression, '${ScheduleExpression}');
    const apply = steps.find(appliesStack('governor'));
    assert.match(apply?.run ?? '', /"ScheduleExpression=\$\{SCHEDULE_EXPRESSION\}"/);
    assert.equal(apply?.env?.SCHEDULE_EXPRESSION, hourly, 'the deploy passes the template\'s default');
  });

});

/**
 * The wake at the login's reset (dispatch/wake.mjs): the task sets one
 * Scheduler schedule, under one name, that fires the receiver as the
 * hourly rule does. Scheduler invokes the receiver as a role of its own,
 * which the task may pass and nothing else may.
 */
describe('infra/governor.cfn.yml — the wake at the login\'s reset', () => {
  const taskStatements = inlinePolicyStatements(template, 'DispatchRole');
  const wakeStatements = inlinePolicyStatements(template, 'WakeRole');
  const scheduleArn = `arn:aws:scheduler:us-east-1:${ACCOUNT}:schedule/default/${WAKE_SCHEDULE}`;
  const receiverArn = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${template.Resources.WebhookFunction?.Properties?.FunctionName}`;

  test('the task may create and update the one named schedule, and pass the wake role alone', () => {
    const scheduler = taskStatements.filter((s) => actionsOf(s).some((a) => a.startsWith('scheduler:')));
    assert.deepEqual(scheduler.flatMap(actionsOf).sort(), ['scheduler:CreateSchedule', 'scheduler:UpdateSchedule']);
    assert.deepEqual(scheduler.flatMap(resourcesOf), [scheduleArn]);
    const pass = taskStatements.filter((s) => actionsOf(s).includes('iam:PassRole'));
    assert.equal(pass.length, 1);
    assert.deepEqual(actionsOf(pass[0]!), ['iam:PassRole']);
    assert.deepEqual(resourcesOf(pass[0]!), ['${WakeRole.Arn}']);
    assert.equal(pass[0]!.Condition?.StringEquals?.['iam:PassedToService'], 'scheduler.amazonaws.com');
  });

  test('the wake role is Scheduler\'s, and may invoke the receiver and nothing else', () => {
    const role = template.Resources.WakeRole;
    assert.equal(role?.Type, 'AWS::IAM::Role');
    assert.equal(role?.Properties?.AssumeRolePolicyDocument?.Statement?.[0]?.Principal?.Service, 'scheduler.amazonaws.com');
    assert.equal(role?.Properties?.ManagedPolicyArns, undefined);
    assert.deepEqual(wakeStatements.flatMap(actionsOf), ['lambda:InvokeFunction']);
    assert.deepEqual(wakeStatements.flatMap(resourcesOf), [receiverArn]);
  });

  test('the receiver allows Scheduler to invoke it for that schedule alone', () => {
    const permission = template.Resources.WakePermission?.Properties;
    assert.equal(permission?.Action, 'lambda:InvokeFunction');
    assert.equal(permission?.Principal, 'scheduler.amazonaws.com');
    assert.equal(permission?.FunctionName, '${WebhookFunction}');
    assert.equal(permission?.SourceArn, scheduleArn);
  });

  test('the task is told the receiver and the wake role', () => {
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('DISPATCH_WAKE_TARGET'), receiverArn);
    assert.equal(env.get('DISPATCH_WAKE_ROLE'), '${WakeRole.Arn}');
  });

  // The task names the receiver and passes the wake role; the starter
  // passes the task's role; the receiver calls the starter. A reference
  // across any of those that closes the loop fails the deploy.
  test('no resource refers back to itself through the others', () => {
    const ids = new Set(Object.keys(template.Resources));
    const edges = new Map<string, string[]>();
    for (const [id, resource] of Object.entries(template.Resources)) {
      const text = JSON.stringify(resource);
      const named = [...text.matchAll(/\$\{([A-Za-z0-9]+)(?:\.[A-Za-z.]+)?\}/g)].map((m) => m[1]!).filter((n) => ids.has(n));
      edges.set(id, [...new Set([...named, ...asList((resource as { DependsOn?: unknown }).DependsOn)])]);
    }
    const state = new Map<string, 'open' | 'done'>();
    const visit = (id: string, path: string[]): void => {
      if (state.get(id) === 'done') return;
      assert.notEqual(state.get(id), 'open', `a reference cycle: ${[...path, id].join(' -> ')}`);
      state.set(id, 'open');
      for (const next of edges.get(id) ?? []) visit(next, [...path, id]);
      state.set(id, 'done');
    };
    for (const id of ids) visit(id, []);
  });
});

describe('infra/governor.cfn.yml — the alarms', () => {
  // CloudFormation refuses an alarm description past 1024 characters, and
  // the deploy fails with it.
  test('every alarm description fits CloudWatch\'s 1024 characters', () => {
    const alarms = Object.entries(template.Resources).filter(([, r]) => r?.Type === 'AWS::CloudWatch::Alarm');
    assert.ok(alarms.length > 0);
    for (const [name, alarm] of alarms) {
      const description = alarm?.Properties?.AlarmDescription ?? '';
      assert.ok(description.length <= 1024, `${name}: ${description.length} characters`);
    }
  });

  // The profile that may write a secret is the operator's own name, and
  // governor sets up none, so a page gives the placeholder the docs use.
  test('no alarm description names an AWS profile, only the placeholder', () => {
    const alarms = Object.entries(template.Resources).filter(([, r]) => r?.Type === 'AWS::CloudWatch::Alarm');
    for (const [name, alarm] of alarms) {
      const description = alarm?.Properties?.AlarmDescription ?? '';
      assert.doesNotMatch(description, /--profile (?!<p>)/, name);
    }
  });

  test('a turn that failed is a tripwire, read off the line the task logs, never off a level', () => {
    const filter = template.Resources.DispatchFailuresFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.match(filter?.Properties?.FilterPattern ?? '', /\$\.event = "dispatch-failed"/);
    assert.doesNotMatch(filter?.Properties?.FilterPattern ?? '', /\$\.level/);
    const published = filter?.Properties?.MetricTransformations?.[0];
    const alarm = template.Resources.DispatchErrorsAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
  });

  /**
   * A turn that refuses to plan from a stale runs list exits 0, so the
   * failures filter never hears it. A run of stale answers would
   * silence every deploy notice with only log lines to say so.
   */
  test('a turn that refused a stale runs list is a tripwire, read off its own event, never off a level', () => {
    const filter = template.Resources.DispatchStaleRunsFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.match(filter?.Properties?.FilterPattern ?? '', /\$\.event = "dispatch-stale-runs"/);
    assert.doesNotMatch(filter?.Properties?.FilterPattern ?? '', /\$\.level/);
    const published = filter?.Properties?.MetricTransformations?.[0];
    assert.notEqual(published?.MetricName, template.Resources.DispatchFailuresFilter?.Properties?.MetricTransformations?.[0]?.MetricName);
    const alarm = template.Resources.DispatchStaleRunsAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.equal(alarm?.Properties?.Threshold, 1, 'one refusal pages');
    assert.equal(alarm?.Properties?.EvaluationPeriods, 1);
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    const description = alarm?.Properties?.AlarmDescription ?? '';
    assert.match(description, /\/governor\b/, 'the description names where the line is');
    assert.match(description, /dispatch-stale-runs/);
    // A red CI refused this way told no suspect either: the page says so.
    assert.match(description, /\bCI\b/, 'a refused CI run owes its suspects a telling too');
    // The next run of the workflow tells the refused run's merges.
    assert.match(description, /next run of the same workflow/i, 'the page says the next run catches up');
    assert.match(description, /by hand/i, 'and when hand work is still owed');
  });

  /**
   * The refresh token's expiry is fixed at mint: the login dies about
   * four weeks on however often it is used. Each turn within three days of it
   * logs `dispatch-login-expiring`; this pages while there is time to re-mint.
   */
  test('a login near its refresh expiry pages, read off its own event, never off a level', () => {
    const filter = template.Resources.DispatchLoginExpiringFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.match(filter?.Properties?.FilterPattern ?? '', /\$\.event = "dispatch-login-expiring"/);
    assert.doesNotMatch(filter?.Properties?.FilterPattern ?? '', /\$\.level/);
    const published = filter?.Properties?.MetricTransformations?.[0];
    const others = [template.Resources.DispatchFailuresFilter, template.Resources.DispatchStaleRunsFilter]
      .map((f) => f?.Properties?.MetricTransformations?.[0]?.MetricName);
    assert.ok(!others.includes(published?.MetricName), 'its own metric');
    const alarm = template.Resources.DispatchLoginExpiringAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /mint-claude-login\.mjs --profile <p>/, 'the page names the re-mint');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /<p> is an AWS profile that may write governor\/claude-login/, 'and says what <p> stands for');
    // The window the page names is the one the turn warns in.
    const days = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'][LOGIN_EXPIRY_WARNING_MS / 86_400_000];
    assert.match(alarm?.Properties?.AlarmDescription ?? '', new RegExp(`within ${days} days`));
    assert.equal(alarm?.Properties?.Threshold, 1);
    assert.equal(alarm?.Properties?.Period, 86400, 'a day: one page across the window, not one per turn');
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions, 'the same action as the errors alarm');
  });

  /**
   * A ticket the dispatcher claimed with no marker naming a session
   * stays under development with nobody known to be on it, and no fire
   * selects it again: it pages, read off its own event.
   */
  test('a stranded claim pages, read off its own event, never off a level', () => {
    const filter = template.Resources.DispatchClaimStrandedFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.match(filter?.Properties?.FilterPattern ?? '', /\$\.event = "dispatch-claim-stranded"/);
    assert.doesNotMatch(filter?.Properties?.FilterPattern ?? '', /\$\.level/);
    const published = filter?.Properties?.MetricTransformations?.[0];
    const others = [template.Resources.DispatchFailuresFilter, template.Resources.DispatchStaleRunsFilter, template.Resources.DispatchLoginExpiringFilter]
      .map((f) => f?.Properties?.MetricTransformations?.[0]?.MetricName);
    assert.ok(!others.includes(published?.MetricName), 'its own metric');
    const alarm = template.Resources.DispatchClaimStrandedAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /dispatch-claim-stranded/);
    assert.equal(alarm?.Properties?.Threshold, 1);
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions, 'the same action as the errors alarm');
  });

  /**
   * A session held at the ceiling of messages about one subject may be
   * answering governor in a loop: the first held send of the hour pages,
   * read off its own event, and the later ones log another.
   */
  test('a session at the message ceiling pages, read off its own event, never off a level', () => {
    const filter = template.Resources.DispatchSessionLoopFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.equal(filter?.Properties?.FilterPattern, `{ $.event = "${MESSAGE_CAPPED}" }`);
    assert.notEqual(MESSAGE_HELD, MESSAGE_CAPPED, 'a later held send does not page');
    const published = filter?.Properties?.MetricTransformations?.[0];
    const others = Object.entries(template.Resources)
      .filter(([name, r]) => name !== 'DispatchSessionLoopFilter' && (r as { Type?: string }).Type === 'AWS::Logs::MetricFilter')
      .map(([, f]) => (f as { Properties?: { MetricTransformations?: Array<{ MetricName?: string }> } }).Properties?.MetricTransformations?.[0]?.MetricName);
    assert.ok(published?.MetricName, 'the filter publishes a metric');
    assert.ok(!others.includes(published?.MetricName), 'its own metric');
    const alarm = template.Resources.DispatchSessionLoopAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.equal(alarm?.Properties?.AlarmName, 'governor-session-loop');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.ok((alarm?.Properties?.AlarmDescription ?? '').includes(MESSAGE_CAPPED), 'the page names the line to read');
    assert.equal(alarm?.Properties?.Threshold, 1);
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions, 'the same action as the errors alarm');
  });

  test('the ceiling is a stack parameter, 20 by default, passed to the task', () => {
    const parameter = template.Parameters?.MessageCeiling;
    assert.equal(parameter?.Default, String(MESSAGE_CEILING));
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('MESSAGE_CEILING'), '${MessageCeiling}');
  });

  /**
   * A session governor started whose record failed to write gets no
   * human-only check from the PR review, so its PRs can clear a ticket's
   * mode label: it pages, read off its own event.
   */
  test('an unrecorded session pages, read off its own event, never off a level', () => {
    const filter = template.Resources.DispatchSessionUnrecordedFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.equal(filter?.Properties?.FilterPattern, `{ $.event = "${SESSION_UNRECORDED}" }`);
    const published = filter?.Properties?.MetricTransformations?.[0];
    const others = Object.entries(template.Resources)
      .filter(([name, r]) => name !== 'DispatchSessionUnrecordedFilter' && (r as { Type?: string }).Type === 'AWS::Logs::MetricFilter')
      .map(([, f]) => (f as { Properties?: { MetricTransformations?: Array<{ MetricName?: string }> } }).Properties?.MetricTransformations?.[0]?.MetricName);
    assert.ok(published?.MetricName, 'the filter publishes a metric');
    assert.ok(!others.includes(published?.MetricName), 'its own metric');
    const alarm = template.Resources.DispatchSessionUnrecordedAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.ok((alarm?.Properties?.AlarmDescription ?? '').includes(SESSION_UNRECORDED), 'the page names the line to read');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /names no session.*sessions list.*session name/, 'the page covers a launch that printed no session');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', new RegExp(`names no session.*${SESSION_LATE}`), 'a page with no session URL points to the late-session line, which names it');
    assert.equal(alarm?.Properties?.Threshold, 1);
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions, 'the same action as the errors alarm');
  });

  /**
   * A served repo's config file that fails its schema, a repo whose
   * launch started nothing, a periodic naming a connector the account
   * has not connected, and a periodic whose routine the routines API
   * refused, each page off their own event; a repo with no file pages
   * nobody.
   */
  test('an invalid config file, a skipped repo, a missing connector and a refused routine each page, read off their own event', () => {
    for (const [name, event] of [['DispatchConfigInvalid', 'dispatch-config-invalid'], ['DispatchRepoSkipped', 'dispatch-repo-skipped'], ['DispatchConnectorMissing', 'dispatch-connector-missing'], ['DispatchRoutineRefused', 'dispatch-routine-refused']]) {
      const filter = template.Resources[`${name}Filter`];
      assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}', name);
      assert.match(filter?.Properties?.FilterPattern ?? '', new RegExp(`\\$\\.event = "${event}"`), name);
      assert.doesNotMatch(filter?.Properties?.FilterPattern ?? '', /\$\.level/);
      const published = filter?.Properties?.MetricTransformations?.[0];
      const alarm = template.Resources[`${name}Alarm`];
      assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm', name);
      assert.ok(published?.MetricName, `${name}: the filter publishes a metric`);
      assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace, name);
      assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
      assert.equal(alarm?.Properties?.Threshold, 1, name);
      assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching', name);
      assert.match(alarm?.Properties?.AlarmDescription ?? '', new RegExp(`^\\[tripwire\\].*${event}`));
      assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions);
    }
    assert.ok(!Object.values(template.Resources).some((r) => /dispatch-not-served/.test(JSON.stringify((r as { Properties?: unknown }).Properties ?? {}))), 'a repo with no file pages nobody');
  });

  test('the owner list is a parameter the task reads; the cloud environment is each repo\'s file\'s, not the stack\'s', () => {
    assert.equal(template.Parameters?.DispatchOwners?.Default, undefined, 'the owner list names nobody until the deploy sets it');
    assert.equal(template.Parameters?.ClaudeRemoteEnvId, undefined);
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('DISPATCH_OWNERS'), '${DispatchOwners}');
    assert.ok(!env.has('CLAUDE_REMOTE_ENV_ID'));
  });

  test('a task EventBridge could not start is a tripwire on the rule', () => {
    const alarm = template.Resources.DispatchNotStartedAlarm;
    assert.equal(alarm?.Properties?.Namespace, 'AWS/Events');
    assert.equal(alarm?.Properties?.MetricName, 'FailedInvocations');
    assert.deepEqual(alarm?.Properties?.Dimensions, [{ Name: 'RuleName', Value: '${ScheduleRule}' }]);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
  });

  /**
   * A task whose container never ran (a pull refused, no placement, an ENI
   * that would not attach) logs nothing, and the RunTask that started it
   * succeeded, so neither alarm above hears it. ECS says so on the
   * task's STOPPED event; the rule writes that event into the task's own
   * log group for the operator to read, and hands it to the starter, which
   * starts the next attempt. The alarm counts the rule's own matches, so a
   * log write EventBridge could not make still alarms.
   */
  test('a task that never started its container is logged and followed by another, read off the ECS stop event', () => {
    const rule = template.Resources.DispatchNotRunRule;
    assert.equal(rule?.Type, 'AWS::Events::Rule');
    assert.equal(rule.Properties?.State, 'ENABLED');
    assert.deepEqual(rule.Properties?.EventPattern, {
      source: ['aws.ecs'],
      'detail-type': ['ECS Task State Change'],
      detail: {
        clusterArn: ['${DispatchCluster.Arn}'],
        lastStatus: ['STOPPED'],
        stopCode: ['TaskFailedToStart'],
      },
    });
    const targets: Array<{ Arn?: string }> = rule.Properties?.Targets ?? [];
    assert.deepEqual(
      targets.map((t) => t.Arn).sort(),
      [DISPATCH_LOG_TARGET, '${StarterFunction.Arn}'].sort(),
      'the rule writes the event into the dispatch log group and hands it to the starter',
    );
    assert.match(String(rule.Properties?.Name ?? ''), /^governor-/, 'every name the stack gives starts governor-');

    // EventBridge writes to a log group on the group's resource policy, not a role.
    const policies = resourcesOfType(template, 'AWS::Logs::ResourcePolicy');
    assert.equal(policies.length, 1);
    const document = JSON.parse(String(policies[0]![1].Properties?.PolicyDocument)) as { Statement: Statement[] };
    assert.equal(document.Statement.length, 1);
    const grant = document.Statement[0]!;
    assert.deepEqual(new Set(asList((grant as { Principal?: { Service?: string | string[] } }).Principal?.Service)), new Set(['events.amazonaws.com', 'delivery.logs.amazonaws.com']));
    assert.deepEqual(new Set(actionsOf(grant)), new Set(['logs:CreateLogStream', 'logs:PutLogEvents']));
    assert.deepEqual(resourcesOf(grant), ['${DispatchLogGroup.Arn}'], 'the policy reaches a group that is not the dispatch group');

    const alarm = template.Resources.DispatchNotRunAlarm;
    assert.equal(alarm?.Type, 'AWS::CloudWatch::Alarm');
    assert.match(String(alarm?.Properties?.AlarmName), /^governor-/);
    // Counted on the rule, not off the log it writes: a delivery the log
    // group's policy refused would otherwise leave the tripwire deaf.
    assert.equal(alarm?.Properties?.Namespace, 'AWS/Events');
    assert.equal(alarm?.Properties?.MetricName, 'TriggeredRules');
    assert.deepEqual(alarm?.Properties?.Dimensions, [{ Name: 'RuleName', Value: '${DispatchNotRunRule}' }]);
    assert.equal(alarm?.Properties?.Statistic, 'Sum');
    assert.ok(Number(alarm?.Properties?.Period) * Number(alarm?.Properties?.EvaluationPeriods) <= 900, 'heard within fifteen minutes');
    // The starter's next attempt absorbs a transient, so one stop does not
    // page: as many stops in the window as one chain's attempts is a fault
    // the attempts are not beating. A chain the starter gives up on pages
    // through this alarm alone.
    assert.equal(alarm?.Properties?.Threshold, MAX_START_ATTEMPTS);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /MAX_START_ATTEMPTS/, 'a threshold sized off a code constant names it');
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /\/governor\b/, 'the description names where the stop reason is');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /stoppedReason/);
  });

  /**
   * A task that ran leaves only its container's output in /governor, so
   * nothing recorded how long it took to start, or how much of that was the
   * image pull. A second rule writes every other stop event there, with its
   * pull and start times, and no event is written twice.
   */
  describe('every dispatcher task\'s stop event is logged once', () => {
    const stopRules = resourcesOfType(template, 'AWS::Events::Rule').filter(([, r]) => r.Properties?.EventPattern);
    const rule = template.Resources.DispatchTaskStoppedRule;

    test('a task that ran and stopped has its stop event written into /governor', () => {
      assert.equal(rule?.Type, 'AWS::Events::Rule');
      assert.equal(rule?.Properties?.State, 'ENABLED');
      assert.match(String(rule?.Properties?.Name ?? ''), /^governor-/);
      assert.deepEqual(rule?.Properties?.EventPattern, {
        source: ['aws.ecs'],
        'detail-type': ['ECS Task State Change'],
        detail: {
          clusterArn: ['${DispatchCluster.Arn}'],
          lastStatus: ['STOPPED'],
          // A value-matching filter only matches a field the event carries,
          // so a stop with no stopCode needs its own clause, or neither rule
          // would write it.
          stopCode: [{ 'anything-but': ['TaskFailedToStart'] }, { exists: false }],
        },
      });
      const targets: Array<{ Arn?: string }> = rule?.Properties?.Targets ?? [];
      assert.deepEqual(targets.map((t) => t.Arn), [DISPATCH_LOG_TARGET, '${StarterFunction.Arn}'], 'it logs the stop, and calls the starter for the fire that landed as the task exited');
    });

    test('the two rules split the stop codes, so no rule writes another\'s stop and the not-run rule is unchanged', () => {
      assert.deepEqual(stopRules.map(([id]) => id).sort(), ['DispatchNotRunRule', 'DispatchTaskStoppedRule']);
      assert.deepEqual(template.Resources.DispatchNotRunRule?.Properties?.EventPattern?.detail?.stopCode, ['TaskFailedToStart']);
      for (const [id, r] of resourcesOfType(template, 'AWS::CloudWatch::Alarm')) {
        const dims: Array<{ Value?: string }> = r.Properties?.Dimensions ?? [];
        assert.ok(!dims.some((d) => d.Value === '${DispatchTaskStoppedRule}'), `${id} counts the stop-event log rule`);
      }
      const invokers = Object.values(template.Resources).filter((r) => r.Type === 'AWS::Lambda::Permission' && String(r.Properties?.SourceArn).includes('DispatchTaskStoppedRule'));
      assert.deepEqual(invokers.map((r) => r.Properties?.FunctionName), ['${StarterFunction}'], 'the starter alone hears the stop-event rule, beside its log group');
    });

    test('no metric filter on /governor counts a stop event', () => {
      // An ECS Task State Change as EventBridge writes it into the group.
      const stopEvent = {
        version: '0',
        id: 'e1',
        'detail-type': 'ECS Task State Change',
        source: 'aws.ecs',
        account: ACCOUNT,
        time: '2026-11-01T16:43:10Z',
        region: 'us-east-1',
        resources: [],
        detail: {
          lastStatus: 'STOPPED',
          stopCode: 'EssentialContainerExited',
          createdAt: '2026-11-01T16:42:16Z',
          pullStartedAt: '2026-11-01T16:42:20Z',
          pullStoppedAt: '2026-11-01T16:42:41Z',
          startedAt: '2026-11-01T16:42:44Z',
          stoppedAt: '2026-11-01T16:43:09Z',
        },
      };
      const filters = resourcesOfType(template, 'AWS::Logs::MetricFilter').filter(([, f]) => f.Properties?.LogGroupName === '${DispatchLogGroup}');
      assert.ok(filters.length > 0);
      for (const [id, f] of filters) {
        const match = /^\{ \$\.(\w+) = "[^"]+" \}$/.exec(String(f.Properties?.FilterPattern));
        assert.ok(match, `${id} matches more than one top-level key`);
        assert.ok(!(match[1]! in stopEvent), `${id} matches a key a stop event carries`);
      }
    });
  });

  test('every alarm publishes to the stack\'s own alerts topic, which emails the address in Parameter Store', () => {
    for (const [id, r] of resourcesOfType(template, 'AWS::CloudWatch::Alarm')) {
      assert.deepEqual(r.Properties?.AlarmActions, ['${AlertsTopic}'], `${id} does not publish to the alerts topic`);
    }
    assert.equal(template.Resources.AlertsTopic?.Type, 'AWS::SNS::Topic');
    assert.deepEqual(template.Resources.AlertsTopic?.Properties?.Subscription, [{ Protocol: 'email', Endpoint: '${AlertEmail}' }]);
    // CloudFormation reads the address inside AWS on every apply, so it never
    // passes through GitHub, and a stack whose parameter is missing fails.
    assert.equal(template.Parameters?.AlertEmail?.Type, 'AWS::SSM::Parameter::Value<String>');
    assert.equal(template.Parameters?.AlertEmail?.Default, '/governor/alert-email');
    const apply = steps.find(appliesStack('governor'));
    assert.doesNotMatch(apply?.run ?? '', /AlertEmail=/, 'the deploy passes the address, which it should never hold');
    assert.equal(apply?.env?.ALERT_EMAIL, undefined);
  });

  test('no alarm carries a Retain in its steady-state home', () => {
    for (const [id, r] of Object.entries(template.Resources)) {
      if (r.Type === 'AWS::CloudWatch::Alarm') assert.equal(r.DeletionPolicy, undefined, `${id} is retained`);
    }
  });

  /**
   * AWS bills a custom metric for each hour it holds data. A filter with a
   * default value writes it for every line it does not match, so its metric
   * held data, and was billed, every hour whether or not its event happened.
   * Without one, a filter's metric holds no data in an hour with no match,
   * so an alarm on it must read missing data as not breaching. An alarm on
   * a metric no filter feeds is not bound here.
   */
  test('a filter writes only its matches, and an alarm on a filter\'s metric reads no data as OK', () => {
    const filters = resourcesOfType(template, 'AWS::Logs::MetricFilter');
    assert.ok(filters.length > 0);
    const fed = new Set<string>();
    for (const [id, f] of filters) {
      for (const t of f.Properties?.MetricTransformations ?? []) {
        assert.equal(t.DefaultValue, undefined, `${id} writes a default value on every line it does not match`);
        fed.add(`${t.MetricNamespace}/${t.MetricName}`);
      }
    }
    const onFed = resourcesOfType(template, 'AWS::CloudWatch::Alarm')
      .filter(([, a]) => fed.has(`${a.Properties?.Namespace}/${a.Properties?.MetricName}`));
    assert.ok(onFed.length > 0);
    for (const [id, a] of onFed) assert.equal(a.Properties?.TreatMissingData, 'notBreaching', id);
  });

  /**
   * EventBridge failing to hand a stop event to the starter or the log
   * group costs the stop's record and up to a minute's wait for the
   * backstop, so the owner chose to page nobody for it. The not-run alarm
   * counts the rule's matches, which a failed delivery does not change.
   */
  test('no alarm reads the not-run rule\'s failed deliveries', () => {
    const onRule = resourcesOfType(template, 'AWS::CloudWatch::Alarm')
      .filter(([, a]) => a.Properties?.Namespace === 'AWS/Events'
        && (a.Properties?.Dimensions ?? []).some((d: { Value?: string }) => d.Value === '${DispatchNotRunRule}'));
    assert.deepEqual(onRule.map(([, a]) => a.Properties?.MetricName), ['TriggeredRules']);
  });
});

describe('infra/governor.cfn.yml — the webhook receiver', () => {
  const fn = template.Resources.WebhookFunction;
  const statements = inlinePolicyStatements(template, 'WebhookRole');

  test('is the receiver in dispatch/webhook/, packaged from the directory the template names', () => {
    assert.equal(fn?.Properties?.Handler, 'handler.handler');
    assert.equal(fn?.Properties?.Code, '../dispatch/webhook/');
    assert.ok(existsSync(resolve(ROOT, 'infra', fn.Properties.Code, 'handler.mjs')), 'the handler the template names does not exist');
    assert.equal(fn?.Properties?.LoggingConfig?.LogFormat, 'JSON');
    assert.equal(fn?.Properties?.Role, '${WebhookRole.Arn}');
  });

  test('is reachable unsigned, since GitHub cannot sign SigV4, and verifies the HMAC instead', () => {
    assert.equal(template.Resources.WebhookUrl?.Properties?.AuthType, 'NONE');
    // A Function URL made after October 2025 answers 403 before the function
    // runs unless the policy grants the public both actions (AWS's urls-auth
    // page). The first registered hook's ping found the second one missing.
    // Either spelling of the function names the receiver: `!Ref` and
    // `!GetAtt ...Arn` both address it, and a stray public grant in the second
    // form is still a grant.
    const receiver = new Set(['${WebhookFunction}', '${WebhookFunction.Arn}']);
    const publicGrants = resourcesOfType(template, 'AWS::Lambda::Permission')
      .map(([, r]) => r.Properties ?? {})
      .filter((p) => receiver.has(String(p.FunctionName)) && p.Principal === '*');
    const url = publicGrants.find((p) => p.Action === 'lambda:InvokeFunctionUrl');
    assert.equal(url?.FunctionUrlAuthType, 'NONE');
    const invoke = publicGrants.find((p) => p.Action === 'lambda:InvokeFunction');
    assert.equal(invoke?.InvokedViaFunctionUrl, true, 'the public may invoke the receiver, through its URL alone');
    assert.equal(publicGrants.length, 2, 'the public holds the two grants the URL needs and nothing more');
    assert.equal(fn?.Properties?.Environment?.Variables?.WEBHOOK_SECRET_PARAMETER, PARAMETERS['webhook-secret']);
  });

  // The App's one webhook delivers every installation's events:
  // the receiver gates them on the owner list, and names no repo of its own.
  test('knows the owner list it routes deliveries for, and the lane it queues fires on', () => {
    const env = fn?.Properties?.Environment?.Variables ?? {};
    assert.equal(env.DISPATCH_OWNERS, '${DispatchOwners}');
    assert.equal(env.GITHUB_REPOSITORY, undefined, 'the receiver serves every listed owner\'s repos, not one');
    assert.equal(env.FIRES_QUEUE_URL, '${DispatchFiresQueue}');
  });

  // The receiver judges a label against the repo's ready labels in its
  // hook-table item, so no stack parameter lists labels and no deploy sets one.
  test('takes no list of labels: the receiver reads each repo\'s ready labels from the hook table', () => {
    assert.equal(fn?.Properties?.Environment?.Variables?.SELECT_LABELS, undefined);
    assert.equal(template.Parameters?.SelectLabels, undefined);
    const apply = steps.find(appliesStack('governor'));
    assert.doesNotMatch(apply?.run ?? '', /SelectLabels/);
    assert.equal(apply?.env?.SELECT_LABELS, undefined);
  });

  test('knows the dispatcher\'s App, whose comment alone is the PR review\'s', () => {
    assert.equal(fn?.Properties?.Environment?.Variables?.APP_ID, '${GitHubAppId}');
    assert.equal(template.Parameters?.GitHubAppId?.Default, undefined, 'a deploy that names no App fails, not a receiver that trusts no review');
  });

  test('takes every delivery as it comes: the lane serialises the fires, so nothing throttles GitHub', () => {
    assert.equal(fn?.Properties?.ReservedConcurrentExecutions, undefined);
  });

  test('may read its two keys, queue a fire and call the starter, and starts nothing itself', () => {
    const allowed = new Set(statements.flatMap(actionsOf));
    assert.deepEqual([...allowed].sort(), ['dynamodb:GetItem', 'dynamodb:UpdateItem', 'lambda:InvokeFunction', 'logs:CreateLogStream', 'logs:PutLogEvents', 'sqs:SendMessage', 'ssm:GetParameter']);
    const call = statements.find((s) => actionsOf(s).includes('lambda:InvokeFunction'))!;
    assert.deepEqual(resourcesOf(call), ['${StarterFunction.Arn}']);
    assert.equal(fn?.Properties?.Environment?.Variables?.STARTER_FUNCTION, '${StarterFunction}');
    const key = statements.find((s) => actionsOf(s).includes('ssm:GetParameter'))!;
    assert.deepEqual(resourcesOf(key).sort(), [arnOfParameter(PARAMETERS['hook-secret']), arnOfParameter(PARAMETERS['webhook-secret'])], 'the receiver can read a parameter that is not one of its keys');
    const send = statements.find((s) => actionsOf(s).includes('sqs:SendMessage'))!;
    assert.deepEqual(resourcesOf(send), ['${DispatchFiresQueue.Arn}']);
  });

  test('a receiver that throws is a tripwire; a refused signature is not a throw', () => {
    const alarm = template.Resources.WebhookErrorsAlarm;
    assert.equal(alarm?.Properties?.Namespace, 'AWS/Lambda');
    assert.equal(alarm?.Properties?.MetricName, 'Errors');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
  });

  // A hook's key is derived from this one secret (dispatch/webhook/hook.mjs),
  // which the operator writes once, and the operator's key script
  // (scripts/hook-key.mjs) reads by the same name.
  test('the receiver is told the hook secret\'s parameter', () => {
    assert.equal(fn?.Properties?.Environment?.Variables?.HOOK_SECRET_PARAMETER, PARAMETERS['hook-secret']);
  });

  test('a fire signed with a stale hook key pages, read off its own event', () => {
    const filter = template.Resources.HookKeyStaleFilter;
    assert.equal(filter?.Properties?.LogGroupName, '${DispatchLogGroup}');
    assert.match(filter?.Properties?.FilterPattern ?? '', /\$\.event = "hook-key-stale"/);
    const published = filter?.Properties?.MetricTransformations?.[0];
    const alarm = template.Resources.HookKeyStaleAlarm;
    assert.equal(alarm?.Properties?.AlarmName, 'governor-hook-key-stale');
    assert.equal(alarm?.Properties?.Namespace, published?.MetricNamespace);
    assert.equal(alarm?.Properties?.MetricName, published?.MetricName);
    assert.equal(alarm?.Properties?.Threshold, 1);
    assert.equal(alarm?.Properties?.TreatMissingData, 'notBreaching');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\].*hook-key-stale/);
    assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions);
  });

  // The receiver refuses a key older than the hook table's (route.mjs), so
  // the same alarm hears its line too. Lambda's JSON log format nests a line
  // logged as one object under `message`, so the filter matches that field.
  // A bare term would not do: an unsigned request's path and headers are
  // logged too, and a stranger could write the event's name into them.
  test('a stale key the receiver refused pages through the same alarm, read off the event field of the receiver\'s line', () => {
    const task = template.Resources.HookKeyStaleFilter?.Properties?.MetricTransformations?.[0];
    const filter = template.Resources.WebhookHookKeyStaleFilter;
    assert.equal(filter?.Type, 'AWS::Logs::MetricFilter');
    assert.equal(filter?.Properties?.LogGroupName, '${WebhookLogGroup}');
    assert.equal(filter?.Properties?.FilterPattern, `{ $.message.event = "${HOOK_KEY_STALE}" }`);
    const handler = readFileSync(resolve(ROOT, 'dispatch/webhook/handler.mjs'), 'utf8');
    assert.match(handler, /log: \(event, context = \{\}\) => console\.log\(\{ event, \.\.\.context \}\)/, 'the receiver logs each line as one object, which Lambda nests under message');
    const published = filter?.Properties?.MetricTransformations?.[0];
    assert.equal(published?.MetricNamespace, task?.MetricNamespace);
    assert.equal(published?.MetricName, task?.MetricName);
    assert.equal(published?.MetricValue, '1');
  });

  test('outputs the URL the workflow points the App\'s webhook at, and no secret', () => {
    assert.equal(template.Outputs?.WebhookUrl?.Value, '${WebhookUrl.FunctionUrl}');
    assert.equal(template.Outputs?.WebhookSecretArn, undefined);
  });

  test('the workflow points the App\'s webhook after the apply, the keys read from Parameter Store into the environment', () => {
    const apply = steps.findIndex(appliesStack('governor'));
    const point = steps.findIndex(runsScript('scripts/point-app-webhook.mjs'));
    assert.ok(apply >= 0 && point > apply, 'the App\'s webhook is pointed after the apply');
    const lines = (steps[point]!.run ?? '').split('\n');
    assert.ok(lines.some((l) => /ssm get-parameter --name \/governor\/webhook-secret --with-decryption/.test(l)));
    assert.ok(lines.some((l) => /ssm get-parameter --name \/governor\/github-app --with-decryption/.test(l)));
    const mask = lines.findIndex((l) => /^\s*echo "::add-mask::\$\{WEBHOOK_SECRET\}"$/.test(l));
    assert.ok(mask >= 0, 'the webhook key is masked');
    assert.ok(mask < lines.findIndex((l) => /point-app-webhook\.mjs/.test(l)), 'the mask must precede the script');
    for (const line of lines) {
      assert.doesNotMatch(line, /echo "(?!::add-mask::).*(WEBHOOK_SECRET|APP_PRIVATE_KEY)|point-app-webhook\.mjs\s+\S/, 'the keys must reach the script through the environment');
    }
    // GitHub holds only the deploy role's ARN and the drop box
    // (public-repo.md); the App key and the alert email live in Parameter
    // Store.
    const githubSecrets = [...new Set([...codeOnly.matchAll(/\bsecrets\.([A-Za-z_]+)/g)].map((m) => m[1]))].sort();
    assert.deepEqual(githubSecrets, ['AWS_DEPLOY_ROLE_ARN', 'DROP_BOX_URL'], 'a GitHub secret beyond the deploy role and the drop box');
  });

  // The operator writes the webhook key, the hook secret and the App key
  // once. The deploy reads them and makes none, so a missing one stops it
  // by name before either stack is applied.
  test('the workflow stops before it applies anything where a parameter it reads is missing, and names it', () => {
    const check = steps.findIndex(withId('parameters'));
    assert.ok(check >= 0, 'no step checks the parameters');
    assert.ok(check > steps.findIndex(usesAction('aws-actions/configure-aws-credentials')));
    assert.ok(check < steps.findIndex(appliesStack('governor-bootstrap')) && check < steps.findIndex(appliesStack('governor')), 'the check must precede both applies');
    const step = steps[check]!;
    assert.equal(step.if, undefined, 'the check runs on every deploy');
    const run = step.run ?? '';
    for (const name of [PARAMETERS['webhook-secret'], PARAMETERS['hook-secret'], PARAMETERS['github-app']]) {
      assert.ok(run.includes(name), `the check does not ask for ${name}`);
    }
    assert.match(run, /ssm get-parameters --names[^|]*--query 'InvalidParameters' --output text/, 'the check reads which names are missing, and no value');
    assert.doesNotMatch(run, /--with-decryption/);
    assert.match(run, /::error::.*\$\{MISSING/);
    assert.match(run, /exit 1/);
  });

  test('the workflow writes no parameter: the operator makes each secret', () => {
    assert.doesNotMatch(codeOnly, /put-parameter|PutParameter/);
  });

  test('the workflow packages the receiver before the apply, and applies the packaged template', () => {
    const pkg = steps.findIndex(runsCommand('cloudformation package'));
    const apply = steps.findIndex(appliesStack('governor'));
    assert.ok(pkg >= 0 && apply > pkg, 'the package step must precede the apply');
    assert.match(steps[pkg]!.run ?? '', /--template-file infra\/governor\.cfn\.yml/);
    assert.match(steps[apply]!.run ?? '', /--template-file "\$RUNNER_TEMP\/governor\.packaged\.yml"/);
  });

  // The rule's RetryPolicy covers EventBridge's delivery alone; a function
  // error on an async invoke is retried by Lambda itself, a minute then two
  // minutes later. Both retries land inside the lane's five-minute
  // deduplication window, so a schedule fire the receiver could not queue
  // (a throttled SendMessage) is queued by the retry, and one it did queue
  // is not queued twice.
  test('a schedule fire the receiver could not queue is retried by Lambda, inside the deduplication window', () => {
    const config = Object.values(template.Resources).find((r) => r.Type === 'AWS::Lambda::EventInvokeConfig' && r.Properties?.FunctionName === '${WebhookFunction}');
    assert.equal(config?.Properties?.FunctionName, '${WebhookFunction}');
    assert.equal(config?.Properties?.Qualifier, '$LATEST');
    assert.ok(Number(config?.Properties?.MaximumRetryAttempts) >= 1);
    assert.ok(Number(config?.Properties?.MaximumEventAgeInSeconds) <= 300);
  });

});

/**
 * One lane between the receiver and the cluster: every fire, the schedule's
 * and a delivery's, waits its turn in a FIFO queue. The dispatcher task is
 * its only reader and runs one turn at a time, and the starter keeps one
 * task at a time. A dispatcher turn refreshes the stored login, and two
 * turns refreshing one login leave one of them dead.
 */
describe('infra/governor.cfn.yml — the fire lane', () => {
  const queue = template.Resources.DispatchFiresQueue;
  const dead = template.Resources.DispatchFiresDeadQueue;
  const starter = template.Resources.StarterFunction;
  const statements = inlinePolicyStatements(template, 'StarterRole');
  const invokers = (fnRef: string) => Object.values(template.Resources).filter((r) => r.Type === 'AWS::Lambda::Permission' && r.Properties?.FunctionName === fnRef);

  test('is one FIFO queue, deduplicating on content, with a dead-letter queue after a few attempts', () => {
    assert.equal(queue?.Type, 'AWS::SQS::Queue');
    assert.equal(queue?.Properties?.FifoQueue, true);
    assert.equal(queue?.Properties?.ContentBasedDeduplication, true);
    assert.equal(queue?.Properties?.RedrivePolicy?.deadLetterTargetArn, '${DispatchFiresDeadQueue.Arn}');
    assert.equal(dead?.Properties?.FifoQueue, true, 'a FIFO queue dead-letters to a FIFO queue');
  });

  // The task is the lane's only reader (dispatch/lane.mjs). A second reader
  // would compete with it for every fire, and a fire it lost would cost a
  // fresh task its cold start.
  test('nothing but the dispatcher task receives from the lane', () => {
    assert.deepEqual(resourcesOfType(template, 'AWS::Lambda::EventSourceMapping'), [], 'an event source mapping is a second reader');
    for (const [id, r] of resourcesOfType(template, 'AWS::IAM::Role')) {
      const receives = inlinePolicyStatements(template, id).filter((s) => actionsOf(s).some((a) => a === 'sqs:ReceiveMessage' || a === 'sqs:*'));
      if (id === 'DispatchRole') assert.deepEqual(receives.flatMap(resourcesOf), ['${DispatchFiresQueue.Arn}']);
      else assert.deepEqual(receives, [], `${id} may receive from a queue`);
      assert.ok(r);
    }
  });

  // The task deletes each fire as it takes it, so a received fire stays
  // hidden only when its task died, or its delete failed, in between. The
  // lane's one group waits behind it meanwhile, and a fire that keeps doing
  // so goes to the dead-letter queue rather than hold the lane.
  test('a fire held without a delete comes back in seconds, and one that keeps coming back is dead-lettered within minutes', () => {
    const visibility = Number(queue?.Properties?.VisibilityTimeout);
    const receives = Number(queue?.Properties?.RedrivePolicy?.maxReceiveCount);
    assert.ok(visibility >= 10 && visibility <= 60, `${visibility}s`);
    assert.ok(receives >= 3, 'one dead task is no reason to drop a fire');
    assert.ok(visibility * receives <= 5 * 60, 'a fire whose task dies every time holds the lane for over five minutes');
  });

  test('the starter is in dispatch/webhook/, beside the receiver, and runs one call at a time', () => {
    assert.equal(starter?.Properties?.Handler, 'starter-handler.handler');
    assert.equal(starter?.Properties?.Code, '../dispatch/webhook/');
    assert.ok(existsSync(resolve(ROOT, 'infra', starter.Properties.Code, 'starter-handler.mjs')), 'the handler the template names does not exist');
    assert.equal(starter?.Properties?.LoggingConfig?.LogFormat, 'JSON');
    // Two calls at once could both see no task and both start one.
    assert.equal(starter?.Properties?.ReservedConcurrentExecutions, 1);
  });

  test('starts the task from the stack\'s settings, carrying no fire, and counts the lane', () => {
    const env = starter?.Properties?.Environment?.Variables ?? {};
    assert.equal(env.CLUSTER, '${DispatchCluster}');
    assert.equal(env.TASK_FAMILY, taskDefinition?.Properties?.Family);
    // The same joined list the by-hand script reads off the outputs.
    assert.equal(env.SUBNET_IDS, template.Outputs?.[OUTPUT_KEYS.subnets]?.Value);
    assert.equal(env.FIRES_QUEUE_URL, '${DispatchFiresQueue}');
    assert.equal(env.CONTAINER_NAME, undefined, 'the starter sets no override: the task takes its fires off the lane');
  });

  test('may see running tasks, start one on this cluster passing the task roles, and count the lane, nothing else', () => {
    const allowed = new Set(statements.flatMap(actionsOf));
    assert.deepEqual([...allowed].sort(), ['ecs:ListTasks', 'ecs:RunTask', 'iam:PassRole', 'logs:CreateLogStream', 'logs:PutLogEvents', 'sqs:GetQueueAttributes']);
    for (const action of ['ecs:ListTasks', 'ecs:RunTask']) {
      const s = statements.find((st) => actionsOf(st).includes(action))!;
      assert.equal(s.Condition?.ArnEquals?.['ecs:cluster'], '${DispatchCluster.Arn}', `${action} is not pinned to the cluster`);
    }
    const pass = statements.find((s) => actionsOf(s).includes('iam:PassRole'))!;
    assert.deepEqual(new Set(resourcesOf(pass)), new Set(['${DispatchRole.Arn}', '${DispatchExecutionRole.Arn}']));
    assert.equal(pass.Condition?.StringEquals?.['iam:PassedToService'], 'ecs-tasks.amazonaws.com');
    const count = statements.find((s) => actionsOf(s).includes('sqs:GetQueueAttributes'))!;
    assert.deepEqual(resourcesOf(count), ['${DispatchFiresQueue.Arn}']);
  });

  // The receiver after it queues (its grant is the receiver's test), every
  // task's stop, and a backstop every minute.
  test('is called by both stop rules and the backstop, each allowed to', () => {
    for (const id of ['DispatchNotRunRule', 'DispatchTaskStoppedRule']) {
      const target = (template.Resources[id]?.Properties?.Targets ?? []).find((t: { Arn?: string }) => t.Arn === '${StarterFunction.Arn}');
      assert.ok(target, `${id} does not call the starter`);
      assert.ok(Number(target.RetryPolicy?.MaximumRetryAttempts) >= 1, `${id}: a call EventBridge could not make waits for the backstop`);
    }
    const backstop = template.Resources.StarterBackstopRule;
    assert.equal(backstop?.Properties?.ScheduleExpression, 'rate(1 minute)', 'a fire with no poke starts within a minute');
    assert.equal(backstop?.Properties?.State, 'ENABLED');
    assert.match(String(backstop?.Properties?.Name), /^governor-/);
    const [target] = backstop?.Properties?.Targets ?? [];
    assert.equal(target?.Arn, '${StarterFunction.Arn}');
    assert.deepEqual(JSON.parse(String(target?.Input)), { caller: 'backstop' });
    const sources = invokers('${StarterFunction}').map((p) => [p.Properties?.Principal, p.Properties?.Action, p.Properties?.SourceArn]);
    assert.deepEqual(sources.sort(), [
      ['events.amazonaws.com', 'lambda:InvokeFunction', '${DispatchNotRunRule.Arn}'],
      ['events.amazonaws.com', 'lambda:InvokeFunction', '${DispatchTaskStoppedRule.Arn}'],
      ['events.amazonaws.com', 'lambda:InvokeFunction', '${StarterBackstopRule.Arn}'],
    ].sort());
  });

  // A call held back by the reserved concurrency waits in Lambda's own
  // queue. Past a minute the backstop has called since, so it is dropped.
  test('drops a call older than the backstop\'s minute, and retries none', () => {
    const config = Object.values(template.Resources).find((r) => r.Type === 'AWS::Lambda::EventInvokeConfig' && r.Properties?.FunctionName === '${StarterFunction}');
    assert.ok(config, 'the starter has no EventInvokeConfig, so a held call runs up to six hours late');
    assert.equal(config?.Properties?.Qualifier, '$LATEST');
    assert.equal(Number(config?.Properties?.MaximumRetryAttempts), 0);
    assert.ok(Number(config?.Properties?.MaximumEventAgeInSeconds) <= 60);
  });

  /**
   * The chain the starter gives up on is MAX_START_ATTEMPTS failed starts,
   * each a stop the not-run rule matches, and the not-run alarm pages at that
   * many in its window. A page off the give-up line would be a second page
   * for the same fault, so the line is for the operator to read.
   */
  test('a chain of tasks that failed to start pages once, through the not-run alarm, not off the starter\'s give-up', () => {
    for (const [id, f] of resourcesOfType(template, 'AWS::Logs::MetricFilter')) {
      assert.doesNotMatch(String(f.Properties?.FilterPattern), /start-gave-up/, `${id} pages on the starter's give-up`);
    }
    assert.ok(MAX_START_ATTEMPTS >= 2);
    assert.equal(template.Resources.DispatchNotRunAlarm?.Properties?.Threshold, MAX_START_ATTEMPTS);
  });

  // Every stall shows as the oldest fire growing old: RunTask refused at
  // every call, a starter that cannot list or count, a task that takes
  // nothing. A burst waits its turns, so the threshold is past a deadline.
  test('a lane whose oldest fire has waited too long is a tripwire', () => {
    const alarm = template.Resources.DispatchLaneStalledAlarm;
    assert.equal(alarm?.Properties?.Namespace, 'AWS/SQS');
    assert.equal(alarm?.Properties?.MetricName, 'ApproximateAgeOfOldestMessage');
    assert.deepEqual(alarm?.Properties?.Dimensions, [{ Name: 'QueueName', Value: '${DispatchFiresQueue.QueueName}' }]);
    const threshold = Number(alarm?.Properties?.Threshold);
    assert.ok(threshold * 1000 >= 2 * DEADLINE_MS, 'a fire behind one long turn is not a stall');
    assert.ok(threshold <= 60 * 60, 'a stalled lane pages within the hour');
    assert.ok(START_BUDGET_MS >= threshold * 1000, 'a by-hand fire gives up while the stack does not yet call the lane stalled');
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
  });

  test('a fire the task refused, or never deleted, is a tripwire on the dead-letter queue\'s depth', () => {
    const alarm = template.Resources.DispatchFiresDeadAlarm;
    assert.equal(alarm?.Properties?.Namespace, 'AWS/SQS');
    assert.equal(alarm?.Properties?.MetricName, 'ApproximateNumberOfMessagesVisible');
    assert.deepEqual(alarm?.Properties?.Dimensions, [{ Name: 'QueueName', Value: '${DispatchFiresDeadQueue.QueueName}' }]);
    assert.equal(Number(alarm?.Properties?.Threshold), 1);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /^\[tripwire\]/);
    assert.match(alarm?.Properties?.AlarmDescription ?? '', /fire-refused/);
    assert.deepEqual(alarm?.Properties?.AlarmActions, template.Resources.DispatchErrorsAlarm?.Properties?.AlarmActions, 'the lane\'s alarm goes where the other tripwires go');
  });

  test('the retrier is gone: a fire whose task failed to start never left the lane', () => {
    assert.deepEqual(Object.keys(template.Resources).filter((id) => /Retrier/.test(id)), []);
    assert.ok(!existsSync(resolve(ROOT, 'dispatch/webhook/retry-handler.mjs')));
  });

  // A shipping job's own completion is the fire, so the hook hears jobs.
  test('the receiver routes the three events a mention arrives in, beside check runs, issue dependencies, issues, pull requests, statuses, workflow jobs and workflow runs', () => {
    assert.deepEqual([...HOOK_EVENTS].sort(), ['check_run', 'issue_comment', 'issue_dependencies', 'issues', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'status', 'workflow_job', 'workflow_run']);
  });

  test('the Mac runner\'s workflow is gone: a mention comes through the receiver', () => {
    assert.ok(!existsSync(resolve(ROOT, '.github/workflows/claude.yml')), 'claude.yml still runs mentions on the self-hosted Mac');
  });
});

describe('dispatch/Dockerfile', () => {
  test('runs the task entrypoint as a user that is not root, with the launcher\'s two runtimes and the pinned CLI', () => {
    assert.match(dockerfile, /^CMD \["node", "dispatch\/cli\.mjs"\]$/m);
    assert.match(dockerfile, /^USER \S+$/m);
    assert.match(dockerfile, /install -y[^\n]* python3\b/);
    assert.match(dockerfile, /install -y[^\n]* git\b/);
    assert.match(dockerfile, /@anthropic-ai\/claude-code@\d+\.\d+\.\d+/);
  });
});

/** The source paths the Dockerfile's COPY lines carry. */
const copiedPaths = (): string[] => [...dockerfile.matchAll(/^COPY\s+(.+?)\s+\S+\s*$/gm)].flatMap((m) => m[1]!.split(/\s+/));

describe('the task\'s modules in the image', () => {
  test('relativeImports reads every form a module loads another by', () => {
    const source = [
      "import { a } from './a.mjs';",
      'import b from "./b.mjs";',
      "import './c.mjs';",
      "export * from '../d.mjs';",
      "const e = await import('./e.mjs');",
      "import fs from 'node:fs';",
      "/** @typedef {import('./typedef.mjs').T} T */",
    ].join('\n');
    assert.deepEqual(relativeImports(source).sort(), ['../d.mjs', './a.mjs', './b.mjs', './c.mjs', './e.mjs']);
  });

  // The Dockerfile copies dispatch/ file by file: a module the entrypoint
  // imports and the image lacks fails every turn at import.
  // The image carries the entrypoint's import closure and no other module:
  // one it lacks fails every turn at import, one it carries beyond the
  // closure rebuilds the image for a change the task never runs.
  test('copies exactly the modules the entrypoint imports, transitively', () => {
    const closure = importClosure(ROOT, 'dispatch/cli.mjs');
    assert.ok(closure.has('dispatch/turn.mjs') && closure.has('scripts/lib/github-app.mjs'), [...closure].join(', '));
    const copied = copiedPaths();
    assert.deepEqual(copied.filter((c) => c.endsWith('/')), [], 'a directory COPY carries modules beyond the closure');
    assert.deepEqual(copied.filter((c) => /\.[cm]js$/.test(c)).sort(), [...closure].sort());
  });

  // A module copied to another folder than its own fails the import that
  // names it by its repo path.
  test('copies each module to its own path', () => {
    for (const [, sources, target] of dockerfile.matchAll(/^COPY\s+(.+?)\s+(\S+)\s*$/gm)) {
      for (const source of sources!.split(/\s+/).filter((path) => /\.([cm]js|py)$/.test(path))) {
        assert.ok([`./${source.slice(0, source.lastIndexOf('/') + 1)}`, `./${source}`].includes(target!), `${source} is copied to ${target}`);
      }
    }
  });

  // The fire module is the one the task shares with the receiver;
  // the receiver's routing stays in the Lambda.
  test('copies the fire module and not the receiver\'s routing', () => {
    const copied = copiedPaths();
    assert.ok(copied.includes('dispatch/webhook/fire.mjs'), copied.join(', '));
    assert.equal(copied.includes('dispatch/webhook/route.mjs'), false, 'route.mjs is the receiver\'s');
  });

  // The task takes the wording it shares with the receiver from wording.mjs,
  // so a change to how the receiver turns a delivery into fires cannot
  // break a task module that wanted only a sentence.
  test('copies the shared wording and not the receiver\'s fan-out', () => {
    const copied = copiedPaths();
    assert.ok(copied.includes('dispatch/webhook/wording.mjs'), copied.join(', '));
    assert.equal(copied.includes('dispatch/webhook/mention.mjs'), false, 'mention.mjs is the receiver\'s');
  });
});

describe('.github/workflows/deploy.yml', () => {
  test('runs on every push to main, and by hand, and deploys only after the gate', () => {
    assert.deepEqual(Object.keys(workflow.on ?? {}).sort(), ['push', 'workflow_dispatch']);
    assert.deepEqual(workflow.on.push, { branches: ['main'] });
    assert.equal(workflow.jobs?.gate?.uses, './.github/workflows/gate.yml');
    assert.deepEqual(workflow.jobs?.deploy?.needs, ['gate', 'role']);
  });

  test('does nothing until the deploy role is set, and names no value of the operator\'s', () => {
    assert.equal(workflow.jobs?.deploy?.if, "${{ needs.role.outputs.set == 'true' }}");
    const apply = steps.find(appliesStack('governor'));
    for (const [parameter, variable, store] of [
      ['DispatchOwners', 'GOVERNOR_OWNERS', 'vars'],
      ['GitHubAppId', 'APP_ID', 'vars'],
      ['DropBoxUrl', 'DROP_BOX_URL', 'secrets'],
    ] as const) {
      assert.match(apply?.run ?? '', new RegExp(`"${parameter}=\\$\\{${variable}\\}"`), parameter);
      assert.equal(apply?.env?.[variable], `\${{ ${store}.${variable} }}`, variable);
    }
  });

  /** The paths the plan step hashes into the image tag. */
  const hashedPaths = (): Set<string> => {
    const plan = steps.find(withId('plan'));
    assert.ok(plan?.run, 'no plan step');
    const hashed = new Set(
      (plan.run.match(/git ls-tree -r HEAD -- \\\n([\s\S]*?)\|/)?.[1] ?? '')
        .replace(/\\\n/g, ' ')
        .split(/\s+/)
        .filter(Boolean),
    );
    assert.ok(hashed.size > 0, 'the plan step hashes nothing this test can read');
    return hashed;
  };

  test('hashes for the image tag exactly what the Dockerfile copies', () => {
    const hashed = hashedPaths();
    const copied = copiedPaths();
    for (const path of copied) {
      assert.ok(hashed.has(path), `${path} is copied into the image but not hashed into its tag`);
    }
    // The Dockerfile itself is hashed too: a changed instruction is a changed image.
    assert.ok(hashed.has('dispatch/Dockerfile'), 'the Dockerfile is not hashed into its own tag');
    for (const path of hashed) {
      if (path === 'dispatch/Dockerfile') continue;
      assert.ok(copied.includes(path), `${path} is hashed into the tag but not copied into the image`);
    }
  });

  test('discovers the default VPC\'s subnets and hands them to the apply', () => {
    const discover = steps.find(runsCommand('ec2 describe-subnets'));
    assert.ok(discover?.run, 'no step reads the subnets');
    assert.match(discover.run, /default-for-az/);
    const apply = steps.find(appliesStack('governor'));
    assert.match(apply?.run ?? '', /"SubnetIds=\$/);
    assert.doesNotMatch(apply?.run ?? '', /ReservedConcurrency/, 'a task has no reserved concurrency to set');
  });

  test('probes the task through the by-hand script so the two cannot drift', () => {
    const probe = steps.find(withId('probe'));
    assert.match(probe?.run ?? '', /node scripts\/run-turn\.mjs --kind probe/);
  });

  // Every step after the probe is the rollback, so a green probe is the end
  // of a green deploy. The page alone also runs on a cancel: once the
  // rollback started, which a green probe never starts, or during the probe
  // itself, which then never went green.
  test('runs nothing after a green probe', () => {
    const after = steps.slice(steps.findIndex(withId('probe')) + 1);
    assert.ok(after.length > 0, 'nothing follows the probe');
    for (const step of after) {
      const guard = step.id === 'page' ? /^\$\{\{ always\(\) && \(\(steps\.rollback\.outcome != '' && steps\.rollback\.outcome != 'skipped' && [^|]*\) \|\| \(steps\.probe\.outcome == 'cancelled' && [^|]*\)\) \}\}$/ : /^\$\{\{ failure\(\) && /;
      assert.match(step.if ?? '', guard, `'${step.name}' can run after a green probe`);
    }
  });

  test('secrets reach the scripts through env, never inline', () => {
    for (const step of steps) {
      if (typeof step.run !== 'string') continue;
      assert.doesNotMatch(step.run, /\$\{\{\s*secrets\./, `step '${step.name}' expands a secret into its script`);
    }
  });

  // The plan step hashes scripts/lib/claude-login.mjs, the module the task
  // reads the login with, and the trigger watches it; neither names the
  // login's secret or the operator's mint, wherever in the file (env, with,
  // uses or run).
  test('never writes the login: that is the operator\'s mint, not a deploy', () => {
    assert.doesNotMatch(codeOnly, /governor\/claude-login|mint-claude-login/);
  });
});

/**
 * The deploy job as Actions runs it, as far as its steps' `if:` reads: each
 * step runs when its condition holds (with `success() &&` before it when it
 * names no status function, as Actions reads it), and a
 * step that runs takes the outcome `outcomes` gives it, or success. A
 * `cancelled` outcome is the run cancelled during that step: from then on
 * only a step that asks for `cancelled()` or `always()` runs.
 * `cancelKeepsFailure` reads a cancel after a failed step the other way,
 * the job still failed and not cancelled, for a condition that must hold
 * under either reading.
 * Returns the ids (or names) of the steps that ran, in order.
 */
const runDeploy = ({ probeOnly = false, outcomes = {} as Record<string, 'success' | 'failure' | 'cancelled'>, previousImage = 'governor@sha256:good', newImage = 'governor@sha256:new', changed = true, cancelKeepsFailure = false } = {}) => {
  const outputsOf: Record<string, Record<string, string>> = {
    previous: { image_uri: previousImage, updated_at: '2026-01-01T00:00:00Z' },
    image: { image_uri: newImage },
    apply: { changed: String(changed) },
    // A config file that lists the operator hook, as this repo's does.
    operator_hook: { apply: 'true' },
  };
  const state: Record<string, { outcome: string; outputs: Record<string, string> }> = {};
  const ran: string[] = [];
  let failed = false;
  let status: 'success' | 'failure' | 'cancelled' = 'success';
  for (const step of steps) {
    const key = step.id ?? step.name ?? '';
    const condition = (step.if ?? '').replace(/^\$\{\{\s*|\s*\}\}$/g, '');
    // A condition that names no status function runs only while every step before it passed.
    const expression = /\b(success|failure|always|cancelled)\(\)/.test(condition) ? condition : `success()${condition ? ` && (${condition})` : ''}`;
    // GitHub's expression syntax, for the subset these steps use, read as JavaScript.
    const js = expression.replace(/!=/g, '!==').replace(/(?<![!=])==/g, '===');
    const runs = Boolean(new Function('success', 'failure', 'always', 'cancelled', 'steps', 'inputs', `return (${js});`)(
      () => status === 'success', () => status === 'failure', () => true, () => status === 'cancelled',
      new Proxy(state, { get: (target, id: string) => target[id] ?? { outcome: '', outputs: {} } }),
      { probe_only: probeOnly },
    ));
    if (!runs) {
      if (step.id) state[step.id] = { outcome: 'skipped', outputs: {} };
      continue;
    }
    ran.push(key);
    const outcome = outcomes[key] ?? 'success';
    if (outcome === 'failure') failed = true;
    if (outcome !== 'success' && (status === 'success' || (outcome === 'cancelled' && !cancelKeepsFailure))) status = outcome;
    if (step.id) state[step.id] = { outcome, outputs: outputsOf[step.id] ?? {} };
  }
  return { ran, failed };
};

describe('.github/workflows/deploy.yml: the rollback after a red probe', () => {
  const after = (ran: string[], id: string) => ran.slice(ran.indexOf(id) + 1);

  test('reads what the main stack runs before the apply: its template, its parameters and the image among them', () => {
    const previous = steps.find(withId('previous'));
    assert.ok(previous, 'no step reads what the stack runs now');
    const run = previous.run ?? '';
    assert.match(run, /describe-stacks --stack-name governor(?![\w-])/);
    assert.match(run, /ParameterKey == "ImageUri"/);
    assert.match(run, /image_uri=/);
    assert.match(run, /updated_at=/);
    // The template the stack runs is the previous deploy's packaged template,
    // whose receiver code names the previous deploy's package.
    assert.match(run, /get-template --stack-name governor(?![\w-])[^\n]*\n?[^\n]*> "\$RUNNER_TEMP\/governor\.previous\.yml"/);
    assert.match(run, /"\\\(\.ParameterKey\)=\\\(\.ParameterValue\)"[^\n]*> "\$RUNNER_TEMP\/governor\.previous\.parameters"/);
    assert.match(run, /set -o pipefail/);
    assert.equal(previous.if, '${{ !inputs.probe_only }}');
    // A warning the CLI prints on stderr would otherwise become part of what a rollback applies.
    assert.doesNotMatch(run, /=\$\(aws [^)]*2>&1/, 'the read takes the CLI\'s stderr into its value');
  });

  test('the apply says whether it changed the stack, from the stack\'s own update time', () => {
    const apply = steps.find(withId('apply'));
    assert.equal(apply?.env?.PREVIOUS_UPDATED_AT, '${{ steps.previous.outputs.updated_at }}');
    assert.match(apply?.run ?? '', /\.LastUpdatedTime \/\/ \.CreationTime/);
    assert.match(apply?.run ?? '', /changed=/);
  });

  test('holds the order: read what the stack runs, apply, probe, and on a red probe apply what it ran before and probe again', () => {
    const { ran, failed } = runDeploy({ outcomes: { probe: 'failure' } });
    const order = ['previous', 'apply', 'probe', 'rollback', 'repoint', 'reprobe'];
    assert.deepEqual(ran.filter((id) => order.includes(id)), order);
    assert.deepEqual(after(ran, 'probe'), ['rollback', 'repoint', 'reprobe'], 'a rollback whose probe passed pages no one');
    assert.ok(failed, 'a deploy that rolled back is still red');
  });

  test('a green probe rolls nothing back', () => {
    const { ran, failed } = runDeploy();
    assert.equal(ran.at(-1), 'probe');
    assert.equal(failed, false);
  });

  // The rollback applies what the stack ran before this deploy, not the new
  // packaged template: the receiver's code, the task image and every other
  // parameter go back together, so a new receiver never runs beside an old task.
  test('the rollback applies the template and parameters read before the apply, not the new packaged template', () => {
    const rollback = steps.find(withId('rollback'));
    assert.ok(rollback && appliesStack('governor')(rollback), 'the rollback does not apply the main stack');
    const run = rollback.run ?? '';
    assert.match(run, /--template-file "\$RUNNER_TEMP\/governor\.previous\.yml"/);
    assert.doesNotMatch(run, /governor\.packaged\.yml/, 'the rollback applies the new packaged template');
    assert.match(run, /--capabilities CAPABILITY_IAM(?=\s)/);
    assert.match(run, /mapfile -t PREVIOUS_PARAMETERS < "\$RUNNER_TEMP\/governor\.previous\.parameters"/);
    const overrides = run.slice(run.indexOf('--parameter-overrides'));
    assert.match(overrides, /^--parameter-overrides[\s\\]+"\$\{PREVIOUS_PARAMETERS\[@\]\}"\s*$/, 'the rollback passes parameters other than those it read');
    assert.equal(rollback.env?.PREVIOUS_IMAGE_URI, '${{ steps.previous.outputs.image_uri }}');
    assert.match(run, /::error::[^\n]*rolling the main stack back[^\n]*\$\{PREVIOUS_IMAGE_URI\}/);
  });

  // Nothing expires the build bucket's objects. Should the previous deploy's
  // package be gone, the rollback says so before CloudFormation starts.
  test('the rollback fails loudly, before it applies, when the previous receiver package is gone', () => {
    const run = steps.find(withId('rollback'))?.run ?? '';
    assert.match(run, /S3Bucket:[^\n]*S3Key:/);
    assert.match(run, /aws s3api head-object --bucket "\$BUCKET" --key "\$KEY"/);
    assert.match(run, /::error::[^\n]*package[^\n]*gone/);
    assert.ok(run.indexOf('head-object') < run.indexOf('cloudformation deploy'), 'the package check runs after the apply');
  });

  test('probes again through the same script once the rollback applied, and logs the image it rolled back to', () => {
    const reprobe = steps.find(withId('reprobe'));
    assert.match(reprobe?.run ?? '', /node scripts\/run-turn\.mjs --kind probe/);
    assert.match(reprobe?.run ?? '', /::notice::[^\n]*\$\{PREVIOUS_IMAGE_URI\}/);
    assert.equal(reprobe?.env?.PREVIOUS_IMAGE_URI, '${{ steps.previous.outputs.image_uri }}');
  });

  test('a rollback whose probe also fails pages the operator through the stack\'s alerts topic', () => {
    const { ran, failed } = runDeploy({ outcomes: { probe: 'failure', reprobe: 'failure' } });
    assert.deepEqual(after(ran, 'probe'), ['rollback', 'repoint', 'reprobe', 'page']);
    assert.ok(failed);
    const page = steps.find(withId('page'));
    assert.match(page?.run ?? '', /describe-stack-resource --stack-name governor --logical-resource-id AlertsTopic/);
    assert.match(page?.run ?? '', /aws sns publish --topic-arn "\$TOPIC_ARN"/);
    assert.equal(template.Resources?.AlertsTopic?.Type, 'AWS::SNS::Topic');
    assert.equal(template.Resources?.AlertsTopic?.Properties?.Subscription?.[0]?.Protocol, 'email');
  });

  // A rollback that replaces the receiver's URL, or the function it targets,
  // leaves the App delivering to a URL that no longer exists. So once the
  // rollback applies, the App's webhook is pointed again, by the same lines
  // the deploy points it with after its apply, at the URL the stack now holds.
  test('points the App\'s webhook at the URL the stack holds once the rollback applied, as the deploy does after its apply', () => {
    const point = steps.find(withId('point'));
    const repoint = steps.find(withId('repoint'));
    assert.ok(point, 'the step that points the App\'s webhook after the apply has no id');
    assert.ok(repoint, 'no step points the App\'s webhook after the rollback');
    assert.ok(runsScript('scripts/point-app-webhook.mjs')(repoint));
    assert.equal(repoint.run, point.run, 'the rollback points the webhook differently from the deploy');
    assert.deepEqual(repoint.env, point.env);
    assert.equal(repoint.if, "${{ failure() && steps.rollback.outcome == 'success' }}");
    // GitHub's API calls carry no timeout of their own, and a hung one would
    // hold the rollback's probe until the job's timeout cancels the run.
    assert.ok(Number(repoint['timeout-minutes']) > 0 && Number(repoint['timeout-minutes']) <= 5, 'the step that points the webhook after the rollback can hold up its probe');
    const index = (id: string) => steps.findIndex(withId(id));
    assert.ok(index('rollback') < index('repoint') && index('repoint') < index('reprobe'));
  });

  // The task may be back while every GitHub delivery fails, and the
  // rollback's probe cannot see that. So the rollback probes the task
  // whatever the webhook did, and a webhook it could not point pages the
  // operator.
  test('a rollback that cannot point the App\'s webhook still probes, and pages the operator', () => {
    const { ran, failed } = runDeploy({ outcomes: { probe: 'failure', repoint: 'failure' } });
    assert.deepEqual(after(ran, 'probe'), ['rollback', 'repoint', 'reprobe', 'page']);
    assert.ok(failed);
    const run = steps.find(withId('page'))?.run ?? '';
    assert.match(run, /elif \[ "\$REPOINT_OUTCOME" = failure \]/);
    assert.match(run, /webhook/);
    // A rollback whose probe failed as well still says the webhook was not pointed.
    assert.match(run, /if \[ "\$REPOINT_OUTCOME" = failure \]; then\s+MESSAGE="\$\{MESSAGE\} [^"]*webhook/);
  });

  test('a rollback that cannot apply pages the operator, and probes nothing', () => {
    const { ran } = runDeploy({ outcomes: { probe: 'failure', rollback: 'failure' } });
    assert.deepEqual(after(ran, 'probe'), ['rollback', 'page'], 'a rollback that did not apply points the webhook or probes');
  });

  // A cancel by hand or by the job's timeout comes after the red probe, so
  // the job may read as failed or as cancelled. The page reads the
  // rollback's own outcomes under `always()`, which holds either way:
  // governor may be down until the rollback's probe passes.
  test('pages the operator when the run is cancelled after the rollback started and before its probe passed', () => {
    const page = steps.find(withId('page'));
    assert.equal(page?.if, "${{ always() && ((steps.rollback.outcome != '' && steps.rollback.outcome != 'skipped' && !(steps.repoint.outcome == 'success' && steps.reprobe.outcome == 'success')) || (steps.probe.outcome == 'cancelled' && steps.apply.outputs.changed == 'true')) }}");
    for (const cancelKeepsFailure of [false, true]) {
      const reading = cancelKeepsFailure ? 'the job still read as failed' : 'the job read as cancelled';
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, outcomes: { probe: 'failure', rollback: 'cancelled' } }).ran, 'probe'), ['rollback', 'page'], `a run cancelled during the rollback's apply pages no one, with ${reading}`);
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, outcomes: { probe: 'failure', repoint: 'cancelled' } }).ran, 'probe'), ['rollback', 'repoint', ...(cancelKeepsFailure ? ['reprobe'] : []), 'page'], `a run cancelled while the rollback points the webhook pages no one, with ${reading}`);
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, outcomes: { probe: 'failure', reprobe: 'cancelled' } }).ran, 'probe'), ['rollback', 'repoint', 'reprobe', 'page'], `a run cancelled during the rollback's probe pages no one, with ${reading}`);
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, outcomes: { probe: 'failure', rollback: 'failure', page: 'cancelled' } }).ran, 'probe'), ['rollback', 'page']);
    }
  });

  test('a run cancelled before the apply finished pages no one', () => {
    assert.equal(runDeploy({ outcomes: { apply: 'cancelled' } }).ran.at(-1), 'apply');
    assert.equal(runDeploy({ outcomes: { previous: 'cancelled' } }).ran.at(-1), 'previous');
  });

  // A cancel by hand or by the job's timeout during the first probe leaves
  // the probe `cancelled`, not `failure`, so nothing rolls back, and the new
  // stack runs with no probe passed on it. A new image that hangs the probe
  // is the likeliest way to reach the timeout there. Rolling back after a
  // cancel would have to finish inside the cancel's grace period and the
  // deploy role's one-hour session, so the run pages instead, and a person
  // rolls back or deploys again.
  test('pages the operator, and rolls nothing back, when the run is cancelled during the probe after an apply that changed the stack', () => {
    for (const cancelKeepsFailure of [false, true]) {
      const reading = cancelKeepsFailure ? 'the job still read as failed' : 'the job read as cancelled';
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, outcomes: { probe: 'cancelled' } }).ran, 'probe'), ['page'], `a run cancelled during the probe pages no one, with ${reading}`);
      // A red step between the apply and the probe leaves the job failed before the cancel.
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, outcomes: { point: 'failure', probe: 'cancelled' } }).ran, 'probe'), ['page'], `a run cancelled during the probe after a red step pages no one, with ${reading}`);
      // A first apply has no stack to roll back to, but its image is still unprobed.
      assert.deepEqual(after(runDeploy({ cancelKeepsFailure, previousImage: '', outcomes: { probe: 'cancelled' } }).ran, 'probe'), ['page'], `a first apply cancelled during its probe pages no one, with ${reading}`);
    }
  });

  test('a run cancelled during the probe pages no one when the apply changed nothing, or on a probe-only run', () => {
    assert.equal(runDeploy({ changed: false, outcomes: { probe: 'cancelled' } }).ran.at(-1), 'probe');
    assert.equal(runDeploy({ probeOnly: true, outcomes: { probe: 'cancelled' } }).ran.at(-1), 'probe');
  });

  test('the page says when the run was cancelled during its probe, before any probe passed on the new stack', () => {
    const page = steps.find(withId('page'));
    assert.equal(page?.env?.PROBE_OUTCOME, '${{ steps.probe.outcome }}');
    const run = page?.run ?? '';
    assert.match(run, /if \[ "\$PROBE_OUTCOME" = cancelled \]; then/);
    // The cancelled probe's branch comes first: no rollback ran, so the others do not apply.
    assert.ok(run.indexOf('"$PROBE_OUTCOME" = cancelled') < run.indexOf('"$ROLLBACK_OUTCOME" = failure'));
    const branch = run.slice(run.indexOf('"$PROBE_OUTCOME" = cancelled'), run.indexOf('"$ROLLBACK_OUTCOME" = failure'));
    assert.match(branch, /SUBJECT="\[governor\] [^"]*cancelled during its probe/);
    assert.match(branch, /no probe has passed/i);
    assert.match(branch, /roll[^"]*back[^"]*deploy again/i, 'the page does not say what the operator can do');
  });

  // `job.status` may read `failure` or `cancelled` after a cancel that
  // follows the red probe, so the page reads the rollback's own outcomes: only a failed
  // apply or probe says governor is down.
  test('the page says when the run was cancelled mid-rollback', () => {
    const page = steps.find(withId('page'));
    assert.equal(page?.env?.ROLLBACK_OUTCOME, '${{ steps.rollback.outcome }}');
    assert.equal(page?.env?.REPROBE_OUTCOME, '${{ steps.reprobe.outcome }}');
    assert.equal(page?.env?.REPOINT_OUTCOME, '${{ steps.repoint.outcome }}');
    assert.equal(page?.env?.JOB_STATUS, undefined, 'the page reads job.status, which may say failure after a cancel');
    const run = page?.run ?? '';
    assert.match(run, /if \[ "\$ROLLBACK_OUTCOME" = failure \] \|\| \[ "\$REPROBE_OUTCOME" = failure \]/);
    assert.match(run, /cancelled[^\n]*mid-rollback/i);
    assert.match(run, /--subject "\$SUBJECT"/);
    assert.match(run, /--message "\$MESSAGE"/);
  });

  test('a probe-only run rolls nothing back', () => {
    const { ran, failed } = runDeploy({ probeOnly: true, outcomes: { probe: 'failure' } });
    assert.ok(!ran.includes('previous') && !ran.includes('apply'), 'a probe-only run applied the stack');
    assert.equal(ran.at(-1), 'probe');
    assert.ok(failed);
  });

  test('a first apply, with no stack before it, has nothing to roll back to', () => {
    const { ran } = runDeploy({ outcomes: { probe: 'failure' }, previousImage: '' });
    assert.equal(ran.at(-1), 'probe');
  });

  test('a deploy that changed nothing has nothing to roll back to', () => {
    const { ran, failed } = runDeploy({ outcomes: { probe: 'failure' }, previousImage: 'governor@sha256:same', newImage: 'governor@sha256:same', changed: false });
    assert.equal(ran.at(-1), 'probe');
    assert.ok(failed);
  });

  // The receiver's code is in the template, not the image: a deploy that
  // changed only the receiver still rolls back.
  test('a deploy that kept the image but changed the stack rolls back', () => {
    const { ran } = runDeploy({ outcomes: { probe: 'failure' }, previousImage: 'governor@sha256:same', newImage: 'governor@sha256:same' });
    assert.deepEqual(after(ran, 'probe'), ['rollback', 'repoint', 'reprobe']);
  });

  test('a red apply probes nothing and rolls nothing back', () => {
    const { ran } = runDeploy({ outcomes: { apply: 'failure' } });
    assert.equal(ran.at(-1), 'apply');
  });

  test('a red step before the apply probes nothing', () => {
    const { ran } = runDeploy({ outcomes: { previous: 'failure' } });
    assert.equal(ran.at(-1), 'previous');
  });

  // The steps between the apply and the probe touch the App and read back
  // what GitHub and AWS hold, not the image. Once the apply has put the new
  // image in, the probe checks it whatever those steps did, so a red one
  // never leaves an unprobed image running.
  test('probes on every invocation, and after a successful apply whatever the steps between them did', () => {
    const probe = steps.find(withId('probe'));
    assert.equal(probe?.if, "${{ success() || (!cancelled() && steps.apply.outcome == 'success') }}");
    const between = steps.slice(steps.findIndex(withId('apply')) + 1, steps.findIndex(withId('probe')));
    assert.ok(between.length > 0, 'no step sits between the apply and the probe');
    for (const step of between) {
      const key = step.id ?? step.name ?? '';
      const red = runDeploy({ outcomes: { [key]: 'failure', probe: 'failure' } });
      assert.deepEqual(after(red.ran, key), ['probe', 'rollback', 'repoint', 'reprobe'], `a red '${key}' does not probe and roll back a red probe`);
      const green = runDeploy({ outcomes: { [key]: 'failure' } });
      assert.equal(green.ran.at(-1), 'probe', `a red '${key}' rolls back after a green probe`);
      assert.ok(green.failed, `a red '${key}' leaves the deploy green`);
    }
  });

  test('a deploy cancelled after the apply probes nothing and rolls nothing back', () => {
    const between = steps.slice(steps.findIndex(withId('apply')) + 1, steps.findIndex(withId('probe')));
    for (const step of between) {
      const key = step.id ?? step.name ?? '';
      const { ran } = runDeploy({ outcomes: { [key]: 'cancelled' } });
      assert.equal(ran.at(-1), key, `a deploy cancelled during '${key}' ran ${after(ran, key).join(', ')}`);
    }
  });
});
