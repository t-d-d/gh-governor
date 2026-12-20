# Weekly review

A loop that looks back over the week and files a ticket for each lesson worth acting on. It changes no code itself.

## What it does

Governor starts a session and gives it the time of the last run. The session reads what happened since: the pull requests merged, the issues opened and closed, and the default branch's workflow runs that failed. It raises one issue for each lesson, such as a failure that keeps coming back, a slow or flaky check, or work that had to be redone, after searching the open issues so it raises none twice.

## When it runs

Every 7 days. `when` in `entry.json` sets this.

## What it needs

- `periodics` on, holding this entry under `periodics.sessions`.
- Workflow runs on the default branch, for the failures it reads. A repo with no CI still gets a review of its merges and issues.

## Fitting it to a repo

- Put the entry under `periodics.sessions` in `.github/governor.json`. The key, `Weekly review`, names the session and governor's record of its runs.
- `when.days` sets the period. `"weekDay": 1, "dayHour": 6` in place of `"days": 7` runs it each Monday at 06:00 UTC, `"dayHour": 6` at 06:00 UTC each day, and `"monthDay": 1` once a month.
- Name in the prompt anything else the repo learns from, such as its deploys or its alarms.
- Keep the last line of the prompt, which tells the session to sign off.

`docs/config-reference.md` lists every key a periodic takes.
