# Hooks

A hook lets a system outside GitHub, such as a cloud alarm, start a session in the repo. The repo lists the hook in its file, and the caller sends governor one HTTPS request signed with that hook's key. The request carries data. The prompt is the file's, so a pull request reviews what the session is told.

This page is for a hook's caller, and for the owner who mints its key. The `hooks.sessions` a repo keeps in its file is in [the config reference](config-reference.md#hooks).

**The request.** `POST <receiver URL>/hooks/<owner>/<repo>/<hook>`, where the receiver URL is the stack's `WebhookUrl` output, with a JSON body and one header:

```
POST /hooks/acme/factory/operator-prod
Content-Type: application/json
Governor-Signature: v=1,t=1790000000,sha256=<hex>

{"text":"ALARM: api 5xx over threshold"}
```

- `text` is plain text, at most 32 KiB. Send the alarm's summary, not its whole payload.
- `v` is the key version, `t` the time in Unix seconds, and the hex is the HMAC-SHA256 of `<t>.<raw body>`, keyed with the key's hex digits as text. Sign the exact bytes you send.
- `t` must be no more than 30 seconds ahead of governor's clock and no more than 4 minutes 10 seconds behind it, so sign with the current time. The same request sent twice inside five minutes is one fire, and a request stays valid for 4 minutes 40 seconds, a margin under those five minutes at least as long as the receiver's timeout, so a replay never starts a second session.

In Node:

```js
import { createHmac } from 'node:crypto';
const [version, key] = process.env.GOVERNOR_HOOK_KEY.slice(1).split('.'); // the stored value, v<version>.<hex>
const url = process.env.GOVERNOR_HOOK_URL; // the hook's full URL, as scripts/hook-key.mjs saved it
const body = JSON.stringify({ text });
const t = Math.floor(Date.now() / 1000);
const sha256 = createHmac('sha256', key).update(`${t}.${body}`).digest('hex');
await fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', 'governor-signature': `v=${version},t=${t},sha256=${sha256}` } });
```

The known answer in test/dispatch-hook.test.ts checks a caller's code: under the hook secret `hook-secret-fake`, `acme/factory`'s `operator-prod` at version 1 has the key `205f2b1f…`, and that test gives the header for one body and time.

**The answers.**

| Answer | Meaning |
|---|---|
| `202` | The fire was queued. |
| `200` | The repo's owner is not on the deployment's owner list. Nothing was queued. |
| `400` | The body is not JSON, or holds no string `text`. |
| `401` | The header is missing or malformed, the signature does not match, or `t` is more than 30 seconds ahead of governor's clock or more than 4 minutes 10 seconds behind it. Also a hook the repo's file did not list when governor last read it, or a key version older than the one it named. |
| `404` | The path under `/hooks/` names no repo and hook. |
| `413` | The text is over 32 KiB, or too long to start a task with. |
| `429` | The hook has had its `perHour` fires this clock hour. Nothing was queued: send it next hour, or not at all. |
| `503` | Governor could not read what it knows of the repo's hooks, or could not count the fire. Nothing was queued: send it again. |

Governor reads the repo's file on its own schedule and on GitHub events, and keeps the list of hooks, key versions and caps it last read where the receiver can check it. So a new hook answers `401` until governor next reads the file, a raised `keyVersion` turns the old key away at the receiver from then on, and a changed `perHour` holds from then on. Before governor has read the file at all, every signed request is queued, up to 20 an hour per hook.

A `202` means queued, not started. The task then refuses a fire whose repo turns `hooks` off or lists no hook of that name, logged at warn, and one signed with a key version other than the hook's `keyVersion`, which pages as `governor-hook-key-stale`. Otherwise, if the hook's last session is still open, the fire goes into it as a message: governor's relay line naming the hook, then which hook fired and when, the caller's text quoted as the caller's data. It carries no standing line, since a hook's fire is not a close, a merge or a deploy. So one session covers a burst of alarms. Once that session has signed off and been archived, or archived by hand, the next fire starts a new session in the repo's environment. A fire for one hook never reaches another hook's session.

**Minting a key.** Each hook's key is derived from governor's hook secret, the SecureString parameter `/governor/hook-secret`, the repo, the hook's name and its key version, so governor stores no key. The owner runs the key script once per hook, after the pull request that adds the hook has merged. It needs an AWS identity that may read that parameter and the stack's outputs, and the `gh` CLI logged in as an admin of the repo:

