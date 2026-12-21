# Mutation testing

A loop that checks whether a repo's tests would notice its code changing, and opens one pull request with the tests that close the holes it finds.

## What it does

Governor starts a session, and the session follows the skill. It picks one suite, a set of modules and the tests that run them, from the repo's ledger of runs. It runs the repo's mutation tool over the suite, groups the surviving mutants by the hole they share, and writes a test for each hole worth closing. It files an issue for each defect it finds. One pull request holds the tests, the run's write-up and its row in the ledger.

Coverage shows that a line ran. A surviving mutant shows that no test checked what the line did. The loop takes a suite never run first, then the one whose code or tests changed most since its last run. It skips a suite unchanged since its last run, so once every suite has run, a quiet week costs one short session.

## When it runs

Every 7 days. `when` in `entry.json` sets this. A repo on its first pass through its suites can set `days` to 1.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- A mutation tool the session can run on one suite, such as StrykerJS for JavaScript and TypeScript.
- A ledger in the repo, which the skill reads and each run adds a row to.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/mutation-testing/SKILL.md`. The entry's prompt reads it from there. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": the tool's commands, the file that defines the suites, the ledger, where a write-up goes, the longest a run may take, the default branch and the repo's own steps for a push.
- Start the ledger's list of clusters not yet run with the areas where a fault costs most, such as money, sign-in and security checks.
- A run takes an hour or more. Keep each suite to the test files that run its modules, since the tool runs all of them for every mutant.
- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there.
- Keep the prompt's last sentence. A run that raises no pull request signs off, and a run that raises one stays open to answer its review.

`docs/config-reference.md` lists every key a periodic takes.
