# Ticket verify

A loop that checks each closed ticket against what deployed, and files a ticket for anything left unanswered.

## What it does

Governor starts a session, and the session follows the skill. For each closed ticket not yet marked verified, it reads the closing pull request's verification table against the ticket's acceptance criteria, and resolves each row against live state: the checks on the merge commit, the deploy that carried it, a later test run, or another ticket. A ticket whose every criterion is green gets the verified label. A criterion nothing answers becomes a ticket of its own, and a check that ran red becomes a bug.

It does no verifying itself and starts no session. Without it, a ticket is done when it closes, and nothing asks whether the checks its pull request promised ever ran.

## When it runs

When 5 issues have closed, or 7 days have passed, whichever comes first. `when` in `entry.json` sets this.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- Pull request descriptions with a verification table: one row for each acceptance criterion, saying what answers it and where it goes green.
- A way to tell what has deployed. `deployMessages.deployedLabels` adds a `deployed: <target>` label to each ticket a deploy shipped.
- Checks that run after a deploy. A repo with none still gets a ticket for each criterion its pull request left unanswered.
- One label that marks a ticket verified, and one issue to track the runs on.
- Loop: [pr-review](../pr-review/README.md), which holds each description to an answer for every acceptance criterion.
- Loop: [ticket-workflow](../ticket-workflow/README.md), for the claim label, which stays on a closed ticket and marks the queue.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/ticket-verify/SKILL.md`. The entry's prompt reads it from there. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": the queue, the verified label, the start date, how a deploy is known, the table's column and its values, the labels for a filed ticket, and the tracking issue's number.
- Set the start date once, to when the table came into the pull request template, and leave it. An earlier date files a ticket for every criterion of every old ticket.
- Create the verified label. Governor creates only the claim label.
- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there.
- Keep the prompt's last sentence. The run raises no pull request, so it signs off when its report is posted.

`docs/config-reference.md` lists every key a periodic takes.