```bash
node scripts/hook-key.mjs --repo acme/factory --hook operator-prod --env prod [--profile <p>] [--stack governor]
```

The `prod` environment of `acme/factory` then holds the secret `GOVERNOR_HOOK_KEY`, the key as `v<version>.<hex>`, and the variable `GOVERNOR_HOOK_URL`, the hook's full URL. The key never appears on screen. The script reads the key version from the hook's `keyVersion` in the file on the default branch, and the URL from the stack's `WebhookUrl` output. It writes to an environment that exists and creates none: a name it cannot find fails the run and lists the ones there are. `--key-name` and `--url-name` change the two names. `--version <n>` mints that version without reading the file.

A repo whose deploy uses no GitHub environment takes `--repository` in place of `--env`. The script then saves the same secret and variable on the repo itself, and the key still never appears on screen. The two flags together are refused.

A public repo's run logs are public, and they show a variable's value. A public repo adds `--url-secret`, which saves the URL as a secret named by `--url-name` in place of a variable. The caller's workflow then reads it from `secrets.`, not `vars.`. The key and the URL must have different names, since the second secret would replace the first. It works with `--env` and with `--repository`:

```bash
node scripts/hook-key.mjs --repo acme/factory --hook operator-prod --repository --url-secret
```

A repo that keeps both values in Parameter Store, in its own AWS account, takes `--parameter-store <prefix>` in place of `--env` or `--repository`, and the one command writes both:

```bash
node scripts/hook-key.mjs --repo acme/factory --hook operator-prod --parameter-store /acme/governor --target-profile acme [--target-region <r>] [--target-account <id>] [--profile <p>]
```

The account then holds `/acme/governor/hook-key`, a SecureString with the key as `v<version>.<hex>`, and `/acme/governor/hook-url`, a String with the hook's full URL. These two names are what the action's `hook-key-parameter` and `hook-url-parameter` inputs take, and the script prints them at the end. It shows neither value.

Two AWS identities take part. `--profile` reads governor's stack and its hook secret, as before. `--target-profile`, which `--parameter-store` needs, writes the two parameters in the served repo's account. `--target-region` names the region where it is not the profile's own: the one where the alarm hook's stack is. Before it writes, the script prints the account the target profile reaches. With `--target-account <id>` it writes only where that is the account, and otherwise stops with both ids. A target profile that cannot sign in stops the run before the hook secret is read and before anything is written.

A second run overwrites both values, which is how a key is rotated. The key reaches the AWS CLI in a file only the user running the script may read, never in a command's arguments, and the file is removed whether the write passes or fails. If the URL's write fails after the key's, the script says which parameter was written and which was not. The prefix starts with `/` and does not end with one, does not begin with `aws` or `ssm`, which Parameter Store keeps for itself, and has at most 14 levels. `--parameter-store` is refused beside `--env` or `--repository`, and beside `--url-secret`, `--key-name` or `--url-name`, which name what is saved in GitHub.

An owner who is not an admin of the repo leaves out `--env` and `--repository`. The script then prints the key alone on stdout, and on stderr the hook's URL and the two commands that save both values. Whoever runs them needs admin on the repo and the same AWS access, since the first runs the script again. The first saves the key only when that run succeeds, so an expired AWS session cannot replace a working key with an empty one:

```bash
(key="$(node scripts/hook-key.mjs --repo acme/factory --hook operator-prod)" && printf '%s' "$key" | gh secret set GOVERNOR_HOOK_KEY --repo acme/factory --env <environment>)
gh variable set GOVERNOR_HOOK_URL --repo acme/factory --env <environment> --body <hook URL>
```

For a repo whose deploy uses no environment, leave out `--env <environment>` in both, and they save on the repo itself.

Rotating `/governor/hook-secret` replaces every hook's key at once. The save script never replaces it, so to rotate it, delete the parameter with `aws ssm delete-parameter --name /governor/hook-secret`, run `node scripts/save-secret.mjs hook-secret` again, and mint every hook's key again.

