# Module review

A loop that reads one high-risk module whole and opens one pull request with the fixes.

## What it does

Governor starts a session, and the session follows the skill. It picks the module reviewed longest ago, reads every file of it as it stands on the default branch, and runs a code review over those files. It fixes what is worth fixing, test first, files an issue for what is not this pull request's work, and records a module that needed no pull request so the next run picks another.

A review of merges reads each week's changes. This one finds what no single change shows: two paths that should agree and do not, and a written rule the code no longer holds.

## When it runs

Every 7 days. `when` in `entry.json` sets this.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- A list of the repo's high-risk modules, which the skill holds.
- One issue to record the reviews that open no pull request.
- A way to review paths, such as Claude Code's `/code-review`.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/module-review/SKILL.md`. The entry's prompt reads it from there. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": the modules and their paths, the record issue's number, the default branch, where the written rules are, and the repo's own steps for a push.
- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there.
- The session pushes and raises a pull request with nobody asked. Where the repo's review may merge, check that the paths a module covers are ones you let it merge.
- Keep the prompt's last sentence. A run that raises no pull request signs off, and a run that raises one stays open to answer its review.

`docs/config-reference.md` lists every key a periodic takes.
