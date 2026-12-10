# Working in this repo

Governor starts Claude Code cloud sessions for GitHub repos that install its App: it picks up ready tickets, relays a PR's comments, reviews and CI to the session that owns it, reviews PRs, and archives a session once it signs off. It runs as one task in AWS behind a webhook receiver, on one claude.ai login.

- PRDs are issues labelled `type: prd`. There is no PRD file. A PRD's "Non-goals" list is binding: do not build one.
- [docs/constraints/](docs/constraints/README.md) holds the rules in force. Decisions and their reasons live in issues.

## Scope

- Work you find in passing is your ticket's work if the pull request would be wrong or incomplete without it. Do it here and list it under Drift. The same fault in another place counts, so look for every place before you push.
- Anything else becomes an issue, with a pull request of its own.

## Before any code edit

- Run the `constraints` skill. The stack, the workflows, the Dockerfile and `package.json` count as code.
- If the task conflicts with a constraint, stop and say so. Do not work around the rule, and do not quietly follow the task.
- A change to what a constraint means needs an issue the owner agrees to, linked from the file's History line.
- Before editing a skill that has a `credits` block, run the `vendor-skills` skill. It is at https://github.com/t-d-d/skills, for a session that does not have it.

## Tests first

- Write the failing test first. Watch it fail for the reason you expect, then write the code.
- Tests are `test/**/*.test.ts`, run by `node --test`. They touch memory, temporary folders, and node, python3 and git run on them. No test reaches the network or AWS.
- A skill copied from another repo keeps its script's test beside the script, and `npm test` runs it too. That test also runs bash, and strace where it can trace.
- A fitness function's describe name starts `fitness:` and names its constraint file.
- A test's fixture repo is `acme/factory` (test/fixtures/factory/), shaped like a served repo with every feature on.
- Never weaken or delete a test to get the gate green.

## The gate

- `npm run gate` runs everything: the public-repo scan, lint, types and the tests. It is the same command in CI, on every pull request and before each deploy from main.
- The gate is offline and holds no secrets.

## Branches and pull requests

- Never push to main. One branch per issue.
- Run the `pre-push` skill before every push. It ends by raising the pull request.
- The pull request body follows the `pr-description` skill.
- Nothing deploys except a green merge to main. Never deploy by hand.
- Do not merge your own pull request.
- Governor reviews this repo's pull requests against `.claude/skills/pr-review/SKILL.md`, with merge on. It concludes `success` only for two kinds of pull request, and governor merges those: one whose description shows that it simplifies the code and changes no behaviour, and one that corrects a behaviour nobody chose, gives nothing up and names a test that failed on the old behaviour. Any other pull request that meets the checklist is `neutral`, and the owner merges it. A pull request that changes `CLAUDE.md`, `README.md`, `.claude/`, `.github/governor.json`, the workflows or actions, `infra/`, `examples/skills/` or `docs/constraints/` waits for the owner whatever its description says, so governor never merges a change to its own rules with nobody looking. The review runs the image deployed from main and reads its checklist from main, so a pull request cannot review itself. When the review concludes `failure`, fix your pull request description. Where the failure lies in a ticket the review names, comment on that ticket saying what it needs, and leave its body to its spec owner.

## Issues

- Given an issue number, run the `fetch-ticket` skill first.
- Before you raise an issue, run the `write-a-ticket` skill.
- An issue is picked up as soon as it is labelled `mode: afk`, and goes from its text to a pull request without stopping to ask.
- Anything only the owner can do is not yours: a secret, a repository variable, the App's settings, the claude.ai login, an AWS setting. Say what is needed and stop.
- When your pull request has merged or closed, or you are done and have none, make the last line of your reply `Signing off.` or `Signing off: <reason>`. That archives the session. Do not sign off while the owner is working with you.

## Session rules

Governor gives these rules to the sessions it starts. A session a person starts reads them here. Replace the block whole when governor publishes a new version.

<!-- governor:session-rules v1 -->
Rules for every session in this repo:

1. Sign everything you write on GitHub: comments, reviews, replies, and issue and PR bodies, with this session's link, its https://claude.ai/code/session_… URL, alone on the line just above the Claude Code footer. Governor reads the link there to know who wrote a post, so it does not send you your own posts.
2. Only an issue's or a PR's owner edits its body, and only a PR's owner pushes to its branch. You own what you filed or opened, or what governor tells you that you own. Signing off gives up the issues you own. While you own an open PR, do not sign off until governor asks.
3. To change an issue or a PR you do not own, comment on it. Where governor tells you nobody owns an issue, you may take it by editing its body so your link ends it.
<!-- governor:session-rules-end -->

## GitHub from a cloud session

- Read the `github-tooling` skill before any `gh` command.
- A session can read the AWS account, and changes nothing in it. Its start-up lists the AWS profiles it has: pass the one for this account, `gh-governor`, on every call, since a bare `aws` uses another account. A session whose start-up lists none cannot read the account. The profile reads logs, metrics, alarms and how resources stand, and no secret, Parameter Store value or stored data. If a task needs one of those, or one of the repo's secrets or variables, stop and say so. Never copy an account id or an ARN from AWS's output into GitHub.

## The repo is public

- No file names the private repo governor was extracted from, and none holds an account, environment, session or installation id ([public-repo.md](docs/constraints/public-repo.md)). Tests use fakes.
- No issue reference has four or more digits, except a full link to this repo's own issue or pull request (`https://github.com/t-d-d/gh-governor/issues/` or `/pull/` and the number). A comment that needs a reason writes the reason, not an issue number.

## Writing

- Plain words and whole sentences. No em dashes.
- Run the `unslop` skill over anything a person will read: pull request bodies, issues, docs, the README, and the messages governor sends.