**Revoking a key.** Raise the hook's `keyVersion` in the file in a pull request and merge it. Until governor next reads the file, the task refuses each fire signed with the old key. After that read, the receiver answers each one `401` before it reaches the queue. Either way each one logs `hook-key-stale` and pages as `governor-hook-key-stale`. Then mint the new version's key and give it to the caller. The repo's other hooks keep working throughout. To retire a hook, remove it from the file: once governor has read the file, the receiver answers its caller `401` and logs it at warn, which pages nobody.

## A caller on AWS

A repo whose alarms publish to an SNS topic need not write a caller. The stack template [`.github/actions/alarm-hook/alarm-hook.cfn.yml`](../.github/actions/alarm-hook/alarm-hook.cfn.yml) holds one: a function subscribed to the topic that fires the hook with each alarm, signed as above. Its code is inline, so the file is the whole caller, and a repo may copy it.

**Parameters.**

| Parameter | What it is |
|---|---|
| `TopicArn` | The ARN of the SNS topic the alarms publish to. The stack subscribes the function to it. |
| `HookUrl` | The hook's full URL, `GOVERNOR_HOOK_URL` as the key script saves it. Empty where `HookUrlParameter` is given. |
| `HookKey` | The hook's key as `v<version>.<hex>`, `GOVERNOR_HOOK_KEY` as the key script saves it. `NoEcho`. The function reads it from its environment, so whoever may read the function's settings in the account may read the key. Empty where `HookKeyParameter` is given. |
| `HookUrlParameter` | Optional, with `HookKeyParameter`, in place of `HookUrl` and `HookKey`. The name of a String parameter in Parameter Store, in the stack's own account and region, that holds the hook's URL. A name starts with a slash, such as `/acme/governor-hook-url`. |
| `HookKeyParameter` | Optional, with `HookUrlParameter`. The name of a SecureString parameter, under the account's default key `aws/ssm`, that holds the hook's key. |
| `Label` | A short name for where the alarm fired, such as a stage. It starts the text. |
| `FallbackTopicArn` | Optional. The ARN of an SNS topic that takes each alarm governor did not accept. |
| `FallbackEmail` | Optional. An address to email each alarm governor did not accept. The stack makes a fallback topic and subscribes the address to it. `NoEcho`. Not with `FallbackTopicArn`: a stack given both is refused, with a message that names both. |

The hook's URL and key come one of two ways: as `HookUrl` and `HookKey`, or as `HookUrlParameter` and `HookKeyParameter`. A stack given a mix, or both, is refused, with a message that names all four. Given the names, the function's settings hold the names and neither value. The function reads both parameters when it first needs them and keeps them five minutes. A `401` from governor makes it read both again and try once more before it takes the answer as a refusal, so a new key takes effect at the next alarm, with no deploy. A parameter it cannot read, or one that does not exist, sends no request and is handled as a refusal, as a bad key is.

The stack holds the function, its role, its log group, kept 30 days, its subscription to the topic, the permission SNS needs to invoke it, and the function's invoke settings, which turn off AWS's retries and name the fallback topic as where a failed invocation goes. Where a fallback topic is given or made, the role may publish to it alone. Where there is none, the role may publish nowhere. Given the names, the role may call `ssm:GetParameters` on those two parameters and nothing else in Parameter Store. It needs no `kms:Decrypt` for a SecureString under `aws/ssm`, since that key's own policy lets any principal in the account decrypt through Parameter Store. A key of the caller's own is not supported: its key policy, or the role, would have to allow `kms:Decrypt`, and the template grants it nowhere.

Where `FallbackEmail` is given, the stack also holds the fallback topic and the address's email subscription to it, and outputs the topic's ARN as `FallbackTopicArn`. AWS emails the address a link when the subscription is made, and delivers nothing to it until the link is followed. A changed address is a new subscription, so it gets a new link to follow. AWS deletes a subscription whose link is not followed within a few days, and applying the stack again with the same address does not make it again, so the topic is left with no one to email. To get a new link, apply once with the address taken out, then once with it back. Taking the address away removes the topic and the subscription on the next apply.

**The text.** For a CloudWatch alarm that changed to `ALARM`, the label, the alarm's name, its reason and its description, under 2,000 characters. The description is cut first, and a cut ends `[cut]`. A notification that is not a CloudWatch alarm, such as a page a deploy publishes, is sent as the label, its subject and its message, the message cut first. A change to `OK` or to insufficient data sends nothing.

