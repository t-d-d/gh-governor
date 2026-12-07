---
name: fetch-ticket
description: "Gather everything needed to work on a GitHub issue: its body, labels, blockers, the PRD issue and the issues it points to, and the constraint files that bind it. Run first whenever given an issue number."
argument-hint: "<issue-number>"
allowed-tools: Bash(awk 'NR == 1 && /^---$/ { front = 1; next } front && /^---$/ { front = 0; next } front { next } /^## Running it here$/ { exit } { print }' examples/skills/fetch-ticket/SKILL.md)
---

The issue to fetch is $ARGUMENTS.

!`awk 'NR == 1 && /^---$/ { front = 1; next } front && /^---$/ { front = 0; next } front { next } /^## Running it here$/ { exit } { print }' examples/skills/fetch-ticket/SKILL.md`

The block above is the skill, from `examples/skills/fetch-ticket/SKILL.md`.
If it shows no numbered steps, the command did not run, or the file is
missing. Run it yourself from the repo root, or read that file, skipping
its front matter and its "Running it here", and follow its steps.

## Running it here

- **GitHub:** read the `github-tooling` skill first if you have not used
  GitHub this session.
- **Hold label:** `mode: human`.
- **Parent:** the `Parent PRD: #N` line names it, an issue labelled
  `type: prd`.
- **Written rules:** run the `constraints` skill, which lists the files in
  `docs/constraints/` that match the work.
