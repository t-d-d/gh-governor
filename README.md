# governor

**A software factory for your own GitHub repos, defined by one file in each repo and improved by pull request.** Governor takes tickets from the backlog and has AI agents build them, through review, merge and deploy where the repo allows. A ticket's label, a schedule or a webhook starts a session, to build a change or to review what was built. Review sessions file tickets of their own, to improve the code and the factory itself. The decisions that matter stay with a person: each repo names the changes that wait for one, such as a change to the factory's own rules.

[![Deploy](https://github.com/t-d-d/gh-governor/actions/workflows/deploy.yml/badge.svg?branch=main)](https://github.com/t-d-d/gh-governor/actions/workflows/deploy.yml)
[![Licence: Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)
[![Built by Claude Code sessions](https://img.shields.io/badge/built%20by-Claude%20Code%20sessions-d97757)](docs/building-with-agents.md)

Coding agents can write a pull request. The work around one is still manual: picking the next ticket, starting the agent, passing on review comments, telling it CI went red or the deploy shipped. Governor does that work for one developer and their repos, as a team lead does for a team. That is what a software factory means here: agents build, and the repo's own rules and checks decide what ships.

It watches each of your repos that installs its GitHub App, starts a Claude Code cloud session (Claude Code running on Anthropic's machines, not yours) on your own subscription for each ready ticket, and relays everything that happens on that ticket's pull request back to the session that wrote it.

**Who it is for.** One developer with their own repos and a Claude Pro or Max plan. Someone else can write the tickets, a product manager for example, but every session runs on that one developer's Claude login, so it is not a team product.

**Two ways to start.**

- **Without AWS, today.** Ask Claude Code in your repo to `Add the module review loop from https://github.com/t-d-d/gh-governor/tree/main/examples/loops/module-review to this repo`, then type `/module-review`. It reads one module whole and opens one pull request with what it found. Nothing starts by itself on this route: you run each skill. [The playbook](#use-the-playbook-without-governor) lists the rules, skills and checklists to take.
- **The whole factory.** [Deploy your own](#run-your-own). You need a Claude Pro or Max subscription and an AWS account you can administer. Set-up takes less than an hour. It is serverless on AWS and costs the author under $10 a month, and so far only the author has deployed it.

What you get:

- **[One file defines the factory.](#one-file-defines-the-factory)** A repo's policy sits in `.github/governor.json`, beside the code, and changes by pull request.
- **[The factory runs in loops.](#loops)** One loop builds tickets, others review what was built, and a retro proposes changes to all of them.
- **[Everything is on the record.](#everything-on-the-record)** Governor works through GitHub issues and pull requests, so what an agent did, and why, is there to read.
- **[It fits the process you have.](#it-fits-the-process-you-have)** Governor reads your labels and waits for your CI.

The name comes from the governor on a steam engine, which holds the engine's speed with nobody at the throttle ([more below](#why-governor)).

I'm [Thomas Dickinson](https://www.linkedin.com/in/thomasdaviddickinson/). Governor is the machinery that builds [Podstow](https://podstow.com), my paid production service, factored out and made open source. Agents write all of Podstow's code, and most of its pull requests merge with no person. [More about me, and where governor came from](#who-built-it-and-where-it-came-from).

## Use the playbook without governor

Most of what keeps the agents on track here is plain files that work in any repo with Claude Code:

- [CLAUDE.md](CLAUDE.md): the rules every session reads first. Two of them: "Write the failing test first. Watch it fail for the reason you expect, then write the code." "Never weaken or delete a test to get the gate green."
- [.claude/skills/](.claude/skills/): `fetch-ticket` gathers a ticket's full context, `constraints` has the agent read the relevant rules before it edits code, `pre-push` runs the gate and a code review before every push, and `pr-description` writes a pull request a reviewer can judge in one screen.
- [docs/constraints/](docs/constraints/README.md): architectural rules in a fixed format, including the alternatives that were rejected and why, each held by `fitness:` tests that fail the gate when a change breaks the rule.
- [The pull request template](.github/pull_request_template.md): a table that maps each acceptance criterion to the test that answers it.

More to take: [examples/loops/](examples/loops/) holds every loop in the table below, [examples/skills/](examples/skills/) holds `fetch-ticket` as a copy to fit to your own repo, and [my Claude Code plugins](https://github.com/t-d-d/claude-plugins) hold the skills I install in every repo, such as `unslop` and `pr-description`. [How this repo is built](docs/building-with-agents.md) explains how the pieces fit together.

## It builds itself

On 28 October 2026 governor's code moved into this repo. Since then governor has worked its own backlog: it picks up the tickets, and Claude Code sessions write every pull request.

How fast it goes says little, because a factory merges as fast as easy tickets arrive. What matters is what it can safely merge, and that depends on how well the repo can check a change: its tests, its gate and its deploy checks. That investment is the repo's, not governor's. Here, every merge passes the gate's lint, type checks and tests, a fault that gets through is fixed forward by the next change, and each deploy runs a probe against the new task, which has caught one faulty deploy.

I review the pull requests governor leaves for me ([below](#how-dark-the-factory-runs)) by weighing the net complexity a change adds against its value. The description makes that quick to judge: it lists what the change adds and removes, says whether the system got simpler or more complex and what the complexity buys, and maps every acceptance criterion to the test or check that answers it.

### One feature, start to finish

The `Blocked until:` feature ([PRD #185](https://github.com/t-d-d/gh-governor/issues/185)) was split into four tickets, each blocked by one before it. Governor picked up each blocked ticket within two minutes of its blocker's pull request merging, and all four had merged by the next morning ([#213](https://github.com/t-d-d/gh-governor/pull/213), [#231](https://github.com/t-d-d/gh-governor/pull/231), [#235](https://github.com/t-d-d/gh-governor/pull/235), [#236](https://github.com/t-d-d/gh-governor/pull/236)). #213 opened 14 minutes after pickup, then waited almost nine hours, overnight, for review.

### Two changes the factory made to itself

Governor merges a change to its own code with nobody looking only where its review finds a simplification or a correction. A change to its rules always waits for me. Here is one of each.

**Straight through.** On 5 December 2026 the session building [#882](https://github.com/t-d-d/gh-governor/issues/882) filed a cleanup that its code review had left for later ([#942](https://github.com/t-d-d/gh-governor/issues/942)). Governor's [ticket ready review](examples/loops/ticket-ready-review/) marked it ready 13 seconds later and started a session. That session saw the ticket depended on work not yet merged, stopped, and marked it blocked. Governor held the ticket until the blocker merged, started a new session 70 seconds after, passed [its pull request](https://github.com/t-d-d/gh-governor/pull/957) as a simplification and merged it. The change was live 45 minutes after the ticket was filed. No person labelled, reviewed or merged it.

**With me.** On 5 December 2026 governor's PR review left [#953](https://github.com/t-d-d/gh-governor/pull/953) for me with [a comment](https://github.com/t-d-d/gh-governor/pull/953#issuecomment-7443624641) that said what the pull request was not, and not what the change bought. The fix changed the `pr-description` skill and the review's checklist ([963](https://github.com/t-d-d/gh-governor/pull/963), [965](https://github.com/t-d-d/gh-governor/pull/965), [969](https://github.com/t-d-d/gh-governor/pull/969)), and I merged all three, since each changed a human-only path.

## One file defines the factory

`.github/governor.json` holds a repo's policy, one section per feature: which tickets an agent may take, what a review checks, which paths wait for a person, which loops run and when, and whose words governor acts on. The smallest working file turns on the build loop:

```json
{
  "runsOn": { "environment": "my-env" },
  "pickup": { "ready": ["mode: afk"], "claim": "claimed" },
  "summons": {},
  "prMessages": {},
  "subscribeMessages": {}
}
```

`my-env` names the Claude Code cloud environment the sessions run in. A section that is present is on, with its defaults: `summons` lets `@gov` in a comment start a session, `prMessages` sends a pull request's comments, reviews and CI results to the session that wrote it, and `subscribeMessages` sends an issue's comments to the session that filed it.

- **It changes by pull request.** Governor reads the file from the default branch only, so an unmerged edit turns nothing on. [The config check](docs/serving-a-repo.md#the-config-check) validates the file on the pull request that changes it.
- **The file is the wiring, and the repo holds the rest.** A section says when something runs and under what limits. What the agent then does is a prompt in the file, or a skill or checklist the prompt names, such as this repo's [review checklist](.claude/skills/pr-review/SKILL.md).
- **Strangers start nothing.** By default governor acts only on issues, labels and comments from a repo's owners, members and collaborators. A stranger's issue on a public repo starts no session, and a stranger's comment reaches none. [The trust rules](docs/constraints/trust.md) say who may do what.
- **A new repo copies one.** [The starter kit](examples/starter/) holds two policies, and governor picks a copied file up with no deploy. [The config reference](docs/config-reference.md) lists every key.

## Loops

A factory is a set of loops. Each one is a prompt or a skill, which tells the agent what to do, and an entry in `governor.json`, which says when governor runs it. What a loop finds comes back as tickets, and the factory builds them.

- **The build loop.** A ready ticket gets a session. The session opens a pull request, the review and CI answer it, and the change merges and ships. "How it works", below, shows it.
- **Review loops.** Recurring sessions read what the build loop produced, and file a ticket for each thing worth changing: a code review every 10 merges, say, or a weekly backlog review that lists the tickets left stuck. Podstow runs ten. Four are not about code: user feedback, the cloud bill, the marketing figures and playback faults each get a session of their own.
- **The first-line operator.** A CloudWatch alarm starts a session through a signed hook. The session reads the alarm, the logs and the open issues, then files a ticket or opens the fix. Governor's own stack is watched this way: [the prompt](.github/hooks/operator.md) is one file, and [one stack](docs/hooks.md#a-caller-on-aws) sends a topic's alarms to it.
- **The retro loop.** Podstow's weekly retro reads the transcript of every session from the repos I work in, this one included. The [session-logs plugin](https://github.com/t-d-d/claude-plugins/tree/main/plugins/session-logs) ships them. A defect becomes a ready ticket in the same run. A proposed change to the instructions, the skills or the checks goes on a ledger, and most wait to recur in a second week before I review them. About a third of the first ten weeks' proposals stopped recurring with nothing changed.

**A loop can propose a change to the factory, and cannot merge one.** In this repo `CLAUDE.md`, the skills, `governor.json`, the workflows, the stack and the constraint files are human-only paths. A pull request that touches one waits for a person, whatever the review concludes.

### Loops to copy

| Loop | What it does | Runs | Needs |
|---|---|---|---|
| [Ticket workflow](examples/loops/ticket-workflow/) | The labels and the lifecycle the other loops read, with the role each label plays. | On every ticket. | Nothing. |
| [Code review](examples/loops/code-review/) | Reads the merged pull requests against the code as it stands, and files a ticket for each defect. | Every 10 merges, or weekly. | Nothing. |
| [Module review](examples/loops/module-review/) | Reviews one high-risk module whole, and opens one pull request with the fixes. | Weekly. | Nothing. |
| [Mutation testing](examples/loops/mutation-testing/) | Runs mutation testing over one suite of tests, and opens one pull request with tests for the holes it finds. | Weekly. | A mutation tool. |
| [Constraint review](examples/loops/constraint-review/) | Reads the architectural rules as one set, for rules that disagree. | Weekly. | Constraint files. |
| [Backlog review](examples/loops/backlog-review/) | Checks new tickets against the code, and lists the tickets left stuck. | Every 5 issues opened, or weekly. | The ticket workflow. |
| [Weekly review](examples/loops/weekly-review/) | Looks back over failed runs and redone work, and files a ticket for each lesson. | Weekly. | Nothing. |
| [Ticket ready review](examples/loops/ticket-ready-review/) | Asks of each new ticket whether an agent can build it alone, and labels it ready, needing an edit, or waiting for a person. | On every ticket. | The ticket workflow. |
| [First-line operator](examples/loops/first-line-operator/) | Answers a cloud alarm: reads the fault, then files a ticket or opens the fix. | On every alarm. | Alarms on an SNS topic. |
| [PR review](examples/loops/pr-review/) | Holds each pull request to a checklist, and keeps the paths that set the rules for a person. | On every pull request. | The ticket workflow. |
| [ADR review](examples/loops/adr-review/) | Reads each proposed change to the rules, and accepts it, sends it back, or leaves it for a person. | On every ADR. | The PR review, the constraint review. |
| [Ticket verify](examples/loops/ticket-verify/) | Checks each closed ticket against what deployed, and files a ticket for what is unanswered. | Every 5 tickets closed, or weekly. | The PR review. |
| [Cost review](examples/loops/cost-review/) | Reads last month's cloud bill, and files a ticket for each saving. | Monthly. | Read access to the bill. |
| [Retro](examples/loops/retro/) | Reads the week's session transcripts, files a ticket for each defect, and proposes changes to the factory. | Weekly. | Session logs. |

A loop is a folder you can read: a `README.md` that says what it does and needs, an `entry.json` to go in `governor.json`, and for most a `SKILL.md` or prompt the session follows. There is no installer. To add one, ask Claude Code in your repo:

```
Add the retro loop from
https://github.com/t-d-d/gh-governor/tree/main/examples/loops/retro
to this repo.
```

It fits the loop to your labels and paths, and opens a pull request for you to merge.

## Everything on the record

Governor works through GitHub issues and pull requests. Every ticket an agent took, every review, every merge and every change to the factory's own rules is there, and each post a session writes carries that session's link.

You do not have to read it. It is there when you want to know why something happened, and being able to check afterwards is what lets you hand over more.

The record is also how the factory works. Sessions share no memory. A ticket is what a session builds from, a pull request's description is what the review reads, and last week's record is what the retro reads.

It is a record, not a commentary. A session comments when a reply is needed and does not narrate its progress, and governor explains a refusal once.

## It fits the process you have

Governor adds no board, no dashboard and no new place to look. It reads the labels your repo already uses, waits for the CI you already run, and opens pull requests your reviewers already know how to read. You name those labels and checks in the file.

You do not have to take on our labels. [The ticket workflow](examples/loops/ticket-workflow/) names the role each label plays: ready, claimed, held. [The setup](examples/setup.md) maps the labels you have to those roles.

Start with one label on one ticket. With only pickup and PR messages on, a person still reviews and merges every pull request, and nothing else in the repo changes. To pause, take the ready label off: governor starts nothing without it. To stop, delete the file or uninstall the App.

It needs two things from a repo. Tickets move by labels, since governor reads no Projects field. An order between tickets is a native `blocked by` link.

## How it works

In this repo, the label `mode: afk`, for away from keyboard, marks a ticket an agent may take on its own.

```mermaid
sequenceDiagram
    actor P as Person
    participant GH as GitHub
    participant G as governor
    participant S as Claude Code session
    P->>GH: Label a ticket "mode: afk"
    GH->>G: Webhook
    G->>S: Start a cloud session on the ticket
    S->>GH: Open a pull request
    GH->>G: Review comments, CI, conflicts
    G->>S: Relay each one to the session that wrote the PR
    S->>GH: Push the fixes
    alt The repo lets the review merge
        G->>GH: Review against the repo's checklist, and merge on a pass
    else A person merges
        P->>GH: Review and merge
    end
    Note over G,GH: A change to a path the repo marks human-only waits for a person
    G->>S: Your change is live, if the repo turns on deploy messages
    S->>G: "Signing off."
    G->>S: Archive the session
```

### Why not just use an agent you assign or mention?

Tools such as GitHub's Copilot coding agent and the Claude Code GitHub Action write a change when a person assigns them an issue or mentions them. Governor does not drive those tools. It starts its own Claude Code cloud sessions and runs the loop around the change:

- **It finds the work.** It takes tickets from the backlog unasked, and holds one while its blockers are open or its date has not come.
- **One session per ticket, for the ticket's whole life.** The agent that wrote the code also hears when the default branch goes red after its merge, when another merge conflicts with its branch, and when its change ships.
- **The policy is yours.** It sits in your repo as a file you review, not in a vendor's settings.
- **Your own accounts.** It runs on your Claude subscription, your AWS account, and your GitHub accounts and organisations. A free GitHub plan is enough.

## How dark the factory runs

A dark factory runs with the lights off, because nobody works on the floor. Each repo chooses how close to that it gets, and how much human-in-the-loop review it keeps:

| The repo turns on | What is left for a person |
|---|---|
| Pickup and PR messages | Review and merge every pull request. |
| The PR review, with `merge` off | Merge the pull requests the model passed. |
| The PR review, with `merge` on | Only what the review cannot pass, such as a change to a human-only path. Podstow's repo runs this way, and most of its pull requests merge with no person. |

Start at the first row. The PR review judges a pull request from its description, its tickets and the list of files it changes. It reads no diff: CI and the repo's required checks judge the code, and so does a code review where the repo puts one. So a repo with thin tests should keep a person on every merge.

What a person keeps is plain config: a list of human-only paths, each with its reason, as in [the test fixture's file](test/fixtures/factory/.github/governor.json). They cover the architectural rules, the agents' own instructions and skills, the infrastructure, and the deploy and promotion gates.

This repo sits between the last two rows. Its review has `merge` on, and its checklist passes only two kinds of pull request: one whose description shows it simplifies the code and changes no behaviour, and one that corrects a behaviour nobody chose, gives nothing up and names a test that failed on the old behaviour. I merge every other. The code is reviewed before every push: the `pre-push` skill has a clean-room sub-agent, with a fresh context and no part in writing the code, review the diff, and each finding ends fixed, filed as an issue, or dismissed only after the session has traced it through the code or run it.

## Under the hood

Every event governor acts on, a GitHub webhook, the hourly schedule or a signed hook, becomes a *fire*: one message on a queue, which the dispatcher task runs as one turn.

```mermaid
flowchart LR
    GH["GitHub App webhooks"] --> R["Receiver<br/>Lambda"]
    EB["Hourly schedule<br/>EventBridge"] --> R
    HK["Signed hooks"] --> R
    R --> Q["One FIFO queue<br/>SQS"]
    R --> ST["Starter<br/>Lambda"]
    ST --> T["Dispatcher task<br/>ECS Fargate"]
    Q --> T
    T --> CC["Claude Code<br/>cloud sessions"]
    T <--> DB[("State<br/>DynamoDB")]
    SM[("claude.ai login<br/>Parameter Store")] <--> T
```

Some of the problems it solves, for engineers building something similar:

- **A Fargate task, not a Lambda.** `claude --cloud` will not run without a terminal, and Lambda has no pseudo-terminal. The task starts when a fire is queued and exits after a minute idle, so a fire costs a fraction of a cent.
- **One login, one lane.** Every turn refreshes a single stored claude.ai login, and each refresh rotates the token, so two turns at once would leave one holding a dead login. Every fire goes through one FIFO queue to one task, one turn at a time.
- **Code decides before the model does.** The PR review checks the tickets a pull request closes, its human-only paths and its required checks in code, before any model call. The model has no tools, answers in a fixed JSON shape, and judges only what code cannot.
- **Relayed text names who wrote it, a check on prompt injection.** Every message governor relays into a session opens with a line saying it came from GitHub, not from the operator, so the session weighs each quoted remark by who wrote it. Only people with a say in the repo can summon a session, and a hook's prompt lives in the repo, where a pull request reviews it.
- **Hook keys governor never stores.** Each hook's key is derived from one secret, the repo, the hook and a version, so revoking a key is a one-line pull request. A per-hour cap stops a leaked key flooding the shared queue, and a test checks that a signed request expires before the queue forgets it.
- **A heartbeat that runs somewhere else.** Governor cannot report that it has stopped, so a served repo can run a checker on GitHub Actions that opens an issue when a sweep or a recurring session is overdue.

Two CloudFormation stacks hold all of it, and GitHub Actions deploys them after the gate passes on `main`, then runs a probe in the new task. The code is Node.js, typed with JSDoc and checked by TypeScript, with a small Python launcher for the terminal. [The overview](https://t-d-d.github.io/gh-governor/overview.html) walks through it in plain words.

**[Watch a GitHub event travel through the system, animated](https://t-d-d.github.io/gh-governor/fire-lane.html)**, from the webhook to the queue and the task.

## Personal, on purpose

Governor is built for one developer running their own repos on their own Claude subscription. One login, one queue and one task are enough for one person's backlog, and they keep the moving parts few. What that choice costs:

- **It depends on Claude Code internals.** Governor starts a session by driving `claude --cloud` in a pseudo-terminal, with flags the CLI does not document, and reads a session's last reply from the sessions API. A CLI release can break it. The probe after each deploy, and the stack's CloudWatch alarms, are how that shows up.
- **What it holds.** A copy of your claude.ai login, as an encrypted parameter in your own AWS account, and a GitHub App with read and write on a repo's contents, issues, pull requests and checks.
- **Your login, your terms.** Anthropic's terms do not let you share a login or run one for other people, which is why governor is personal and not a service. It runs the Claude Code CLI as published, signed in as you through Anthropic's own sign-in, on your own repos. How [the terms](https://code.claude.com/docs/en/legal-and-compliance)' limit on automated use applies to a tool like this is open to interpretation. I run it this way on a Max plan. You sign in again about every four weeks, and an alarm warns three days ahead.
- **Your plan sets the ceiling.** The plan's usage limits, not AWS, cap how much the factory builds, and the hourly sweep starts at most two ticket sessions by default. `runsOn` sets the model and effort for the repo, and for a feature or a label within it, so the factory can run on one model while you work in another. Claude's own apps show how much of the plan is used. Governor does not yet show where it went ([roadmap](#roadmap)).
- **Nobody else runs it yet.** [Running your own governor](docs/self-hosting.md) has every step, but only its author has deployed it.
- **It runs on Claude Code and GitHub.** No second agent runtime exists, and GitHub holds both the code and the tickets. The [roadmap](#roadmap) and [Further out](#further-out) list what could change that.

## Run your own

You need an AWS account you can administer, the AWS CLI, Node 22.18 or later, the Claude Code CLI, and a Claude Pro or Max subscription. On AWS it is serverless and pay as you go, with no server left running, and the author's bill is under $10 a month. To take it out again, one script [removes it from the AWS account](docs/self-hosting.md#removing-governor).

1. **Deploy governor.** Create a GitHub App, apply two CloudFormation stacks, and save a claude.ai login. [Running your own governor](docs/self-hosting.md) has every step.
2. **Opt a repo in.** Install the App, then ask Claude Code, in the repo, to set it up:

   ```
   Set this repo up for governor, following
   https://github.com/t-d-d/gh-governor/blob/main/examples/setup.md
   ```

   It reads your labels and your CI, writes `.github/governor.json` to match, and opens a pull request. Then it asks which environment to use, and whether to create any ready label it proposed. To do it by hand, copy the [starter kit](examples/starter/) into the repo's `.github/`. The kit also holds [a dark-factory file](examples/starter/.github/governor.dark-factory.json), with the PR review merging each pass, and [the starter kit's page](docs/serving-a-repo.md#the-starter-kit) says which values to set first.

3. **Label a ticket `mode: afk`.** Governor starts a session on it, and comments the session's link on the ticket.

## Roadmap

What comes next, each one work I know how to do:

- **Where the usage goes.** How much of your plan each stage uses: building a ticket, each review, each loop ([the PRD](https://github.com/t-d-d/gh-governor/issues/1082)).
- **A code review recorded on every pull request.** A reviewer outside the author's session, with a model and effort of its own, writes its findings on the pull request ([#740](https://github.com/t-d-d/gh-governor/issues/740)).
- **A second provider.** `runsOn` gains a `provider` key. The second provider runs on an Anthropic API key, which the monthly API credits in a Max or Ultra plan can pay for.
- **Tickets built on your own machine.** For a ticket that needs a simulator, or credentials only your computer holds. [Serving tickets from a machine](docs/serving-from-a-machine.md) has the steps, and what is left is one real ticket end to end ([#980](https://github.com/t-d-d/gh-governor/issues/980)).
- **The factory's own figures in the retro.** Time from pickup to merge, reviews failed, main gone red after a merge and tickets left stuck, so a change to the factory can be judged by what it did to them.
- **Smaller things.** More loops to copy, one core every repo gets ([#709](https://github.com/t-d-d/gh-governor/issues/709)), and approvals a person gives by saying so in a session ([#846](https://github.com/t-d-d/gh-governor/issues/846)).

### Further out

Ideas I have not proved. Each needs a spike first.

- **A hosted governor.** Governor on one repo with no AWS account to set up. A service may not hold anyone's Claude login, so you would bring your own API key.
- **Other agents.** Anything that offers remote coding sessions could do the building, such as Grok Build, OpenAI's Codex, Google's Antigravity agents, GitHub's Copilot cloud agent or Cognition's Devin. The nearest step is the code review above running on another vendor's agent, so the reviewer is not the model that wrote the code.
- **A factory for a team.** Today every session runs on one developer's login, so all the work is attributed to that developer. A team would give the agent a seat and a GitHub user of its own. What then needs working out is who owns a ticket when people and agents both take them.
- **Tickets and work from elsewhere.** A factory's tickets could live in Linear while its pull requests stay on GitHub. A message in Slack or WhatsApp can already start a session through a hook, and I run one for WhatsApp.

## Who built it, and where it came from

Governor is my personal software factory. Its ideas come from two places.

**A start-up.** I founded and run [Podstow](https://podstow.com), a paid article-to-podcast service. Coding agents write all of its code, automated checks decide what merges, and my approval sits on the specification, before the code exists. Governor serves its repo with `merge` on, so most pull requests merge with no person.

**Regulated banking.** Before that I was a platform lead at a bank, where release gates that people ran by hand became automated checks, designed with the security and risk teams. Governor applies the same idea to agents: specification first, quality built into the pipeline as automated checks, and a person's approval only where no check can replace it.

I designed governor and the rules its agents work under, and I shape and approve every PRD and its technical design. Claude Code sessions write the code.

Thomas Dickinson · [LinkedIn](https://www.linkedin.com/in/thomasdaviddickinson/) · [GitHub](https://github.com/t-d-d)

## Documentation

[Loops to copy](examples/loops/) · [Serving a repo](docs/serving-a-repo.md) · [Config reference](docs/config-reference.md) · [Running your own governor](docs/self-hosting.md) · [Serving tickets from a machine](docs/serving-from-a-machine.md) · [Hooks](docs/hooks.md) · [How governor works](https://t-d-d.github.io/gh-governor/overview.html) · [How this repo is built](docs/building-with-agents.md) · [Constraints](docs/constraints/README.md)

## Why "governor"?

A governor is the part of an engine that holds its speed steady with nobody at the throttle. On James Watt's steam engines, two weights spin on a shaft the engine drives. When the engine speeds up they swing out and close the steam valve, and when it slows they drop and open it. James Clerk Maxwell's 1868 paper *On Governors* is often taken as the start of control theory, and the word shares its Greek root, *kybernētēs*, the steersman, with cybernetics.

This governor does that job for a software factory. Agents do the work, and each repo's config file sets the limits: which tickets they may start, whether a passing review merges, and which files wait for a person.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
