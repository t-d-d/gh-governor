# Code review

A loop that reads what merged and files tickets for what it finds. It changes no code itself.

## What it does

Governor starts a session and lists the pull requests merged into the default branch since the loop last ran. The session reads each change against the code as it stands, searches the open issues, and raises one issue for each defect, missing test or piece of drift worth fixing. Where nothing merged, it signs off at once.

## When it runs

Every 7 days, or sooner once 10 pull requests have merged, with at least 4 hours between two runs. `when` and `gapHours` in `entry.json` set this.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- A repo that merges by pull request, so governor has merges to list.

## Fitting it to a repo

- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there. The key, `Code review`, names the session and governor's record of its runs.
- Change `when.days` and `when.merges` to the repo's pace. `{ "count": 10, "paths": ["src/**"] }` in place of `10` counts only the merges that touch those paths.
- The prompt is plain text and calls no skill, so it works in a repo that has none. Where the repo has a review skill or written conventions, name them in the prompt, or put the prompt in a file and give `{ "file": "<path>" }`.
- Keep the last line of the prompt, which tells the session to sign off. A run left open does not stop the next one, which starts beside it, so open sessions pile up.

`docs/config-reference.md` lists every key a periodic takes.
