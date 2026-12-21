# Cost review

A loop that reads last month's cloud bill and files a ticket for each saving worth making.

## What it does

Governor starts a session, and the session follows the skill. It reads the whole of last month against the month before, by service and then by usage type. It looks for what bills each month it exists and is no longer used, for spend on the test stage beyond what the tests need, for resources no stack owns, and for usage that moved with no matching rise in use. Each saving over the threshold becomes a ticket. The month's figures go on one record, which the next run reads first.

It changes nothing. A saving that loses nothing is filed ready to build. A trade, such as less test depth, is filed for a person to decide.

## When it runs

On the 5th of each month, once the last month's bill has settled. `when.monthDay` in `entry.json` sets this.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- Read access to the bill from the session governor starts, and to nothing that changes the account.
- One issue to record each month's figures on.
- A threshold for what is worth a ticket, which the skill holds.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/cost-review/SKILL.md`. The entry's prompt reads it from there. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": how the bill is read, the access the session has, the threshold and the floor, how the stages are told apart, the resources that are expected, the labels for a ticket, and the record issue's number.
- The skill is written for AWS. On another cloud, the bill's request in "Running it here" changes, and so do the names under "Where to look". The steps stay.
- The example's threshold is $5 a month. Set your own: a saving smaller than it is a line on the record, not a ticket.
- Where the repo is public, keep the skill's rule that no account id, resource id or ARN goes in an issue. The record is public too, with the month's total and each service's cost on it. To keep the figures private, point the record at an issue in a private repo.
- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there.
- Keep the prompt's last sentence. The run raises no pull request, so it signs off when the record is posted.

`docs/config-reference.md` lists every key a periodic takes.
