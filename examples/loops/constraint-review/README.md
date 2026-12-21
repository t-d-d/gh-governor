# Constraint review

A loop that reads a repo's architectural rules as one set, for rules that disagree.

## What it does

Governor starts a session, and the session follows the skill. It groups the constraint files by subject and gives each group to a fresh reader, which looks for a fact stated two ways, a pointer to a rule that is not there, and decisions that no longer fit together. The session corrects plain errors in the text in one pull request. Where two rules cannot both hold, it files an issue for a person and settles nothing itself.

A session about to edit code reads only the rules its task matches, so nobody else reads the set whole. A run that finds no constraint file changed since the last one, and a full read in the last six weeks, records a skip and stops.

## When it runs

Every 7 days. `when` in `entry.json` sets this.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- Constraint files: one rule to a file, each with a line that says which tasks it binds, its decision and its reason. [This repo's](../../../docs/constraints/README.md) are one such format.
- One issue to record each run on.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/constraint-review/SKILL.md`. The entry's prompt reads it from there. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": the constraint directory, its conventions file, the lines that hold a file's task match, decision and reason, the other files that restate rules, and the record issue's number.
- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there.
- Its pull request changes constraint files. Keep those on the repo's human-only paths, so a person merges it.
- Keep the prompt's last sentence. A run that raises no pull request signs off, and a run that raises one stays open to answer its review.

`docs/config-reference.md` lists every key a periodic takes.
