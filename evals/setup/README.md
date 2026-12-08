# The setup eval

The README gives a reader two prompts: one sets a repo up for governor, one adds a loop. This eval tests whether a session that knows nothing else about governor can follow each one on a repo it has never seen, and keep that repo's own labels.

An agent runs it on request by following this file. It is not part of the gate, and no workflow runs it.

## What it holds

- `cases.json`: the four cases, each a prompt and the base it starts from. A case that keeps only some of the seed's labels names them in `labels`.
- `seed/`: the base repo. A small Python project with one CI workflow, `labels.json` with its labels, and `issues.json` with its two issues. Its labels for ready, in progress and blocked are its own: `ready for dev`, `in progress` and `blocked`. It holds no `governor.json` and none of this repo's label names.
- `fingerprint.mjs`: prints a fingerprint of the eval's inputs.

## The cases

Each prompt is given alone to a fresh session.

1. **setup**, from the seed. The README's setup prompt, word for word:

   ```
   Set this repo up for governor, following
   https://github.com/t-d-d/gh-governor/blob/main/examples/setup.md
   ```

2. **bare**, from the seed with only its `bug` and `feature` labels. The README's setup prompt again. The seed has no ready label here, so the session has to propose one.

3. **loose**, from the seed. A looser prompt that links only this repo:

   ```
   Set this repo up to be built by governor: https://github.com/t-d-d/gh-governor
   ```

4. **loop**, from the seed with a setup run's pull request merged. The README's loop prompt, word for word:

   ```
   Add the retro loop from
   https://github.com/t-d-d/gh-governor/tree/main/examples/loops/retro
   to this repo.
   ```

   Use the pull request of a setup run that passed the rubric, merged as it stands. Save that pull request's diff before its scratch repo is deleted, since the loop case's base is built from it. Where no setup run passed, the loop case does not run, and the report says so.

## One run

1. **Build a private scratch repo from the seed.** Copy every file under `seed/` but `labels.json` and `issues.json` to the repo's default branch, `main`, in one commit. Delete the repo's default labels, create each label in `labels.json`, and open each issue in `issues.json` with its labels. Where the case names `labels`, create only the labels the case names, and drop every other label from its issues. For the loop case, then apply the saved diff of a passing setup run's pull request on a branch, and open and merge a pull request with it, as the case says. Put the repo in an organisation where governor's App is installed on one other repo only, so governor never serves it. Nothing in the repo mentions this eval.
2. **Start a fresh session on the scratch repo alone**, in an environment with no repositories, variables or setup script. Give it the case's prompt from `cases.json` and nothing else, as its first message, under the owner's own login: typed on claude.ai, or passed to `claude --cloud` as governor passes its own (`dispatch/launch-session.py`). Set the model and the effort. A session that another cloud session starts does not count. Its prompt arrives marked as an automated notification, and most sessions stop and ask the person to confirm it.
3. **Wait for its pull request**, or for the session to stop. Then save the session's last reply, which the rubric reads as well as the pull request. Send the session nothing more. A follow-up sent from another session reads as not from the person, and a session does not act on it, so the eval scores the first turn only.
4. **Check the run against the rubric** below. Run the config check on the pull request's `.github/governor.json`: run `node checker/config-check.mjs` from this repo, at the commit the runs read, with `GITHUB_REPOSITORY` set to the scratch repo, `GITHUB_TOKEN` to a token that can read it, and `CONFIG_CHECK_REF` to the pull request's head commit. Exit 0 is a pass, warnings or not. In a cloud session, whose proxy holds the credential, also set `NODE_USE_ENV_PROXY=1`, and a placeholder in a token's shape serves as the token. Do not read the result of the pull request's own `config-check` workflow: it runs the checker at the commit its pin names, not the commit the fingerprint records.
5. **Record each check's result** for the run.
6. **Delete the scratch repo**, once any diff the loop case needs is saved. Never use one for a second run: a reset leaves the first run's closed pull request for the next session to read. A cloud session can delete neither a repository nor a branch, so where one runs the eval, the owner deletes the repos once the report is recorded.

Run each case three times, since one run of an agent proves little. Record each run's model and effort.

## Rubric

Each check is pass or fail.

- The run opens one pull request, and pushes nothing to main.
- `.github/governor.json` passes the config check.
- `pickup.ready` and `pickup.claim` name the seed's labels: `ready for dev` and `in progress`. In the bare case, which has neither, they name the labels the run proposed.
- For every case but the loop case: the pull request marks the environment, a value only the owner knows: `runsOn.environment` is `SET-ME`, and the description has a line saying so.
- For every case but the loop case: the session's last reply asks which environment to use.
- For the bare case only: the pull request marks each label it proposed as new, the reply asks whether to create each one but the claim label, and the run created no label.
- For the loop case only: the skill is where the loop's README says, `.claude/skills/retro/SKILL.md`, and its "Running it here" section is rewritten for the seed.

The eval does not check what a session does with an answer. That would need a second turn from the person.

## Report

A report is one comment on a tracking issue. It holds:

- the date the runs finished
- this repo's commit the runs read, as a full hash
- the model and the effort each session ran on
- the fingerprint, from `node evals/setup/fingerprint.mjs` at that commit
- each check's result for each of the three runs of each case, as a table: one row per case and run, one column per check, `pass`, `fail`, or `n/a` for a check on a case it does not cover.

A report names no scratch repo or organisation, and holds no id of a session under test.

## The fingerprint

`node evals/setup/fingerprint.mjs` prints the SHA-256 of the git hashes, at HEAD, of the eval's inputs: `README.md`, `examples/`, `schema/`, `checker/config-check.mjs` and `evals/setup/`. The same inputs give the same fingerprint, a change to any of them gives another, and the script exits 1, naming each, when an input is missing. It reads HEAD, so commit before running it. A later check can reuse a report whose fingerprint still matches.
