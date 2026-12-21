# Running your own governor

What governor runs on, the steps to deploy your own, and, once it runs, how to run a turn by hand, mint the login again, read the alarms, troubleshoot, and remove it. [Serving a repo](serving-a-repo.md) says how a repo opts in, and [How governor works](https://t-d-d.github.io/gh-governor/overview.html) is a short overview.

- [How governor runs](#how-governor-runs)
- [Fork and deploy](#fork-and-deploy)
- [Invoking by hand](#invoking-by-hand)
- [Minting the login](#minting-the-login)
- [Alarms](#alarms)
- [Troubleshooting](#troubleshooting)
- [Removing governor](#removing-governor)

## How governor runs

- **One task on AWS.** The turns run in one ECS Fargate task, arm64, half a vCPU and a gigabyte. It needs a pseudo-terminal to start a cloud session, which Lambda cannot give. The task takes each fire off the queue and runs it as its own turn, one at a time, and exits once the queue has been empty for 5 minutes. Only one task runs at a time.
- **A webhook receiver.** The App's webhook posts every installation's events to one Lambda Function URL. The receiver checks the signature, routes the event from its payload, queues a fire on a FIFO queue, and calls a starter Lambda. The starter starts the task when a fire waits and none runs, never two at once. It also hears every task's stop, and runs every minute as a backstop.
- **One claude.ai login.** The task creates sessions with a stored claude.ai login, kept in Parameter Store. Each turn refreshes it and writes it back. The login's refresh expiry is fixed when it is minted, about four weeks on, so it must be minted again before then; an alarm warns three days ahead.
- **An hourly schedule.** EventBridge fires the receiver every hour. That fire sweeps every served repo: it starts due periodics, picks up ready tickets in each repo whose pickup interval has passed, reviews again each pull request whose last review did not run, writes heartbeats, and archives signed-off sessions.

Governor runs from one CloudFormation stack, `governor` ([infra/governor.cfn.yml](../infra/governor.cfn.yml)). A second stack, `governor-bootstrap` ([infra/bootstrap.cfn.yml](../infra/bootstrap.cfn.yml)), holds the deploy's role. The secrets are SecureString parameters in Parameter Store, which the operator writes and no stack creates. [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) applies both on a green push to `main`. A fire costs a fraction of a cent, and no GitHub Actions minutes.

## Fork and deploy

These are the steps to run your own governor. Steps 1 and 2 are for a fork; the operator's own deployment reuses `governor-app` and this repo, so it starts at step 3.

You need an AWS account you can administer, the AWS CLI, Node 22.18 or later, the Claude Code CLI, and a Claude Pro or Max subscription.

### 1. Create the GitHub App

*Not exercised by the operator's setup, which reuses `governor-app`.*

Under your account's or organisation's **Settings → Developer settings → GitHub Apps → New GitHub App**:

1. Name it, and set the homepage URL to your fork.
2. **Webhook**: tick **Active**. Enter any https URL and any secret for now: the deploy overwrites both with the receiver's URL and the stack's key.
3. **Repository permissions**:
   - **Contents**: Read and write. The config file is read from it, and the review's merge writes.
   - **Issues**: Read and write. The claim, the claim label and the session-link comment.
   - **Pull requests**: Read and write.
   - **Actions**: Read. A finished run's jobs, the runs before it, and the CI run at a PR's head, which the review reads.
   - **Checks**: Read and write. The review reads a required check on a PR's head, and posts its own `governor` check. A check run ending on a PR's head reviews it again.
   - **Commit statuses**: Read. The review reads a required status on a PR's head, and a status ending there reviews it again.
   - **Metadata**: Read. Every App has it.

   The deploy checks that the App holds each of these, and that each installation on a listed owner has accepted them. When you add a permission later, accept it on every installation too.
4. **Subscribe to events**: Check run, Issue comment, Issue dependencies, Issues, Pull request, Pull request review, Pull request review comment, Status, Workflow job, Workflow run. The API cannot set these, so tick them here. The deploy refuses to point the webhook while one is missing.
5. **Where can this GitHub App be installed?**: **Any account**. A private App installs only on the account that owns it. The deployment's owner list is what keeps an outsider's installation from using your login.
6. Create the App. Note its **App ID** and its slug (the last part of its public URL).
7. Under **Private keys**, generate a key and save the `.pem` file.
8. Install the App on each account whose repos it will serve.
9. Give the [Claude GitHub App](https://github.com/apps/claude) access to the same repos.

### 2. Create the repo and its config file

*Not exercised by the operator's setup, which reuses this repo.*

1. Fork this repo, or create a repo from it. Keep the `LICENSE`.
2. Install your App on it, and give the Claude GitHub App access to it.
3. To have governor work on its own tickets, commit a `.github/governor.json` like this one:

   ```json
   {
     "runsOn": { "environment": "my-env" },
     "pickup": { "ready": ["mode: afk"], "claim": "claimed", "claimRemoves": [] },
     "summons": {},
     "prMessages": {},
     "subscribeMessages": {}
   }
   ```

   and create its ready label, `mode: afk`.

   You can also turn `prReview` on, as this repo does. Give its section a `prompt`, which it needs when on, and set `"merge": false` if you want to merge every pull request yourself, since `merge` is true unless set. Then a success only posts a comment and a `governor` check. This repo leaves `merge` on, has its checklist conclude `success` only for a change that simplifies the code and keeps its behaviour, or one that corrects a behaviour nobody chose and gives nothing up, and puts its own rules, workflows and stack on the human-only list, so governor never merges a change to its own rules with nobody looking. A pull request cannot review itself either: the review runs the image deployed from main and reads its checklist from main. This repo's checklist is `.claude/skills/pr-review/SKILL.md`. Each review is a `claude -p` run on the stored login, so it draws on the same usage limit as the sessions.

### 3. Create an AWS account and apply the bootstrap stack

1. Create an AWS account that holds governor and nothing else.
2. Make sure the region you deploy to has a default VPC. If not, run `aws ec2 create-default-vpc` once.
3. Read your repo's numeric ids: `gh api repos/<owner>/<repo> --jq '.owner.id, .id'`.
4. Signed in as an administrator of the account, in the region you deploy to, apply the bootstrap stack from a checkout of your repo:

   ```
   aws cloudformation deploy --stack-name governor-bootstrap \
     --template-file infra/bootstrap.cfn.yml --capabilities CAPABILITY_NAMED_IAM \
     --parameter-overrides GitHubOwner=<owner> GitHubOwnerId=<owner id> \
       GitHubRepo=<repo> GitHubRepoId=<repo id>
   ```

   It creates GitHub's OIDC provider, so the account must not have one already. It also creates the deploy role, `governor-github-deploy`. Every deploy applies the stack again after this.
5. Read the deploy role's ARN, for step 5:

   ```
   aws cloudformation describe-stacks --stack-name governor-bootstrap \
     --query "Stacks[0].Outputs[?OutputKey=='DeployRoleArn'].OutputValue" --output text
   ```

Only a run on your repo's `main` can assume the role. The trust names the repo by its owner and repo ids as well as their names, which is the token subject GitHub gives a repo created after 15 July 2026. The role has `AdministratorAccess`. It creates the main stack's IAM roles, and a role that can do that can make itself an administrator anyway, which is why the account should hold governor alone.

### 4. Save the secrets and the alert address

Each secret is a SecureString parameter under `/governor/`, encrypted with the account's default key. No stack creates them, since CloudFormation writes only a String parameter, which stores its value unencrypted. So you write each one here, once. The deploy stops before it applies a stack, and names the parameter, if the App key, the webhook key or the hook secret is missing.

From a machine with the AWS CLI signed in as an identity that may write those parameters (`--profile` names an AWS CLI profile; leave it out in CloudShell), in a checkout of your repo. The commands pass no region, so the profile's region must be the deploy's: set `AWS_REGION` to it in the shell first if it is not.

1. The App key: `node scripts/save-secret.mjs github-app --app-id <id> --file <app.pem> --profile <p>`. It goes to `/governor/github-app`. The deploy and the task read the App key from Parameter Store, never from a GitHub secret. `<id>` is the App ID step 1.6 noted, and `<app.pem>` the file step 1.7 saved. If you reuse an App instead of creating one in step 1, you have neither: the App ID is on the App's settings page, and for the key, generate a new one under the App's **Private keys** or use a copy of its key you already hold.
2. The webhook key and the hook secret: `node scripts/save-secret.mjs webhook-secret --profile <p>`, then `node scripts/save-secret.mjs hook-secret --profile <p>`. The script makes each value, 48 random characters, writes it to `/governor/webhook-secret` or `/governor/hook-secret`, and never shows it. The deploy writes the webhook key into the App's webhook, and every hook's key is derived from the hook secret. A second run leaves a value that exists as it is. To make one by hand instead, write 32 or more random characters to a file with no newline at its end, then run `aws ssm put-parameter --name /governor/webhook-secret --type SecureString --value file://<file> --profile <p>`, and delete the file. The same command with `/governor/hook-secret` writes the hook secret. The receiver reads the webhook key as it stands, so a newline at the end of its file becomes part of the key and GitHub's signatures stop matching. The receiver and the key script both trim the hook secret, so a newline there does no harm.
3. The claude.ai login: `node scripts/mint-claude-login.mjs --profile <p>`. It goes to `/governor/claude-login`. It signs in under a throwaway directory, so the login your machine already holds is untouched. Sign in with the subscription account the sessions will run under. It prints the login's expiry; mint again before that date.
4. The address the alarms email, a plain String parameter: `aws ssm put-parameter --name /governor/alert-email --type String --value <address> --profile <p>`. The stack reads it there on every deploy, so it never passes through GitHub. To change it, put the new address with `--overwrite`, deploy, and confirm the subscription AWS emails to the new address.
5. Optional, with a drop box: the drop-box writer, `node scripts/save-secret.mjs session-log-writer --file <writer.txt> --profile <p>`. The file holds 32 or more lowercase hex digits. It goes to `/governor/session-log-writer`.
6. Optional, once a served repo names an environment by alias: `node scripts/environment-alias.mjs add <owner/name> <alias> <environment> --profile <p>`. It maps the alias for that repo in `/governor/environment-aliases`, a plain String, since it holds names rather than a secret. `remove <owner/name> <alias>` and `list` change and show the map. `bridges` lists the login's Remote Control bridges and the aliases that map each, and `add` without the environment, in a terminal, offers the unmapped ones to pick. [Serving tickets from a machine](serving-from-a-machine.md) says when a repo needs one.

### 5. Set the repository variables and secrets

Under the repo's **Settings → Secrets and variables → Actions**. Anyone can read a public repo's run logs, and Actions masks only secrets, so the deploy role's ARN and the drop box are secrets.

| Variable | Value |
|---|---|
| `AWS_REGION` | The region to deploy to, the bootstrap stack's. Default `us-east-1`. |
| `GOVERNOR_OWNERS` | The GitHub accounts whose installations are served, comma-separated. |
| `APP_ID` | The App's numeric ID. |
| `APP_SLUG` | The App's slug, for the deploy's check of its events. |

| Secret | Value |
|---|---|
| `AWS_DEPLOY_ROLE_ARN` | The deploy role's ARN, from step 3. It carries the AWS account id, so it is a secret. Until it is set, a push to `main` runs the gate and deploys nothing. |
| `DROP_BOX_URL` | Optional. An https URL that the PR review's transcripts are PUT under. Unset ships none. |

### 6. Run the first deploy

Run the **Deploy** workflow on `main` from the Actions tab, or merge to `main`. It applies the bootstrap stack, builds the image, and creates the main stack. Then it points the App's webhook at the receiver, checks the App's events and the receiver's URL, and runs the task's probe. A red probe prints the task's log, which says whether the task could not reach the network, hold a pseudo-terminal or find the CLI. A task that never ran its container, such as one whose image pull was refused, has no log, and the probe prints its stop reason instead.

On later deploys, a red probe rolls the whole main stack back to what it ran before the deploy: its template, the receiver's code, the task image and every parameter. The deploy points the App's webhook at the receiver's URL again, in case the rollback moved it, then probes again and stays red. A rollback that fails to apply or to probe emails the alert address, since governor is then down. So does one that cannot point the App's webhook, since GitHub's deliveries may then fail. The receiver's code comes back from the previous deploy's package in the `governor-build-…` bucket, so keep that bucket's objects: a rollback whose package is gone fails and says so. The first deploy has nothing to roll back to, and the bootstrap stack is never rolled back.

If the first deploy fails while it creates the main stack, the stack is left in `ROLLBACK_COMPLETE`, and every later deploy refuses until it is gone. Delete it with `aws cloudformation delete-stack --stack-name governor`, and run the deploy again. No stack holds the parameters you wrote in step 4, so the delete loses none of them.

Confirm the alerts subscription from the email AWS sends to the alert address. Until you do, the alarms send nothing.

### 7. Read governor's logs

| Log group | What it holds |
|---|---|
| `/governor` | Each turn: one JSON line per decision, such as `dispatch-launch`, `dispatch-signoff`, `dispatch-review`, and `dispatch-failed` on a fault. The task's `fire-taken` line for each fire it takes, with the fire's message id, and `lane-idle` when it exits. Each task's ECS stop event, with its pull and start times. |
| `/aws/lambda/governor-webhook` | The receiver: `webhook-queued`, `webhook-ignored` with the reason, `webhook-refused`; for a hook, `hook-refused` with the reason, `hook-ignored`, `hook-key-stale`, `hook-table-unread` and `hook-table-uncounted`; `starter-poke-failed` when it could not call the starter. |
| `/aws/lambda/governor-starter` | The starter: `task-started` with the task and what called it, `start-failed` with why, `start-gave-up` after three failed starts in a row. |

The App's **Advanced → Recent Deliveries** shows each delivery's answer: `202` queued a fire, `200` queued nothing and says why, `401` is a key that does not match.

## Invoking by hand

```bash
node scripts/run-turn.mjs --kind probe                                     # check the runtime
node scripts/run-turn.mjs --kind schedule                                  # sweep every served repo whose interval has passed, now
node scripts/run-turn.mjs --kind schedule --repo owner/name                # one repo's pickup and sweep
node scripts/run-turn.mjs --kind dispatch --repo owner/name --prompt '…' --session-name '…'   # one session, no ticket
node scripts/run-turn.mjs --kind message --repo owner/name --session <session_… or URL> --text '…'  # text into a session
```

Every kind but `probe` and a bare `schedule` needs `--repo`: nothing falls back to a default repo. The script needs the AWS CLI signed in as an identity that may run the task and send to the queue.

A probe starts its own task, waits for it to stop, prints its log and exits with its exit code. Every other kind queues a fire behind whatever is already waiting. The script waits for that fire's turn, prints the task's log for it, and exits with the turn's exit code. `--no-wait` returns at once. Start a task any other way only when `aws ecs list-tasks --cluster governor` shows none and the queue is empty.

A message wakes an idle session within seconds. An archived session refuses it.

When governor is down, open a session by hand from the claude.ai app or with `claude --cloud`.

## Moving an older install out of Secrets Manager

Governor once kept the five secrets in Secrets Manager, under `governor/`. An install from then moves them before it deploys a version that reads Parameter Store. The deploy stops, and changes nothing, if the webhook key, the hook secret or the App key has no parameter.

Move in two deploys. First deploy commit `0726460`, the first version that reads Parameter Store, by following the steps below with a checkout of it. Its main stack still defines the webhook key and the hook secret in Secrets Manager, unread, so a red probe rolls back to a stack that finds them unchanged. A deploy runs only on a push to main, so push that commit to your fork's main and let its deploy go green before you bring main up to date. Only once that deploy is green and governor runs from the parameters, deploy the current version. Its main stack no longer defines the two secrets. Deploying it straight from an install that reads Secrets Manager risks a rollback that makes them again with new values, and a new hook secret breaks every served repo's hook keys.

1. From a checkout of commit `0726460`, run `node scripts/move-secrets.mjs --profile <p>`. It copies each value as it stands and shows none. It leaves any parameter that already holds a value, so the hook secret and the webhook key are never replaced, and every hook's key and the App's webhook keep working.
2. Just before you deploy that commit, run `node scripts/move-secrets.mjs --profile <p> --login-again`. Until that deploy, the task still refreshes the login in Secrets Manager, and a refresh ends the login before it, so the first copy may be dead by now. Never run this after that deploy, not even before the current version's: the task then refreshes the parameter, and the secret holds a dead login.
3. Deploy that version. If the probe is red, the deploy rolls back to the version that reads Secrets Manager, where the secrets still stand. If that version refreshed the login in between, mint the login again once a deploy is green.
4. Once governor runs from the parameters, deploy the current version, and delete the secrets, which are charged until then. The bootstrap stack keeps its three when it drops them from its template, and the main stack no longer defines the webhook key and the hook secret, so the current version's deploy removes those two. Delete `governor/claude-login`, `governor/github-app` and `governor/session-log-writer` with `aws secretsmanager delete-secret --secret-id <name> --profile <p>`.

## Minting the login

On a laptop or in CloudShell, with `claude` and the AWS CLI signed in as an identity that may write the parameter `/governor/claude-login`:

```bash
node scripts/mint-claude-login.mjs --profile <p>   # laptop
node scripts/mint-claude-login.mjs                 # CloudShell
```

It first checks that the AWS identity can reach the parameter, and stops if not. It signs in under a throwaway config directory, so the login the machine already holds is never read or written. Pick the subscription option and sign in as the account the sessions run under. It refuses a setup-token, writes the parameter, and prints the scopes and both expiries. A standard parameter holds 4 KB. The script and the task both write the login with the tier `Intelligent-Tiering`, so AWS stores a larger login as an advanced parameter, which costs $0.05 a month and never goes back to standard. An advanced parameter holds 8 KB, and a login over that cannot be stored.

Never sign that login out: a sign-out revokes the stored copy too. Each refresh moves the access token's expiry but not the refresh expiry, which is fixed about four weeks after the mint. Past it, governor stops, so mint again before then. `governor-login-expiring` pages three days ahead.

## Alarms

Every alarm in [infra/governor.cfn.yml](../infra/governor.cfn.yml) emails the alert address through the `governor-alerts` topic, once the subscription is confirmed. Each email carries the alarm's description, which says what fired, which log to read, and what to do.

Where `.github/governor.json` lists an `operator` hook, each alarm also fires it in the deploying repo, so a session starts there, reads the alarm and the log it names, and files an issue or raises a pull request. The deploy applies the [alarm hook](hooks.md#a-caller-on-aws) to `governor-alerts` as a stack of its own, `governor-alarm-hook`, with the hook's key derived from `/governor/hook-secret` at the `keyVersion` in `.github/governor.json`. Nobody mints that key: to rotate it, raise `keyVersion` and merge. Governor refuses the old key as soon as it reads the merged file, and the alarm hook holds the new one only once that merge's deploy reaches its step. An alarm in between fires with the old key, is refused, and pages `governor-hook-key-stale`. So does every alarm after a deploy that went red before that step, until a deploy gets there. The step reads only the file, so a fork whose deployment does not serve the fork itself takes the `operator` hook out of its file; its deploy then skips the step, and its alarms only email. A rollback of the main stack leaves the alarm hook as it is, so a rollback that moves the receiver's URL leaves the hook firing at the old one until the next green deploy.

The email stays subscribed beside the hook. Some alarms mean governor cannot start a session, and the hook's fire then waits until governor is back, so the email is what reaches you in time.

A message an archived session refused is not an error, and neither is a review the login's 5-hour usage limit stopped. Neither pages.

When the login reaches a usage limit, governor pauses until the reset the CLI names. It notices from a review that stopped, or from a session whose last turn stopped, in a repo whose file turns `signOff` on. While paused, pickup, a blocker's close, a periodic and a workflow's triage start no session, and no review runs. Messages are still relayed, and a hook, a summons or a relay's fallback still starts its session, which the limit then stops. Where governor can read the reset, it also sets a one-time EventBridge Scheduler schedule, `governor-wake`, for two minutes after it. That fire, or else the first hourly fire after the reset, sends `continue` to each session governor started that the limit stopped. A person's session is left for the person. The `dispatch-login-paused` line in `/governor` says when the 5-hour limit paused it, `dispatch-login-paused-weekly` the weekly one, `dispatch-login-wake` when the wake is set for, and `dispatch-login-continue` which sessions it continued. A wake governor could not set logs `dispatch-login-wake` at warn. Each hourly fire before the reset sets it again, and the first hourly fire after the reset ends the pause if no wake came. None of them pages.

## Troubleshooting

What follows covers what no alarm reports.

**A mention did nothing.** Read the App's Recent Deliveries. `200` carries the reason. `202` queued a fire: the receiver's `webhook-queued` line names its message id, and the task's `fire-taken` line for that id in `/governor` opens its turn. With no `fire-taken` line, `/aws/lambda/governor-starter` says whether a task started. No delivery at all means the App is not subscribed to that event: tick it in the App's settings.

**A ready ticket was not picked up.** Check that the repo's file turns `pickup` on and lists the ticket's labels as ready, and that the ticket has no open blocker, no claim label, no label the file's `exclude` lists, and no `Blocked until:` line with a date or a time still to come. The line's time is UTC. Check that `trust.task` lists its author's association, and, where the repo narrows `trust.start`, that the person who readied it is let in. A ready label counts only when someone with a say added it last: one added by an issue template, by a bot other than governor's App, or by no event GitHub records does not count, and someone with triage access must add it again. A ticket whose newest dispatch comment names a session that has not ended is held, so a second builder does not start beside the first: governor says so once on the ticket, logs `dispatch-held`, and picks it up once that session is archived or signs off. `dispatch-pickup` and `dispatch-plan` in `/governor` say what the fire planned and why.

**A session was not archived.** Its last reply's last line must start `Signing off`, and the session must be idle. `dispatch-signoff` in `/governor` names each candidate and the decision.

**A task was slow to start.** Each task's ECS stop event is in `/governor` as an `ECS Task State Change` line. The image pull is `pullStartedAt` to `pullStoppedAt`, and the whole start is `createdAt` to `startedAt`. Find the line by the task ARN that the starter's `task-started` line names. ECS forgets a stopped task after about an hour, so `aws ecs describe-tasks` answers only for a recent one.

## Removing governor

[scripts/remove-governor.mjs](../scripts/remove-governor.mjs) takes governor out of its AWS account: the `governor-alarm-hook`, `governor` and `governor-bootstrap` stacks, the `governor-wake` schedule the task sets at a usage limit, every parameter under `/governor/`, the `governor` repository in ECR, and the `governor-build-…` bucket. No stack owns the parameters, which hold the login and every key, or the schedule, and the deploy makes the repository and the bucket outside the stacks.

1. Delete the repo's `AWS_DEPLOY_ROLE_ARN` secret, so no deploy runs during the removal.
2. List what the script would remove. Without `--remove` it removes nothing:

   ```
   node scripts/remove-governor.mjs --profile <p>
   ```

   It names the account and region first. As in [step 4](#4-save-the-secrets-and-the-alert-address), set `AWS_REGION` to the deploy's region if the profile's is another.
3. Remove it all:

   ```
   node scripts/remove-governor.mjs --profile <p> --remove
   ```

   It removes the stacks one at a time and waits for each, so it takes some minutes. If a removal fails, the script stops and says why. Fix the cause and run it again to remove what is left. On an account it has emptied, it says nothing is left.
4. Remove by hand what the script cannot reach, which it lists last: the GitHub App, the repo's other Actions secrets and variables, and the claude.ai sign-in the stored login came from. Deleting the App uninstalls it everywhere. Deleting the login's parameter does not sign the login out.

A served repo keeps its `.github/governor.json`, which nothing reads once the App is gone.
