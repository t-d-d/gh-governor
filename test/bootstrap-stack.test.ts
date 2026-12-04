/**
 * The bootstrap stack and its place in the deploy (infra/bootstrap.cfn.yml).
 *
 * It holds what the main stack cannot create for itself: GitHub's OIDC
 * provider, the role the deploy assumes, and the secrets the operator writes
 * before the first deploy. The operator applies it once by hand, and every
 * deploy after that applies it before the main stack. The facts span the two
 * templates, the deploy and the operator's scripts, so they are held here.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { ACCOUNT_ID_PLACEHOLDER, loadTemplate } from './helpers/cfn.ts';
import { loadWorkflow, type WorkflowStep } from './helpers/workflow.ts';
import { appliesStack, REPO_ROOT, usesAction } from './helpers/repo-model.ts';
import { SECRETS } from '../scripts/save-secret.mjs';
import { parseArgs as mintArgs } from '../scripts/mint-claude-login.mjs';

const substitutions = { 'AWS::AccountId': ACCOUNT_ID_PLACEHOLDER, 'AWS::Region': 'us-east-1' };
const bootstrap = loadTemplate(resolve(REPO_ROOT, 'infra/bootstrap.cfn.yml'), substitutions);
const main = loadTemplate(resolve(REPO_ROOT, 'infra/governor.cfn.yml'), substitutions);
const { workflow } = loadWorkflow(resolve(REPO_ROOT, '.github/workflows/deploy.yml'));
const steps: WorkflowStep[] = workflow.jobs?.deploy?.steps ?? [];


describe('infra/bootstrap.cfn.yml', () => {
  test('holds GitHub\'s OIDC provider and the deploy role, and nothing else: no stack creates a secret', () => {
    const resources = Object.entries(bootstrap.Resources).map(([id, r]) => `${id} ${r.Type}`).sort();
    assert.deepEqual(resources, [
      'DeployRole AWS::IAM::Role',
      'GitHubOidcProvider AWS::IAM::OIDCProvider',
    ]);
    const provider = bootstrap.Resources.GitHubOidcProvider?.Properties;
    assert.equal(provider?.Url, 'https://token.actions.githubusercontent.com');
    assert.deepEqual(provider?.ClientIdList, ['sts.amazonaws.com']);
  });

  // A role that creates the stack's roles and passes them to Lambda can make
  // itself an administrator, so a narrower policy would not hold.
  test('the deploy role is an administrator, under the fixed name docs/self-hosting.md gives', () => {
    const role = bootstrap.Resources.DeployRole?.Properties;
    assert.equal(role?.RoleName, 'governor-github-deploy');
    assert.deepEqual(role?.ManagedPolicyArns, ['arn:aws:iam::aws:policy/AdministratorAccess']);
    assert.equal(role?.Policies, undefined);
  });

  // GitHub gives a repo created after 15 July 2026 a token subject that
  // carries the owner and repo ids beside their names, so a trust by name
  // alone refuses every deploy. The ids also keep a later repo that takes
  // either name from assuming the role.
  test('the deploy role trusts a run on the repo\'s main alone, naming the repo by owner and repo id', () => {
    const trust = bootstrap.Resources.DeployRole?.Properties?.AssumeRolePolicyDocument?.Statement;
    assert.equal(trust?.length, 1);
    assert.equal(trust[0].Effect, 'Allow');
    assert.equal(trust[0].Action, 'sts:AssumeRoleWithWebIdentity');
    assert.deepEqual(trust[0].Principal, { Federated: '${GitHubOidcProvider.Arn}' });
    assert.deepEqual(trust[0].Condition, {
      StringEquals: {
        'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        'token.actions.githubusercontent.com:sub': 'repo:${GitHubOwner}@${GitHubOwnerId}/${GitHubRepo}@${GitHubRepoId}:ref:refs/heads/main',
      },
    });
  });

  test('names no repo of its own: the owner, the repo and their ids are parameters with no default', () => {
    for (const name of ['GitHubOwner', 'GitHubOwnerId', 'GitHubRepo', 'GitHubRepoId']) {
      assert.ok(bootstrap.Parameters?.[name], `no ${name} parameter`);
      assert.equal(bootstrap.Parameters?.[name]?.Default, undefined, `${name} has a default a fork would deploy`);
    }
    for (const name of ['GitHubOwnerId', 'GitHubRepoId']) {
      assert.equal(bootstrap.Parameters?.[name]?.AllowedPattern, '^[1-9][0-9]*$', `${name} takes a number`);
    }
  });

  test('outputs the role\'s ARN, the value of the AWS_DEPLOY_ROLE_ARN secret', () => {
    assert.equal(bootstrap.Outputs?.DeployRoleArn?.Value, '${DeployRole.Arn}');
  });
});

describe('the secrets the operator writes', () => {
  test('the task reads each by its parameter\'s name', () => {
    const container = main.Resources.DispatchTaskDefinition?.Properties?.ContainerDefinitions?.[0];
    const env = new Map<string, unknown>((container?.Environment ?? []).map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]));
    assert.equal(env.get('CLAUDE_LOGIN_PARAMETER'), '/governor/claude-login');
    assert.equal(env.get('GITHUB_APP_PARAMETER'), '/governor/github-app');
    assert.equal(env.get('SESSION_LOG_PARAMETER'), '/governor/session-log-writer');
  });

  test('the operator\'s scripts write to those names', () => {
    assert.equal(mintArgs([]).secret, '/governor/claude-login');
    assert.equal(SECRETS['github-app'], '/governor/github-app');
    assert.equal(SECRETS['session-log-writer'], '/governor/session-log-writer');
    assert.equal(SECRETS['webhook-secret'], '/governor/webhook-secret');
    assert.equal(SECRETS['hook-secret'], '/governor/hook-secret');
  });
});

describe('.github/workflows/deploy.yml: the bootstrap stack', () => {
  const credentials = steps.findIndex(usesAction('aws-actions/configure-aws-credentials'));
  const applyBootstrap = steps.findIndex(appliesStack('governor-bootstrap'));
  const applyMain = steps.findIndex(appliesStack('governor'));

  test('applies the bootstrap stack once it holds the role, and before the main stack', () => {
    assert.ok(credentials >= 0, 'no step takes the deploy role');
    assert.ok(applyBootstrap > credentials, 'the bootstrap stack is applied before the job holds the role');
    assert.ok(applyMain > applyBootstrap, 'the main stack is applied before the bootstrap stack');
  });

  // A bootstrap stack stuck in UPDATE_ROLLBACK_FAILED refuses every update,
  // and the main stack's guard runs only after this apply.
  test('continues a stalled rollback of the bootstrap stack before applying it', () => {
    const guard = steps.findIndex((s) => /cfn-continue-stalled-rollback\.mjs governor-bootstrap(?![\w-])/.test(s.run ?? ''));
    assert.ok(guard > credentials, 'no guard for the bootstrap stack once the job holds the role');
    assert.ok(guard < applyBootstrap, 'the guard runs after the bootstrap apply');
    assert.equal(steps[guard]?.if, '${{ !inputs.probe_only }}');
  });

  test('applies the bootstrap template with the capability its named role needs, and no change is no failure', () => {
    const run = steps[applyBootstrap]?.run ?? '';
    assert.match(run, /--template-file infra\/bootstrap\.cfn\.yml(?=\s)/);
    assert.match(run, /--capabilities CAPABILITY_NAMED_IAM(?=\s)/);
    assert.match(run, /--no-fail-on-empty-changeset/);
  });

  // `aws cloudformation deploy` keeps a parameter it is not given, so a
  // dropped override would deploy the hand-applied values forever, unseen.
  test('names the repo and its ids from the run, so no file holds them', () => {
    const step = steps[applyBootstrap];
    for (const [parameter, variable, context] of [
      ['GitHubOwner', 'OWNER', 'github.repository_owner'],
      ['GitHubOwnerId', 'OWNER_ID', 'github.repository_owner_id'],
      ['GitHubRepo', 'REPO', 'github.event.repository.name'],
      ['GitHubRepoId', 'REPO_ID', 'github.repository_id'],
    ] as const) {
      assert.match(step?.run ?? '', new RegExp(`"${parameter}=\\$\\{${variable}\\}"`), parameter);
      assert.equal(step?.env?.[variable], `\${{ ${context} }}`, variable);
    }
  });

  test('a probe-only run applies neither stack', () => {
    assert.equal(steps[applyBootstrap]?.if, '${{ !inputs.probe_only }}');
    assert.equal(steps[applyMain]?.if, '${{ !inputs.probe_only }}');
  });
});