**What the function does with each answer.** It waits 10 seconds for one.

| Governor answers | The function |
|---|---|
| `202` | Logs the fire at info. |
| `429`, `503`, any other `5xx`, or no answer | Tries again, up to three tries in all. Then the alarm goes to the fallback topic. |
| `401`, `400`, `404`, `413`, `200`, a redirect, or anything else | Sends the alarm to the fallback topic at once, since the same request cannot succeed. It follows no redirect. |

A key that is not `v<version>.<hex>`, or a URL that is not `https`, sends no request and goes to the fallback topic the same way. The message there says which alarm fired, in the text the hook would have had, and what governor answered.

Given the names, a parameter that does not exist, or a read that fails, also sends no request and goes to the fallback topic. The message names each missing parameter, or gives the name of the error the read failed with, and the function logs the same at warn as `alarm-hook-unread`. Before `v1.2.1`, the message blamed the key's format instead.

With no fallback topic, the function logs each refusal at error and publishes nothing. No log line holds the key.

The function signs the request once and sends the same bytes on each try, so governor takes a try that reaches it after an earlier one as the same fire, not a second. The function tries again itself, so AWS does not retry the invocation, and an alarm reaches the fallback topic once. If the function itself fails and a fallback topic is given, AWS publishes a record of the failed invocation there, with the notification inside it. With no fallback topic, a failed invocation leaves only its log.

**Two shapes a repo can choose.**

- **Email and hook for every alarm.** The repo's email stays subscribed to its alerts topic, and the function is subscribed beside it. No alarm can be lost, and the fallback topic is not needed.
- **Email only when the hook fails.** The alerts topic has only the function. The repo passes an address as `FallbackEmail`, and the stack makes the second topic and its subscription. A public repo passes the address from a secret. A repo that already has such a topic passes it as `FallbackTopicArn` instead.

**Applying it from a deploy.** The action [`.github/actions/alarm-hook`](../.github/actions/alarm-hook/action.yml) applies the template as a stack of its own. Add its step to the deploy job, after the step that sets AWS credentials and a region, and pin it to a commit of this repo with the tag beside it.

The step below reads the URL from `secrets.GOVERNOR_HOOK_URL`, so mint the key with `--url-secret`, which saves the URL as that secret. Pass `--env` the environment the deploy job names, or `--repository` where the job names none:

```bash
node scripts/hook-key.mjs --repo acme/factory --hook operator-prod --env prod --url-secret
```

Without `--url-secret`, the script saves the URL as a variable. The step then reads an empty `hook-url`, applies nothing and passes, and no alarm reaches governor. The same happens when the secrets are saved in an environment the deploy job does not name. A public repo should not keep the key or the URL in GitHub at all: it uses the two parameters shown after the step.

```yaml
- uses: t-d-d/gh-governor/.github/actions/alarm-hook@<commit> # v<version>
  with:
    topic-arn: arn:aws:sns:us-east-1:123456789012:acme-alerts
    hook-url: ${{ secrets.GOVERNOR_HOOK_URL }}
    hook-key: ${{ secrets.GOVERNOR_HOOK_KEY }}
    label: prod
    fallback-email: ${{ secrets.ALARM_FALLBACK_EMAIL }}
```

**A public repo** passes the names of two parameters in its own account in place of the two secrets:

```yaml
- uses: t-d-d/gh-governor/.github/actions/alarm-hook@<commit> # v<version>
  with:
    topic-arn: arn:aws:sns:us-east-1:123456789012:acme-alerts
    hook-url-parameter: /acme/governor-hook-url
    hook-key-parameter: /acme/governor-hook-key
    label: prod
    fallback-email: ${{ secrets.ALARM_FALLBACK_EMAIL }}
```

Any workflow run on any branch can read a repository secret, so anything that can push a branch can add a workflow that reads the key and sends it away. In a served repo that includes every session, and a session in a public repo reads text strangers write. A parameter in the repo's own account is reached from GitHub only through the deploy role, which such a repo lets a job on main alone assume. So the key and the URL stay out of GitHub, and out of the function's settings too. The names are not secrets, so the workflow may hold them as they are. Put the URL in a String parameter and the key in a SecureString parameter under the account's default key, in the stack's region. The secrets way still works for a repo that wants it.

