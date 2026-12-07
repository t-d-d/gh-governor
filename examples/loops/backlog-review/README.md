# Backlog review

A loop that keeps the open issues honest and lists the tickets left stuck. It changes no code itself.

## What it does

Governor starts a session and lists the issues opened since the loop last ran. For each one still open, the session checks it against the code: whether it says what done looks like, whether the code already does it, and whether another open issue covers it. It comments on one that needs work, and closes a duplicate or one the code already settles, saying why.

It then lists the tickets left stuck: claimed ones with no open pull request and, where issue reviews are on, ones no review ran on or ones a review held. It posts the list as one comment on the heartbeat issue and changes none of them.

## When it runs

Every 7 days, or sooner once 5 issues have opened. `when` in `entry.json` sets this.

## What it needs

- `periodics` on, holding this entry under `periodics.sessions`.
- `heartbeat` on, since the list of stuck tickets goes on the heartbeat issue.
- The labels in the `pickup` section, which the session reads to tell a claimed ticket.
- Loop: [ticket-workflow](../ticket-workflow/README.md), for the label that marks a claimed ticket.

## Fitting it to a repo

- Put the entry under `periodics.sessions` in `.github/governor.json`. The key, `Backlog review`, names the session and governor's record of its runs.
- Change `when.days` and `when.issuesOpened` to the repo's pace.
- The prompt reads the labels from `.github/governor.json`, so a repo with its own labels needs no change to it.
- Where the stuck list should go somewhere other than the heartbeat issue, say where in the prompt.
- Keep the last line of the prompt, which tells the session to sign off.

`docs/config-reference.md` lists every key a periodic takes.
