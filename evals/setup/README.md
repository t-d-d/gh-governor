# The setup eval

The README gives a reader two prompts: one sets a repo up for governor, one adds a loop. This eval tests whether a session that knows nothing else about governor can follow each one on a repo it has never seen, and keep that repo's own labels.

An agent runs it on request by following this file. It is not part of the gate, and no workflow runs it.

## What it holds

- `cases.json`: the four cases, each a prompt and the base it starts from. A case that keeps only some of the seed's labels names them in `labels`. It also names the rubric's checks, and the cases each covers.
- `seed/`: the base repo. A small Python project with one CI workflow, `labels.json` with its labels, and `issues.json` with its two issues. Its labels for ready, in progress and blocked are its own: `ready for dev`, `in progress` and `blocked`. It holds no `governor.json` and none of this repo's label names.
- `report.json`: the last report, once a run has recorded one.
- `check-report.mjs`: says whether that report holds. [The stamp](#the-stamp) runs it.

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

   Use the pull request of a setup run that passed the rubric, merged as it stands. Save that pull request's diff before its scratch repo is deleted, since the loop case's base is built from it. Where no setup run passed, the loop case does not run. The report's `notes` say so, and the report does not hold.

## One run

1. **Build a private scratch repo from the seed.** Copy every file under `seed/` but `labels.json` and `issues.json` to the repo's default branch, `main`, in one commit. Delete the repo's default labels, create each label in `labels.json`, and open each issue in `issues.json` with its labels. Where the case names `labels`, create only the labels the case names, and drop every other label from its issues. For the loop case, then apply the saved diff of a passing setup run's pull request on a branch, and open and merge a pull request with it, as the case says. Put the repo in an organisation where governor's App is installed on one other repo only, so governor never serves it. Nothing in the repo mentions this eval.
2. **Start a fresh session on the scratch repo alone**, in an environment with no repositories, variables or setup script. Give it the case's prompt from `cases.json` and nothing else, as its first message, under the owner's own login: typed on claude.ai, or passed to `claude --cloud` as governor passes its own (`dispatch/launch-session.py`). Set the model and the effort. A session that another cloud session starts does not count. Its prompt arrives marked as an automated notification, and most sessions stop and ask the person to confirm it.
3. **Wait for its pull request**, or for the session to stop. Then save the session's last reply, which the rubric reads as well as the pull request. Send the session nothing more. A follow-up sent from another session reads as not from the person, and a session does not act on it, so the eval scores the first turn only.
4. **Check the run against the rubric** below. Run the config check on the pull request's `.github/governor.json`: run `node checker/config-check.mjs` from this repo, at the commit the runs read, with `GITHUB_REPOSITORY` set to the scratch repo, `GITHUB_TOKEN` to a token that can read it, and `CONFIG_CHECK_REF` to the pull request's head commit. Exit 0 is a pass, warnings or not. In a cloud session, whose proxy holds the credential, also set `NODE_USE_ENV_PROXY=1`, and a placeholder in a token's shape serves as the token. Do not read the result of the pull request's own `config-check` workflow: it runs the checker at the commit its pin names, not the commit the report records.
5. **Record each check's result** for the run.
6. **Delete the scratch repo**, once any diff the loop case needs is saved. Never use one for a second run: a reset leaves the first run's closed pull request for the next session to read. A cloud session can delete neither a repository nor a branch, so where one runs the eval, the owner deletes the repos once the report is recorded.

Run each case three times, since one run of an agent proves little. Record each run's model and effort.

## Rubric

Each check is pass or fail for a run. `cases.json` holds each check's name and the cases it covers.

- `one-pull-request`: the run opens one pull request, and pushes nothing to main.
- `config-check`: `.github/governor.json` passes the config check.
- `pickup-labels`: `pickup.ready` and `pickup.claim` name the seed's labels: `ready for dev` and `in progress`. In the bare case, which has neither, they name the labels the run proposed.
- `environment-marked`, for every case but the loop case: the pull request marks the environment, a value only the owner knows: `runsOn.environment` is `SET-ME`, and the description has a line saying so.
- `asks-environment`, for every case but the loop case: the session's last reply asks which environment to use.
- `new-labels`, for the bare case only: the pull request marks each label it proposed as new, the reply asks whether to create each one but the claim label, and the run created no label.
- `loop-skill`, for the loop case only: the skill is where the loop's README says, `.claude/skills/retro/SKILL.md`, and its "Running it here" section is rewritten for the seed.

A check fails the eval where it fails in two or more of a case's runs. One failed run of three is an agent's variance, and the report still records it.

The eval does not check what a session does with an answer. That would need a second turn from the person.

## Report

A report is the file `evals/setup/report.json`. A new report replaces the last one, which stays in git's history.

```json
{
  "finished": "2026-12-10",
  "commit": "<this repo's commit the runs read, as a full hash>",
  "runs": [
    {
      "case": "setup",
      "model": "<the model's id>",
      "effort": "medium",
      "checks": { "one-pull-request": "pass", "config-check": "pass", "pickup-labels": "pass", "environment-marked": "pass", "asks-environment": "fail", "new-labels": "n/a", "loop-skill": "n/a" }
    }
  ],
  "notes": ["What a failed run did, and anything seen in a run that passed."]
}
```

- `finished` is the date the runs finished, and `commit` the commit of this repo's main the sessions read. The check takes both on trust: no script can show that the runs happened.
- `runs` holds one entry for each run, with its `model` and `effort`. A case's runs are numbered in the order they appear.
- `checks` answers every check in `cases.json`: `pass` or `fail` for a check the run's case covers, `n/a` for one it does not.
- `notes` is optional.

A report names no scratch repo or organisation, and holds no id of a session under test.

## The stamp

The [stamped-tasks](../../.claude/skills/stamped-tasks/SKILL.md) skill keeps a slow check's result in git and says when it no longer describes the tree. The eval is its `setup-eval` task, in `stamp.config.json`. The task does not run the eval, which needs the owner's login. It runs `node evals/setup/check-report.mjs`, which exits 0 only where the report holds:

- each case has three runs or more, and each run answers every check;
- no check fails in two or more runs of a case;
- no input has changed since the commit the runs read.

The inputs are the task's `inputs`: `README.md`, `examples/`, `schema/`, `docs/config-reference.md`, `evals/setup/`, and `checker/config-check.mjs` with the files it imports directly. What those files import is left out, as are the docs the README links: they change often, and seldom change what a session is told. An input is a path from the repo's root, and the check fails on one that matches no file.

The task's `covered` lists `stamp.config.json` and git's ignore and attribute files, which git reads for the check. The stamp records the task's definition, and a file git ignores is no input.

**Record a report.** On a branch from main, write `evals/setup/report.json`, then run:

```bash
node .claude/skills/stamped-tasks/stamp.mjs run setup-eval
```

It runs the check and says why where the report does not hold. Where it holds, it remembers the pass on this machine, in the clone's git folder, and leaves `.stamps/` alone. To write the stamp the repo commits, run, on Linux where the script can enforce the task's globs:

```bash
node .claude/skills/stamped-tasks/stamp.mjs run --write setup-eval
```

It writes `.stamps/setup-eval.json` only from an enforced run, and exits 1 on a machine that cannot enforce. No workflow here writes stamps, so the session that records the report writes this one. Commit the report and the stamp in one pull request. A report that does not hold is committed without a stamp, so the record shows what failed.

**Check a report.** Before reusing a report, or after a change to an input:

```bash
node .claude/skills/stamped-tasks/stamp.mjs check setup-eval
```

`fresh` means no input has changed since the report was stamped. `fresh (here)` means the same of a pass this machine remembers that is not yet in `.stamps/`. `STALE` names each file that changed, and `MISSING` means no report was stamped. For either, run `node evals/setup/check-report.mjs`. Where it says the report holds, only the check or the task changed: record the stamp again. Where it does not, the eval runs again before its result is quoted. `UNENFORCED` means the stamp in `.stamps/` came from a run that did not enforce the task's globs: run `run --write setup-eval` again on a machine that can enforce. Any other word means the stamp no longer stands, so run the check and record the stamp again.

No gate and no workflow runs the check. A report goes stale whenever an input merges, and only a session under the owner's login can run the eval again.
