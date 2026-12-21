# Serving a repo

How a repo puts governor to work: what it does, how to opt in, and the two checks a served repo runs on itself. [The config reference](config-reference.md) lists every key of `.github/governor.json`. The [README](../README.md) is the overview, and [Hooks](hooks.md) covers sessions an outside system starts.

## What governor does

Each served repo turns on the features it wants, one section of its config file each:

- **Pickup.** A ticket carrying the repo's ready labels, with no open blocker, gets a cloud session of its own. Governor claims it with the claim label first and comments the session's link on it. Only the ticket's own labels and blockers count, so a repo pauses work by taking the ready labels off.
- **Summons.** `@gov` in an issue, a comment or a review, from someone with a say in the repo, starts a session on that remark.
- **PR messages.** A PR a session wrote names that session. Every comment, review, push, merge and close on it is sent into that session, and a fresh session takes the PR over if the first one is archived.
- **Issue messages.** An issue a session filed names that session, and each comment on it and its close or reopen is sent into that session. On a claimed ticket the ticket's roles hear in its place.
- **CI and deploys.** A red CI run on the default branch tells the sessions whose merges may have broken it. A shipping job tells the sessions of the merges it shipped, and can label their tickets `deployed: <target>`.
- **Reviews.** A model reviews each PR against the repo's checklist and concludes `success`, `failure` or `neutral`, as an issue review does. A success merges it unless `merge` is off, a failure waits for the author session's edit, and a neutral waits for a person. A checklist written for a pass or a fail still works: governor reads every test met as `success`, a first failed test an edit meets as `failure`, and one no edit meets as `neutral`. Issue reviews read each ticket and label it as passed, waiting for an edit, or waiting for a person.
- **Loops.** A loop is recurring work a repo runs: a prompt or a skill, with the fragment of `.github/governor.json` that says when governor runs it. What a loop finds comes back as tickets, or as comments on them, or as labels on them. Beside the ticket workflow, which sets the labels pickup reads, the [examples](../examples/loops/) use four kinds of fragment: a periodic, which runs on a schedule or a count; a hook, which runs when an outside system calls, as the [first-line operator](../examples/loops/first-line-operator/) runs on a cloud alarm; an issue review, which runs on each ticket, as the [ticket ready review](../examples/loops/ticket-ready-review/) does; and the PR review, which reads each pull request before it merges, as the [PR review](../examples/loops/pr-review/) does. A periodics entry starts the loop's session on a day or hour limit, at a time of the month or day, or on a count of merges or issues. A merge, an issue opened or an issue closed queues a periodics check of its own where some periodic counts that event, so such a merge runs two turns: its conflict check and its periodics check. An event no periodic counts queues none.
- **Hooks.** Hooks start a session on an outside system's signed request.
- **Sign-off.** A session whose last reply ends `Signing off.` is archived, and a message about a close or a deploy, with nothing else open, asks the session to sign off.

How dark the factory runs is the repo's choice: with pickup and the PR review on and `merge` true, a ticket can go from label to merged commit with no person, except where its PR touches a path the repo leaves to a person.

One behaviour needs no switch. A ticket whose body opens with `Blocked until: 2026-11-05` is not started before then: not by the sweep, a ready label or a blocker's close. The wait ends at 00:00 UTC on the date, and only the body's first non-empty line counts. A time of day may follow the date, in UTC, as `Blocked until: 2026-11-05 14:00` or `Blocked until: 2026-11-05T14:00Z`, and the wait then ends at that time. Governor acts at its first schedule fire after the time, and the schedule fires every hour by default. A date or a time governor cannot read, such as `next week`, `3 days after #143 closes`, `2026-11-05 2pm` or `2026-11-05 14:00+11:00`, holds the ticket too, and governor comments once to say so. A ticket can also wait for a label on the issues that block it, such as the `deployed: <target>` label a shipping job adds when `deployMessages.deployedLabels` is on. Link each issue it waits for with a `blocked by` link, then start the body with `Blocked until: blockers carry deployed: prod`. The label is the rest of the line, and matches in any case. Governor holds the ticket while any blocker is open, closed as completed without the label, or in a repo the App is not installed on, where governor cannot see it. A blocker closed as not planned needs no label. A label added to a closed blocker frees the ticket at once where it is ready, and the sweep frees it too. Anyone may add the label: adding it by hand frees a ticket whose blocker no deploy labelled. Once every blocker is closed and the line still holds the ticket, governor comments once to name the label and each blocker that lacks it. A ticket with the line and no `blocked by` link is not held, and governor comments once to say so. A line that ends after `blockers carry` is unreadable. A ticket has one line, so it waits for a date or for a label, not both. The `waits` section tells every session how to write the line. Its optional `label` is one the filer adds with the line, so GitHub lists every waiting ticket by it. Governor takes that label off at the first hourly fire after the date, before that fire's sweep. A fire that sweeps the repo's ready tickets also adds it to a ticket the filer left it off, where the ticket carries every ready label and its line still holds it. The sweep runs at pickup's `sweepHours` interval, every hour by default, and not at all with pickup off. A ticket without the ready labels gets it only from whoever adds the line.