Each change to the action carries a new version, in its `VERSION` file, never lower than the last, and a push to main whose gate passes tags that commit `v<version>`. A tag is never moved. Dependabot, with `github-actions` updates over the workflow that holds the step, moves the commit and the tag comment together by pull request when a newer tag appears. Pin the full commit the tag names, not the tag, since a tag is only a name and a commit cannot change.

| Input | What it is | Parameter |
|---|---|---|
| `topic-arn` | Required. The SNS topic the repo's alarms publish to. | `TopicArn` |
| `hook-url` | The hook's full URL. Pass it from a secret. Not with the two names. | `HookUrl` |
| `hook-key` | The hook's key. Pass it from a secret. Not with the two names. | `HookKey` |
| `hook-url-parameter` | Optional, with `hook-key-parameter`, in place of `hook-url` and `hook-key`. The name of the URL's parameter. It needs `v1.2.0` or later: an earlier pin ignores it with only a warning, finds no URL or key, and applies nothing. | `HookUrlParameter` |
| `hook-key-parameter` | Optional, with `hook-url-parameter`. The name of the key's parameter. It needs `v1.2.0` or later. | `HookKeyParameter` |
| `label` | Required. A short name for where the alarm fired. | `Label` |
| `fallback-topic-arn` | Optional. The topic that takes an alarm governor did not accept. | `FallbackTopicArn` |
| `fallback-email` | Optional. An address to email an alarm governor did not accept. Pass it from a secret. Not with `fallback-topic-arn`. It needs `v1.1.0` or later: an earlier pin ignores it with only a warning, and no email is sent. | `FallbackEmail` |
| `stack-name` | Optional. The stack's name, `alarm-hook` unless given. | |

The action masks the URL, the key and the address in the run log before any line of its own, since a public repo's log is public. The runner prints the step's inputs before the action starts, so pass each straight from a secret, which Actions already masks. The key script does not save the address: the repo's owner sets it as a secret beside the key. An empty `fallback-email` passes an empty `FallbackEmail`, as an empty `fallback-topic-arn` does, so an address taken out of the step is taken out of the stack. Where the URL or the key is empty it applies nothing, says so in one line and passes, so the step can merge before the owner mints the key. Given the two names, it asks Parameter Store whether both exist, by name, reading neither value, and where one is missing it applies nothing, says so in one line and passes, for the same reason. Given a mix of values and names, one name alone, or the same name twice, it fails with a message that says so, and applies nothing. It passes every parameter, the ones not used empty, so a stack that moves from one way to the other keeps nothing of the first. It passes the parameters to the AWS CLI in a file only the runner's user may read, under the runner's temporary folder, so the key is in no command's arguments, and removes the file whether the apply passes or fails. A run with nothing changed passes. The stack is applied in the job's region, which must be the topic's. A first apply that fails leaves a stack the next run cannot update. The part after the permissions below says how to recover it.

Where a resource below is named by the stack's name, CloudFormation names it `<stack name>-<logical id>-<suffix>`, with a random suffix, since the template gives it no name of its own. The stack's name is `alarm-hook` unless `stack-name` gives another, and CloudFormation cuts a long one short to fit the resource's limit. A role that grants these actions by name grants them on `<stack name>-*`, or on the shape of each resource with `*` in place of the suffix. Where the stack's name is long enough to be cut, use the part CloudFormation keeps in place of the whole name.

The deploy role needs, beside reading the topic:

