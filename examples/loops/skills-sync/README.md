# Skills sync

A loop that keeps the repo's copies of skills from other repos current, and sends a change made in a copy back to the repo it came from.

## What it does

Governor starts a session, and the session runs two procedures that already exist. This folder holds no skill of its own.

- **A copy of a skill from another repo** is updated by "Update a copy" in the [`vendor-skills`](https://github.com/t-d-d/skills/blob/main/skills/vendor-skills/SKILL.md) skill, which that skill's repo keeps. It also sends a change the repo made in a copy to the copy's upstream.
- **A copy of a governor example** is updated by ["Update a copy" in setup.md](../../setup.md#update-a-copy).

The copy's first credit says which: one that points into `examples/` in governor's repo is a governor example, and any other is left to `vendor-skills`. Both kinds go in one pull request. Where an open pull request from an earlier run already holds an update, the session leaves the copies it changes to it.

The session sends a change upstream only where the copy's first credit names a repo of the owner the prompt gives, and only where no issue or pull request there already carries it. It lists any other change for the owner. Where no copy changed and nothing needs sending, it raises no pull request and says so.

## When it runs

Every 7 days. `when` in `entry.json` sets this.

## What it needs

- `periodics` on, holding this entry under `periodics.sessions`.
- At least one copy: a `SKILL.md` under `.claude/skills/` whose front matter holds a `credits` block.

## Fitting it to a repo

- Put the entry under `periodics.sessions` in `.github/governor.json`. The key, `Skills sync`, names the session and governor's record of its runs.
- Put the repo's own upstream owner in place of `t-d-d` in the prompt. A run with nobody watching should file nothing on a repo whose owner does not review it.
- Where the repo's PR review holds `.claude/` for a person, as the [PR review](../pr-review/README.md) does, each run that finds a change costs the owner one merge.
- Keep the last sentence of the prompt, which tells the session to sign off.

`docs/config-reference.md` lists every key a periodic takes.