`trust` says whose text governor acts on, by GitHub `author_association`: who may set work going, whose tickets may become work, whose text reaches a session, and whose PRs the review reads. Governor's own App passes every list and is never listed. The default is the repo's owners, members and collaborators, and no bot. A list other than `start` lets a bot in by naming its login, such as `coderabbitai[bot]` in `relay` to have that review bot's comments reach the session that owns the PR. A bot is judged by its login alone, never by its association. The config check warns where a list reaches further, once for each bot a list names, and says what that opens.

## How a repo opts in

1. Install the App (`governor-app`, or your fork's own) on the repo. The account that installs it must be on the deployment's owner list.
2. Give the Claude GitHub App access to the repo, so the cloud sessions can push and comment.
3. Commit `.github/governor.json` to the default branch. [The starter kit](../examples/starter/) has one to copy.
4. Add the config check, `.github/workflows/config-check.yml`, and, for a heartbeat, an issue whose body carries `<!-- governor:heartbeat -->`. [The starter kit](#the-starter-kit) has both.

The next fire serves the repo. No deploy is needed. Deleting the file or uninstalling the App stops it at the next fire. Governor reads the file from the default branch only. A file that fails the schema skips the repo and raises the `governor-config-invalid` alarm. The file holds no secret: a served repo may be public.

The smallest useful file:

```json
{
  "$schema": "https://raw.githubusercontent.com/t-d-d/gh-governor/<commit>/schema/governor.schema.json",
  "runsOn": { "environment": "my-env" },
  "pickup": { "ready": ["mode: afk"], "claim": "claimed" },
  "summons": {},
  "prMessages": {},
  "subscribeMessages": {}
}
```

`runsOn.environment` is the repo's claude.ai cloud environment, by name. `$schema` names the file's JSON Schema at a pinned commit of this repo, so an editor describes each key on hover and flags an unknown one, with no editor settings. Use the commit the config check is pinned to, and bump both together. An unknown key anywhere is a fault, except a top-level `$schema`, which governor ignores.

`runsOn`, `trust` and `workflows` are shared settings. Every other top-level key is one feature's section, and holds every setting and prompt that feature reads. A section turns its feature on unless it sets `"enabled": false`, a feature with no settings is `{}`, and a feature with no section is off. [The config reference](config-reference.md) gives every key, its default and what governor does with it. [test/fixtures/factory/.github/governor.json](../test/fixtures/factory/.github/governor.json) is a full file with every feature on.

`runsOn` says what the repo's sessions run on. The file's own `runsOn` is required and holds `environment`, and may hold `model` and `effort`, which set what every session governor starts runs on, and each review's model run. A section that starts a session or runs the model may hold its own `runsOn` with `model` and `effort`, and so may each periodic, hook and issue review. The nearest one wins, one key at a time: with `"runsOn": { "environment": "my-env", "model": "claude-opus-5-6", "effort": "high" }` at the top and `"runsOn": { "effort": "xhigh" }` in `pickup`, a ready ticket's session runs on `claude-opus-5-6` at `xhigh`. `model` is a model's name as the CLI's `--model` takes it, which governor passes on as written and does not check, and `effort` is `low`, `medium`, `high`, `xhigh` or `max`. A file that sets neither gets governor's built-in model and each model's own default effort. Pickup may also choose a ready ticket's session by its labels, with `byLabel`: `"byLabel": [{ "labels": ["size: hard"], "runsOn": { "model": "claude-fable-5-2", "effort": "high" } }, { "labels": ["needs: mac"], "runsOn": { "environment": "my-mac" } }]`. An entry matches a ticket carrying any of its labels, in any case, and never makes a ticket ready. Each of `model` and `effort` comes from the first matching entry that names it, then from pickup's `runsOn`, then from the file's, and `environment` from the first matching entry that names it, then from the file's, whether pickup reached the ticket by its label, a blocker's close or the sweep. An entry's label counts only where someone in `trust.start`, or governor's own App, added it last, as a ready label does: one that does not count matches no entry, and governor logs it at warn. An entry whose `environment` is a Remote Control bridge, one the login's environment list gives `kind: bridge`, sends the session to that machine, where it runs as the machine's user with nobody approving its commands. [Serving tickets from a machine](serving-from-a-machine.md) sets such a machine up. Its label counts only where the repo's owner added it last: a label anyone else in `trust.start` or governor's own App added matches no entry, and governor logs it at warn. Governor reads the environment list for any entry that names an environment, by name or by ID, and judges an ID the list does not hold a bridge, and a failed read leaves the whole repo unread that turn, as a failed read of its file does: no fire on it runs, not only pickup. Only the file's `runsOn` and a `byLabel` entry's take `environment`. Either may give an environment alias, `~` and a name such as `~mac`, in place of a name or an ID. The operator maps each repo's aliases with scripts/environment-alias.mjs, so a public repo's file need not show a machine's name, and governor reads the map only for a file that gives an alias. A name the list does not hold, or an alias the map does not hold for the repo, leaves the repo unserved where the file's own `runsOn` gives it. Where a `byLabel` entry gives it, governor drops that entry, serves the repo with the rest of the file, and raises the `governor-config-invalid` alarm; the `dispatch-config-invalid` log line names the entry. A ready ticket carrying the dropped entry's label waits unclaimed, and starts on the entry's environment at the first sweep after it resolves. A periodic's `runsOn` may also name `connectors`, and the periodic then runs as a routine, which takes a model and no effort. A section that starts nothing takes no `runsOn`.

A periodic holds its limits in `when`, and starts a session when any one is reached: at most one time limit, `days` or `hours`, or else a calendar limit, `monthDay`, `weekDay`, `dayHour`, or one of the two days with `dayHour`, and any of `merges`, `issuesOpened`, `issuesClosed` and `pullsOpened`, each counted since its last fire. `when` holds at least one limit. A time limit or a count is a whole number of at least 1, or `{ "count": 7 }`, which says the same. A time limit comes due on the hourly sweep nearest it, so `"when": { "hours": 6 }` runs about four times a day. A calendar limit names a time by the clock, in UTC, instead of a span since the last fire. `monthDay` is a day of the month, a whole number from 1 to 28, `weekDay` a day of the week, a whole number from 0 to 6, where 0 is Sunday and 6 is Saturday, as cron counts them, and `dayHour` an hour of the day, a whole number from 0 to 23. None takes the `{ "count": ... }` form, none sits beside `days` or `hours`, and `monthDay` and `weekDay` never sit together. `monthDay` alone is reached once a calendar month, at 00:00 on that day, and `weekDay` alone once a week, at 00:00 on that day. `dayHour` alone is reached once a day, at that hour. Beside `monthDay` it is reached once a calendar month, on that day at that hour, and beside `weekDay` once a week, on that day at that hour. The periodic is due on the first hourly sweep at or after that time, never on one before it, once the latest such time that has passed is later than its last fire. So a fire governor missed runs on the first sweep after it, and a periodic first read after its time waits for that time to come round again: one added on the 10th with `"monthDay": 5` first fires on the 5th of the next month. `"when": { "monthDay": 5 }` runs early each month, after a provider's bill for the last month is out, and `"when": { "weekDay": 1, "dayHour": 6 }` runs each Monday at about 06:00 UTC, and `"when": { "dayHour": 4 }` once a day at about 04:00 UTC. Periodics on `"days": 7` that governor first read on the same day stay on that day, so a set of them that feed one another can each take its own `weekDay` to spread them over the week. A periodic that moves from `"days": 7` to `weekDay` keeps its last fire, and first fires on the next such day after it. Counts beside a calendar limit fire the periodic as they do beside `days`, and a fire by a count before the time does not stop the fire at it. `gapHours` holds a fire at the time as it holds any other. `days` and `counts` beside `prompt` are retired, and a file that sets either is a fault. A `merges` limit can count only the merges that change given files: its object form takes `paths`, a list of at least one pattern, read as `review.humanOnly` reads its entries. `"merges": { "count": 10, "paths": ["dispatch/turn.mjs", "dispatch/webhook/**"] }` runs after ten merges change that file or anything under that folder, and `"merges": { "count": 1, "paths": ["infra/**"] }` runs on every change under `infra/`. A merge counts where any file it changed, or any path a rename left, matches any pattern, and one that changed more files than GitHub lists, 3000, or whose list is too long for governor to keep, counts too. The lines under the prompt list only the merges counted and name the patterns. Below the merges governor lists the matching files they changed: a totals line, then each file with how many counted merges changed it and its lines added and deleted over them, the file the most merges changed first, at most 100 and then how many more. A file that matches no pattern is not listed, except a rename whose old path matches, which is listed under its new path. A merge whose files GitHub cut short, or that governor could not keep, adds what files it holds, and the totals line says the list is not whole. A limit without `paths` gets no files list. A session's clone is shallow, so where it wants more than these lists show, it fetches the history since the last fire's time, or on the first run since the time governor's record of the periodic starts, with `git fetch --shallow-since=<that time>`. Governor gives it that time under the prompt. Governor keeps each merge's files for 90 days once a check with `paths` has read them, so a check reads from GitHub only the files of the merges it has not seen, on most checks the one that just landed. An `issuesOpened` or `issuesClosed` limit can count only the issues that carry given labels: its object form takes `labels`, a list of at least one label name. An issue counts only where it carries every label listed, unlike `paths`, where any one pattern is enough. A label matches in any case, as GitHub matches labels. `"issuesOpened": { "count": 10, "labels": ["type: bug"] }` runs after ten issues carrying `type: bug` are opened. Governor reads the labels an issue carries when the check runs, not the ones it had when it opened or closed. A ticket often gets its labels just after it opens, so a label added to an issue or taken off one checks the limits with `labels` again. An issue still counts only where `trust.auto` lets its author in. The lines under the prompt list only the issues counted and name the labels. A `pullsOpened` limit counts the pull requests opened since the last fire that are still open when the check runs, each only where `trust.auto` lets its author in. Its object form takes `authors`, a list of logins matched in any case, which only narrows: a pull request counts where `trust.auto` lets its author in and its login is on the list. Without `authors` it also counts the pull requests the repo's own sessions open. To have a bot's pull request start a session, name the bot in `trust.auto` and in `authors`, as in `"trust": { "auto": ["OWNER", "MEMBER", "COLLABORATOR", "dependabot[bot]"] }` with `"when": { "pullsOpened": { "count": 1, "authors": ["dependabot[bot]"] } }`. A bot in `trust.auto` gets everything that list opens, so the conflicts check also acts on its pull requests. Under the prompt governor lists each counted pull request's number and author, and quotes a bot's title, since it is text from outside the repo. The session reads, comments on and closes the pull requests: governor closes none.

A time limit always fires, and so does a calendar limit. A time limit runs from the last fire, whatever the counts counted, and starts a session even in a week when nothing was counted: governor's lines under the prompt then say none. A repo that wants no run in a quiet week has two ways to say so. It leaves the time limit out, so `"when": { "merges": 10 }` runs only once ten merges have landed. Or it tells the session in its prompt what to do when governor lists nothing, as the starter kit's code review does.

Governor no longer reads `.github/dispatch.json`, the older layout. A repo with only that file is not served, and governor logs a warning naming the file to add.

### The session rules

Every session that works in a served repo follows three rules: sign what it posts on GitHub, leave a body and a PR's branch to their owner, and comment on what it does not own. A signed post lets governor tell a session's own comment from another's, so it does not relay a session's post back to it. With a `sessionRules` section on, every session governor starts reads the rules in its opening prompt, and governor tells a session once when it breaks one. With it off, governor's sessions get only the first rule.

Sessions a person starts read the repo's `CLAUDE.md`, not governor's prompt. Copy this block into `CLAUDE.md` at the repo's root, or into the file `sessionRules.file` names, a path from the root:

```
<!-- governor:session-rules v1 -->
Rules for every session in this repo:

1. Sign everything you write on GitHub: comments, reviews, replies, and issue and PR bodies, with this session's link, its https://claude.ai/code/session_… URL, alone on the line just above the Claude Code footer. Governor reads the link there to know who wrote a post, so it does not send you your own posts.
2. Only an issue's or a PR's owner edits its body, and only a PR's owner pushes to its branch. You own what you filed or opened, or what governor tells you that you own. Signing off gives up the issues you own. While you own an open PR, do not sign off until governor asks.
3. To change an issue or a PR you do not own, comment on it. Where governor tells you nobody owns an issue, you may take it by editing its body so your link ends it.
<!-- governor:session-rules-end -->
```

Copy it whole, markers included. Its first marker names the version of the rules. Where `sessionRules` is on, [the config check](#the-config-check) warns on a pull request whose file has no block, or an old one, and governor's hourly fire logs the same for the default branch and notes it on the heartbeat issue. Neither stops governor serving the repo.

### The starter kit

[examples/starter/](../examples/starter/) is a starter kit a new repo copies, so it runs loops from day one. It offers two policies, one config file each, and a repo copies one of them:

- **`.github/governor.json`, where the owner merges.** Pick it for a repo starting out, or one where a person reads every pull request before it merges. Sessions pick up tickets and hear their PRs, and governor reviews nothing.
- **`.github/governor.dark-factory.json`, a dark factory.** Pick it for a repo whose CI you trust to stop a bad change, where a ticket should go from its label to a merged commit with no person. It turns on every feature but `hooks`, the PR review among them, with `merge` true.

Both name their JSON Schema in `$schema`, and list every feature's section, so the file shows every feature governor has: the ones it leaves off are `{ "enabled": false }`. Both write out what their sessions and reviews run on, `"model": "claude-opus-5-6"` at `"effort": "medium"`, in the file's `runsOn`. Both run three review loops, each a `periodics` entry: a code review every 10 merges, a backlog review every 5 issues opened, and a weekly review. Each has a folder under [examples/loops/](../examples/loops/) that holds its entry and says what it does and needs: [code review](../examples/loops/code-review/), [backlog review](../examples/loops/backlog-review/) and [weekly review](../examples/loops/weekly-review/). Each also runs a week after its last run. In a week with no merge the code review's session signs off at once. In a week with no issue opened the backlog review still lists the stuck tickets. The backlog review checks the issues opened, then lists on the heartbeat issue the tickets left stuck: claimed ones with no open pull request, and, where issue reviews are on, open ones no issue review ran on and ones still carrying a review's `failure` or `neutral` labels. In `governor.json` issue reviews are off, since its `issueReviews` section sets `"enabled": false`, and the ready label is `mode: afk`.

The dark-factory file reviews every ticket before pickup builds it. Its `triage` issue review reads each unclaimed ticket, with checks for a PRD, a bug and an enhancement. The one ready label is `triage: build`. A bug that passes gets it, so pickup builds it with no person. An enhancement that passes gets `triage: passed`, and a person readies it by adding `triage: build`. A ticket its filer must edit gets `triage: needs edit`, and one a person must decide gets `triage: needs a person`, which pickup excludes beside `mode: human`. A person holds a ticket by adding `mode: human`, and no review run takes it off. Its PR review leaves `CLAUDE.md`, `.claude/`, the workflows, the config file and `infra/` to a person.

The kit also holds `.github/workflows/heartbeat.yml` and `.github/workflows/config-check.yml`, each pinned to a commit of this repo, and a `CLAUDE.md` carrying the session rules block. To use it:

1. Create the heartbeat issue, with governor's marker, `<!-- governor:heartbeat -->`, on a line of its own. Governor writes its block after it, and the rest of the body stays yours.
2. Copy the files into the repo, all but the policy you did not pick, saved as `.github/governor.json`. Copy the session rules block into the repo's own `CLAUDE.md`.
3. Set `runsOn.environment` to the repo's cloud environment, `heartbeat.issue` to the issue's number, and pickup's labels to the repo's own. Keep, edit or drop the loops, and set the checker's labels in `heartbeat.yml`.
4. For a dark factory, also set `workflows.ci` to the repo's CI workflow, the human-only globs to the repo's own paths, and the checklist if the repo has rules of its own. Create the `triage: build` label. A CI workflow that runs only after the merge needs `prReview.waitForCi` set to `false`. For deploy messages, mark the shipping job as the `deployMessages` entry in [the config reference](config-reference.md#deploymessages) says. Set `merge` to false if a person should merge each success after all, and require the `governor` check in a ruleset.
5. Merge them through a pull request. The config check runs on it.

The dark factory keeps `hooks` off, since a hook needs a key the owner mints after the file merges. To add a hook, merge a `hooks` entry, then mint its key as [Hooks](hooks.md) says. A repo whose alarms publish to an SNS topic can fire its hook from them with one step in its deploy, as [A caller on AWS](hooks.md#a-caller-on-aws) shows.

### The heartbeat checker

Governor cannot report that it has stopped, so the check runs in the served repo, on GitHub Actions. The repo calls the reusable workflow [.github/workflows/heartbeat-check.yml](../.github/workflows/heartbeat-check.yml) on a schedule of its own, pinned to a commit of this repo. It passes the same commit as `commit`, because a called workflow cannot learn which commit it runs from:

```yaml
name: heartbeat
on:
  schedule:
    - cron: "23 * * * *"
  workflow_dispatch:
permissions:
  contents: read
  issues: write
jobs:
  check:
    uses: t-d-d/gh-governor/.github/workflows/heartbeat-check.yml@<commit>
    with:
      commit: <commit>
      tolerance-hours: 3
      labels: heartbeat
```

It reads the lines governor keeps on the heartbeat issue, and opens an issue, labelled with `labels`, when pickup's sweep or a periodic runs more than `tolerance-hours` past its time limit, which for a limit naming `monthDay` is one calendar month, or until its next time where a short month ends sooner, for a limit naming `weekDay` is one week, and for `dayHour` alone is one day, when a line governor should keep is missing, or when the heartbeat cannot be read. It keeps one issue open for each, and closes it once the line is fresh again. Pickup's line appears after governor's next sweep, and a periodic's when governor first reads it. A periodic with counts alone has no time limit to be late against, so the checker leaves it out. Until a line appears, the checker measures from when `governor.json` last changed. Governor fires every hour, so keep the tolerance above one hour. It reads the config file with governor's own reader at the pinned commit, so a file that governor at that commit would refuse, such as one using a newer key, is a fault: move the pin when the file takes up a new key. A workflow pinned to a commit before the `commit` input carries its own copy of the checker and takes none. It runs on the caller's own token, holds no secret, and uses no action.

### The config check

Governor reads `.github/governor.json` from the default branch only, so a bad file would show up only after it merges, and page the operator, not the repo. The config check catches it on the pull request instead. The repo calls the reusable workflow [.github/workflows/config-check.yml](../.github/workflows/config-check.yml), pinned to a commit of this repo, and passes the same commit as `commit`, because a called workflow cannot learn which commit it runs from:

```yaml
name: config check
on:
  pull_request:
    paths:
      - .github/governor.json
      - .github/ISSUE_TEMPLATE/**
      - ISSUE_TEMPLATE.md
      - .github/ISSUE_TEMPLATE.md
      - docs/ISSUE_TEMPLATE.md
      - CLAUDE.md
permissions:
  contents: read
jobs:
  check:
    uses: t-d-d/gh-governor/.github/workflows/config-check.yml@<commit>
    with:
      commit: <commit>
```

A repo whose prompts live in files adds their paths under `paths:`, and so does a repo whose `sessionRules.file` names a file other than `CLAUDE.md`.

It runs governor's own schema over the file and its prompt files at the pull request's head. It fails on a file governor would refuse, and on an issue template that adds a ready label, since that readies every ticket of its kind before anyone reads it. It warns on a file that cannot work, such as a ready label the repo lacks or a missing heartbeat marker, and on a `trust` list wider than owners, members and collaborators. It cannot check that `runsOn.environment` resolves, which needs the claude.ai login, or a rule governor added after its pin, so bump the pin with governor. It runs on the caller's own token, `contents: read` alone, and holds no secret.