- `cloudformation:CreateChangeSet`, `DescribeChangeSet`, `ExecuteChangeSet`, `DeleteChangeSet`, `DescribeStacks`, `DescribeStackEvents` and `GetTemplateSummary` on the stack.
- `iam:CreateRole`, `DeleteRole`, `GetRole`, `PutRolePolicy`, `DeleteRolePolicy`, `GetRolePolicy` and `PassRole` on the function's role, whose name starts with the stack's name.
- `lambda:CreateFunction`, `DeleteFunction`, `GetFunction`, `GetFunctionConfiguration`, `UpdateFunctionCode`, `UpdateFunctionConfiguration`, `TagResource`, `ListTags`, `AddPermission`, `RemovePermission`, `GetFunctionEventInvokeConfig`, `PutFunctionEventInvokeConfig`, `UpdateFunctionEventInvokeConfig` and `DeleteFunctionEventInvokeConfig` on the function, named `<stack name>-Function-<suffix>`.
- `logs:CreateLogGroup`, `DeleteLogGroup`, `PutRetentionPolicy` and `TagResource` on the function's log group, named `<stack name>-LogGroup-<suffix>`. The stack makes this log group itself and the function logs to it, not to `/aws/lambda/<function>`, so a role that grants `/aws/lambda/*` does not reach it.
- `logs:DescribeLogGroups`, which lists log groups. It takes no resource but `*`, so a grant on the function's log group alone does not cover it. CloudFormation calls it whenever it makes, reads, changes or deletes the log group.
- `sns:Subscribe`, `Unsubscribe` and `GetSubscriptionAttributes` on the topic.
- With the two names, `ssm:DescribeParameters`, which asks whether they exist. It takes no resource but `*`, and reads names and types, never a value.
- With `FallbackEmail`, `sns:CreateTopic`, `DeleteTopic`, `GetTopicAttributes`, `SetTopicAttributes`, `GetDataProtectionPolicy`, `TagResource`, `UntagResource`, `ListTagsForResource`, `ListSubscriptionsByTopic`, `Subscribe`, `Unsubscribe` and `GetSubscriptionAttributes` on the fallback topic, whose name starts with the stack's name.

**Reading the function's log.** Each fire, refusal and failure is a line in the stack's log group, `<stack name>-LogGroup-<suffix>`, and nowhere under `/aws/lambda/`. A role meant to read why a fire failed needs `logs:DescribeLogStreams`, `logs:GetLogEvents` and `logs:FilterLogEvents` on `arn:aws:logs:<region>:<account>:log-group:<stack name>-LogGroup-*`. The `*` at the end also covers the log's streams. To find the group's full name it also needs `logs:DescribeLogGroups`, which lists log groups. It takes no resource but `*`, and reads names and settings, never a log line.

**When the first apply fails.** A first apply that fails, such as for a permission the deploy role lacks, rolls the stack back and leaves it in `ROLLBACK_COMPLETE`. Where the rollback is refused too, such as where the role may make a resource but not delete it, the stack is left in `ROLLBACK_FAILED` instead, with what it made still there. Either way the action's next run fails on that stack every time, since neither state can be updated. Fix the permission, delete the stack, then run the deploy again. Deleting it takes `cloudformation:DeleteStack` on the stack, which the list above leaves out since an apply never needs it, and the delete permissions above on whatever the stack made. Grant it to the deploy role, or have someone who holds it run:

```bash
aws cloudformation delete-stack --stack-name alarm-hook
```

Put the stack's name in place of `alarm-hook` where `stack-name` gives another. Given a name no stack has, `delete-stack` still passes and deletes nothing.

Where the delete is refused for a resource, the stack is left in `DELETE_FAILED`. Delete it again with `--retain-resources` naming that resource's logical id, such as `LogGroup`. The resource is then left behind, outside any stack, for someone with the right to delete it by hand.

**Applying it by hand.** A repo that does not use the action can apply the template with the AWS CLI. The key is read from the environment, so it is not typed and stays out of the shell's history, but the shell expands it into the command's arguments, which anyone who may list the machine's processes can read while the command runs:

```bash
aws cloudformation deploy \
  --stack-name acme-alarm-hook \
  --template-file .github/actions/alarm-hook/alarm-hook.cfn.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    TopicArn=arn:aws:sns:us-east-1:123456789012:acme-alerts \
    HookUrl="$GOVERNOR_HOOK_URL" \
    HookKey="$GOVERNOR_HOOK_KEY" \
    Label=prod \
    FallbackTopicArn=arn:aws:sns:us-east-1:123456789012:acme-alerts-email \
    FallbackEmail=
```

For the second shape, pass `FallbackEmail="$ALARM_FALLBACK_EMAIL"` and `FallbackTopicArn=` instead. To use Parameter Store, pass `HookUrlParameter` and `HookKeyParameter` with the two names, and `HookUrl=` and `HookKey=` empty. The other way round, pass `HookUrlParameter=` and `HookKeyParameter=` empty, for the same reason. Pass whichever of `FallbackTopicArn=` and `FallbackEmail=` is not used with nothing after it rather than leaving it out: `deploy` keeps an existing stack's value for a parameter it is not given, so a fallback the stack had would stay. The stack must be in the topic's region.
