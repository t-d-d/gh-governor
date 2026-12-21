# PR review

A loop that reads each pull request before it merges and concludes `success`, `failure` or `neutral`. With `merge` on, governor merges a `success` that nobody read.

## What it does

Governor runs one model call per pull request, with no tools, under the checklist in `SKILL.md`. It first checks in code the tickets the pull request closes, the paths in `humanOnly` and the required checks. It then gives the model the pull request's description, the names of the files it changes and the tickets it closes. It posts a `governor` check named for the conclusion, and a comment saying why.

- **`success`** meets the checklist and is a kind the skill lets merge unread. It merges where `merge` is on.
- **`failure`** can be met by the author: an edit to the description, a claim or a push.
- **`neutral`** waits for a person, as does any pull request that changes a `humanOnly` path.

The review sees no diff. It judges the description against the tickets, so it is only as good as the description, and a description that says the wrong thing can pass.

## When it runs

When a pull request is opened or marked ready for review, when its body is edited or a commit is pushed to it, and again when a check it waits on finishes.

## What it needs

- `prReview` on in `.github/governor.json`, which holds this entry. The entry sets `"enabled": true`, since the starter kit's files keep the review off.
- A pull request template, so each description has the parts the checklist reads. Governor reads four of them in code: the `Closes #N` lines at the top of the body, a table under a `Verification` heading whose `Green at` column names any issue that owns a criterion, a second table directly under a line that says "Beyond the issue", for checks a pull request adds for its own reasons, whose rows answer no criterion and whose `Green at` column names any issue that will run a check, and a list under a `Left for later` heading whose lines each open with an issue number. Governor fails test 5 or 6 in code where one of those numbers is not an open issue, or is a ticket the pull request closes. A pull request that closes no issue has no table, and says so. The example checklist's test 5 says both.
- Loop: [ticket-workflow](../ticket-workflow/README.md), for the claim label test 1 reads on each ticket a pull request closes.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/pr-review/SKILL.md`, the path the entry's `prompt.file` reads. Rewrite its last section, "Running it here". Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Add the repo's own rule paths to `humanOnly`: its infrastructure, its constraint or policy files, anything that decides what the review or a session may do. The entry lists only the paths every repo has.
- Start with `merge` off and read what the review concludes for a while. Turn it on once `humanOnly` holds every path that sets the rules, so the review cannot merge a change to its own checklist.
- Put the repo's own ticket rules in `prReview.tickets`, such as forbidding a kind of ticket that is never built whole.

`docs/config-reference.md` lists every key `prReview` takes.
