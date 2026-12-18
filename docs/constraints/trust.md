# Trust
Relevance: Whose text or act governor trusts, the config file's `trust` section, or what makes a ready label count: dispatch/{trust,start,uncounted}.mjs, dispatch/webhook/{subscribe,fire}.mjs, scripts/lib/ready-work.mjs
Decision: Every route that sets work going or reaches a session answers to one of the repo's `trust` lists, and a missing association is `NONE`.

Why: Anyone may open an issue or comment on a public repo, and session links
are public on every PR a session wrote. A session that takes a stranger's
text as its task works with push access on the operator's login.

## Rules

- The `trust` section's lists take GitHub's `author_association` values and
  bots' logins, each ending in `[bot]`. Each has a default of `OWNER`,
  `MEMBER` and `COLLABORATOR`, and no bot:
  - `auto`: whose issues and PRs governor sets going by itself, with no
    person choosing the ticket (`autoOf`).
  - `task`: whose issue or PR may become work when a person sets it going,
    by pickup or a summons (`taskOf`).
  - `start`: who may set work going, by readying a ticket or writing a
    summons (`startOf`). A repo may narrow it, never widen it.
  - `relay`: whose text may reach a running session (`relayOf`).
  - `review`: whose PRs and issues governor's reviews read (`reviewOf`).
- A bot is let in only where a list names its login, in lower case
  (`lets`, dispatch/webhook/fire.mjs), never by its association. Every list but
  `start` may name a bot; a repo that names one has chosen that, and the
  config check warns once for each bot each list names. `BOT` is no value:
  a file that names it fails, and the fault says to name the bot.
- The lists form a chain, `auto` ⊆ `task` ⊆ `relay` ⊆ `review`, a bot's
  login left aside. A file that sets two lists breaking it is invalid. An unset list is
  narrowed to fit the lists set above it, never widened.
- No route keeps its own rule. A route that reads an author judges it by its
  list, and an association not read is `NONE`. Governor's own App passes
  every list and is never listed: governor tells it by its App id, and the
  config check says so beside the lists it reports.
- A session link in a body names a session only where the body's author is
  in `trust.relay`, through the one gate
  `relayedBody` (dispatch/webhook/subscribe.mjs), wherever governor routes
  by it.
- The receiver drops a message only where the refusal is silent; the task
  judges every message again from the file before it sends.
- A ready label counts only when its latest `labeled` event was by someone
  in `trust.start`, or by governor's own App. A label a template, another
  bot or no event added does not count. A failed lookup of who added it
  counts it for nothing that turn.
- A pickup `byLabel` entry's label counts by the same rule: only where its
  latest `labeled` event was by someone in `trust.start`, or by governor's
  own App (`countedLabels`, dispatch/start.mjs). One that does not count
  matches no entry, and is logged at warn with no comment. A failed lookup
  of who added it starts nothing for the ticket that turn.
- A pickup `byLabel` entry whose environment is a Remote Control bridge,
  one the login's environment list gives `kind: bridge` or does not hold,
  counts only where its label's latest `labeled` event was by someone with
  `admin` on the repo, and the label also counts by `trust.start`
  (`adminAdded`, dispatch/start.mjs; `pickupRun`, dispatch/pickup.mjs).
  Governor reads the adder's permission from the repo, once a login a turn,
  and reads nothing for the login the repo's slug starts with, who holds
  `admin` on a personal repo. Governor's own App, other bots and the rest of
  `trust.start` do not count for it. A failed read of the environment list,
  of who added the label or of the adder's permission starts nothing for
  the ticket that turn.
- An uncounted or refused readying logs at warn, never error, and gets one
  comment under `<!-- governor:uncounted-ready -->`, governor's one refusal
  comment, posted whatever the switches say. A ticket only its own template,
  a bot or nobody readied gets no `trust.task` refusal.
- An issue review whose `by` reaches beyond `auto` names no ready label in
  any conclusion, or the file is invalid (issue-reviews.md).

## Examples

- The lists and their narrowing: `autoOf`, `taskOf`, `relayOf`, `reviewOf`
  and `narrowedLists` in dispatch/trust.mjs.
- Counting a ready label: `startRefused` in scripts/lib/ready-work.mjs and
  `judgeReady` in dispatch/start.mjs.
- The config check warns where a list reaches beyond the three
  (`trustExposures`).

## Do not

- Do not count a ready label because a ticket carries it: a stranger's issue
  template can add every ready label, and the session would take the
  stranger's issue body as its task.
- Do not count a ready label a bot other than governor's App added last on a
  stranger's ticket, nor on any ticket once `trust.start` is narrowed: a
  labelling workflow acts on rules, not on someone reading the ticket.
- Do not let `trust.start` hold anything beyond `OWNER`, `MEMBER` and
  `COLLABORATOR`: only someone with a say may set work going.
- Do not take a value that stands for every bot: a repo that wants one
  review bot's comments relayed would get every bot's, its own workflows'
  included, and could not let one bot's pull requests become work.
- Do not judge a bot by its association: GitHub may call any App a
  collaborator, and a list of people would then let it in.
- Do not take a failed lookup of who readied or assigned a ticket for
  someone in `trust.start`: the act counts for nothing that turn.
- Do not let a `byLabel` entry match on a label nobody in `trust.start`
  added: an entry can send a ticket to an environment that holds more than
  the repo's own does.
- Do not let a `byLabel` entry that names a bridge match on a label anyone
  without `admin` on the repo added, governor's App included: a bridge
  session runs on a person's machine as its user, in `auto` mode, and
  reaches whatever that user holds. The `admin` rule is per repo, not per
  machine: any admin may send a ticket to any bridge the file names. Do not take an entry's environment for a cloud one
  without reading its kind from the environment list.
- Do not let a missing association count as trusted: a fake or a lost field
  would then open the route to anyone.
- Do not read a session out of a body to route by it except through
  `relayedBody`: anyone can open an issue that ends in a session link.
- Do not post the `trust.task` refusal on a ticket only its own template, a
  bot or nobody readied: a stranger would then make governor write on every
  issue they open.
- Do not log an uncounted ready label at error: a stranger opening issues
  must not be able to page the operator.

History: Split out of the dispatcher repos file in #698, which kept only the rules that pass the admission test; that file's history, with every earlier decision, is in git. A ready label counts only where someone with a say added it since #380 and #392. The `trust` lists came in under PRD #396: `auto` in #418, `relay` in #419, `task` in #420, `start` in #421 and `review` in #422. An issue review whose `by` reaches beyond `auto` names no ready label since #428. A `governor:subscribe` line names no session since #372, which removed the lines. A pickup `byLabel` entry's label counts by the ready label's rule since #972, and only where the owner added it when the entry names a bridge since #979. Where the entry names a bridge, it counts where someone with `admin` on the repo added it, so an organization's repo can send a ticket to a machine, since https://github.com/t-d-d/gh-governor/issues/1101. A list names each bot it lets in by login, `BOT` is gone, `auto` and `task` may name a bot, and `relay` lets no bot in by default, since https://github.com/t-d-d/gh-governor/issues/1206.
