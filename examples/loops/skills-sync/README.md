# Skills sync

A loop that keeps the repo's copies of skills and prompts current, and sends a change made in a copy back to the repo it came from.

## What it does

Governor starts a session, and the session runs two procedures that already exist, in this order. This folder holds no skill of its own.

1. **A copy of a governor example**, one whose first credit points into `examples/` in governor's repo, is updated by ["Update a copy" in setup.md](../../setup.md#update-a-copy). That procedure also puts a comment line above the copy's `credits:` that names it as the copy's owner.
2. **Every other copy** is updated by "Update a copy" in the [`vendor-skills`](https://github.com/t-d-d/skills/blob/main/skills/vendor-skills/SKILL.md) skill, which that skill's repo keeps. The skill leaves a copy whose comment line names another procedure, so it skips the governor copies the first step marked. It also sends a change the repo made in a copy to the copy's upstream.

Both kinds go in one pull request. Where a pull request from an earlier run is still open, the session raises no second one, and handles it as the skill's last step says.

The session sends a change upstream only where the copy's first credit names a repo of the owner the prompt gives, and only where no issue or pull request there already carries it. It lists any other change in its pull request or, where it raises none, in an issue in this repo for the owner. Where no copy changed and nothing needs sending, it raises no pull request and says so.

## When it runs

Every 7 days. `when` in `entry.json` sets this.

## What it needs

- `periodics` on, holding this entry under `periodics.sessions`.
- At least one copy: a `SKILL.md` under `.claude/skills/`, or a prompt file copied from a governor example, whose front matter holds a `credits` block.

## Fitting it to a repo

- Put the entry under `periodics.sessions` in `.github/governor.json`. The key, `Skills sync`, names the session and governor's record of its runs.
- In the prompt's words "its first credit is a `t-d-d` repo", put the repo's own upstream owner in place of `t-d-d`. A run with nobody watching should file nothing on a repo whose owner does not review it. Leave the two links as they are: they point at the procedures.
- The repo needs no copy of `vendor-skills`. A session that lacks it reads it from the link in the prompt.
- Where the repo's PR review holds `.claude/` for a person, as the [PR review](../pr-review/README.md) does, each run that finds a change costs the owner one merge.
- Keep the last sentence of the prompt, which tells the session to sign off.

`docs/config-reference.md` lists every key a periodic takes.
