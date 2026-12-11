# A public repo
Relevance: Any file that could hold a value: code, tests, fixtures, docs, the stack, workflows, examples, scripts/**
Decision: The repo is public, so no file names the repo governor came from, holds an account, environment, session or installation id, or cites another repo's issue.

Why: Anyone can read and fork the repo. An account, environment or
installation id is a foothold, and an issue number from another repo points
a reader at a ticket they cannot open, or at the wrong one here.

## Rules

- No file names or links the private repo governor was extracted from:
  its `owner/name` path, its GitHub URL, or its issue numbers, in any
  case. The service that repo builds shares its name. A doc, meaning the
  README or a Markdown file under docs/, may name the service and link its
  public site. No other file names it, and no file's path does. Governor
  writes and reads only `governor:` markers.
- No file holds an AWS account id, a claude.ai environment or session id, or a GitHub App installation id. Tests use
  AWS's documented example account, 123456789012, and short fake ids: `env_01FACTORY`, `session_01OWNER`. The scan takes
  any run of exactly twelve digits for an account id, except inside an unbroken run of 32 or more hex characters in
  either case, which is a hash or a commit id. A shorter hex value that is all digits, about once in 280 for twelve
  characters, is still refused, such as a stamp's per-file hash: change the file it hashes, or wait for upstream to.
- No issue or pull request reference has four or more digits, except a
  full link to this repo's own issue or pull request:
  `https://github.com/t-d-d/gh-governor/issues/` or `/pull/` and the
  number. A full link names its repo, so a reader knows where it points.
  The scan cannot tell an old home's number mapped onto such a link, so
  the Do not below still binds the writer. A bare `#` and four digits, or a four-digit link to any other repo or with
  no repo, is refused. A comment that needs a reason writes the reason, not
  a number. A test's fixture issues and pull requests have three digits or
  fewer, and are fakes.
- The stack takes the operator's values as parameters: the owner list, the
  App ID, the alert email and the optional drop box. The deploy reads the
  owner list and the App ID from repository variables, and the drop box from a repository secret. The stack reads the
  alert email from Parameter Store, `/governor/alert-email`, so it never
  passes through GitHub. Anyone can read a public repo's run logs, a step
  prints each value its env block is given, and Actions masks only a
  secret's exact string.
- The deploy's run log does not show the AWS account id. The deploy reads
  the deploy role's ARN, which carries the id, from the repository secret
  `AWS_DEPLOY_ROLE_ARN`, and its credentials step sets
  `mask-aws-account-id: true`, so every later line masks the id in the
  registry, the image URI and the build bucket. A job's `if:` cannot read a
  secret, so a first job reads whether the secret is set and the deploy job
  runs only when it is.
- The mask reaches only the log, not a run artifact or a job summary, and
  anyone signed in can download a public repo's artifacts. So the image
  build sets `DOCKER_BUILD_RECORD_UPLOAD` and `DOCKER_BUILD_SUMMARY` to
  false, and no step of the image action or the deploy job writes a job
  summary or uploads an artifact.
- The alarm hook's action (.github/actions/alarm-hook/action.yml) masks
  the hook's URL and key and the fallback address in its first step,
  before any line of its own, since Actions masks only a secret's exact
  string. The runner prints the calling step's inputs and the first step's
  env before that mask, so a caller passes each straight from a secret. Its inputs reach
  the shell through `env`, and the key reaches `aws` in a file, never in a
  command's arguments.
- A public served repo gives the alarm hook the names of two Parameter
  Store parameters in its own account in place of the URL and the key,
  since any workflow on any branch can read a repository secret, and a
  parameter is reached only through a deploy role that a job on main alone
  may assume.
- The deploy reads `/governor/hook-secret` for one purpose: to derive governor's
  own `operator` hook key (scripts/own-alarm-hook.mjs). The script masks the
  key and the hook's URL before it writes any other line, and the step that
  runs it has no `env` block, so neither value is printed before the mask.
- The App key, the claude.ai login, the drop-box writer, the webhook key and
  the hook secret live in Parameter Store, each a SecureString under the
  account's default key: `/governor/github-app`, `/governor/claude-login`,
  `/governor/session-log-writer`, `/governor/webhook-secret` and
  `/governor/hook-secret` (scripts/lib/parameter-store.mjs). No stack
  creates one, since CloudFormation writes only a String parameter, which
  stores its value unencrypted. The operator writes them with
  scripts/mint-claude-login.mjs and scripts/save-secret.mjs, and the deploy
  writes none: it stops, and names the parameter, where one it reads is
  missing. Nothing reads them from GitHub, and no role's policy allows a
  Secrets Manager action.
- scripts/public-repo-scan.mjs refuses each of the above, in every tracked
  file and path, with no file exempted. Only the service's bare name is
  allowed, and only in a doc. A file that has to spell a refused
  word to test the scan builds it from parts.
- A served repo's file may name its environment by an alias, `~name`,
  which the operator maps in `/governor/environment-aliases` with
  scripts/environment-alias.mjs, so a public file need not show a
  machine's name. It is a String holding names, not a secret.

## Examples

- The scan: `npm run scan`, the first step of `npm run gate`, and
  `fitness: no file names the old home's repo, only a doc names the
  service, and none holds an id or cites an issue of four or more digits
  (public-repo.md)` in test/public-repo-fitness.test.ts.
- The deploy's values: `fitness: the alert email never passes through
  GitHub, and the drop box is a repository secret (public-repo.md)`, in the
  same file.
- Where the secrets live: `fitness: nothing reads Secrets Manager, and no
  role may (public-repo.md)` in test/dispatch-stack.test.ts.
- The deploy's own hook key: `fitness: the deploy masks governor's own hook key
  and URL before any other line (public-repo.md)` in test/own-alarm-hook.test.ts.
- The alarm hook's mask: `fitness: the alarm hook action masks the URL,
  the key and the address before any other step (public-repo.md)` in
  test/alarm-hook-action.test.ts.
- The deploy's log: `fitness: the deploy's log never shows the AWS account
  id (public-repo.md)`, in the same file.
- The image build's artifact and summary: `fitness: the image build uploads
  no build record and writes no summary (public-repo.md)`, in the same file.
- A fixture repo shaped like a real served repo: test/fixtures/factory/,
  `acme/factory`.

## Do not

- Exempt a file from the scan: the exemption list becomes the place a real
  value hides.
- Read the alert email, the drop box or the deploy role's ARN from a
  repository variable: the deploy's log prints it for anyone to read.
- Keep an operator's value in a workflow or the stack's defaults "to save
  looking it up": a fork deploys it.
- Map another repo's issue numbers onto this repo's: the number then points
  at an unrelated issue here.

History: Set when governor's code was extracted into this repo, October 2026. Earlier decisions are in a private repo. The alert email and the drop box moved from repository variables to secrets in #3, the alert email to Parameter Store in #7, and the deploy role's ARN to a secret, with the account id masked in the deploy's log, in #5. The image build stopped uploading its build record and writing a summary in #128. `SelectLabels` left the stack and the deploy's repository variables in #180. A doc may name the service governor was distilled from, but no file names its repo, since #272. In a doc the name may not end a path or take a backslash or any `.` suffix but its site's `.com`, since #466. The alarm hook's action masks the hook's URL and key before any other line since #802, under PRD #800, and the fallback address with them since #812, under PRD #800. The deploy derives governor's own hook key from `governor/hook-secret`, masked before any other line, since #805, under PRD #800. The alarm hook takes its URL and key from Parameter Store in the caller's account, by name, since #825, under PRD #800. The five secrets moved from Secrets Manager to SecureString parameters the operator writes in #843. This repo's own issues and pull requests of four or more digits may be cited as a full link since https://github.com/t-d-d/gh-governor/issues/1017. A served repo's file may name its environment by an alias the operator maps in the String parameter `/governor/environment-aliases` since https://github.com/t-d-d/gh-governor/issues/1107. Twelve digits inside a run of 32 or more hex characters are no account id since https://github.com/t-d-d/gh-governor/issues/1162.
