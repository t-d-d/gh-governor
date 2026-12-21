# Fetch a ticket

A skill a session runs first when it is given a ticket. It is not a loop: governor never starts it, and it has no entry in `.github/governor.json`.

The skill is in t-d-d/skills: [skills/fetch-ticket/SKILL.md](https://github.com/t-d-d/skills/blob/37058b6dc60ad934d1a74d0523e9a80d3a5afe9e/skills/fetch-ticket/SKILL.md).

## What it does

The session reads the ticket, its comments, its blockers, its parent and the issues the parent cites, and the written rules that bind the work. It stops, and says why in a comment, where the ticket is closed, held for a person, already has another session's pull request, or waits on an open blocker. Otherwise it states what the ticket delivers, its acceptance criteria, the rules that bind it, and any conflict, before it writes any code.

## When a session runs it

First, whenever a session is given an issue number. The session the [ticket workflow](../../loops/ticket-workflow/README.md) starts on a ready ticket is one. A person who hands a session a ticket starts another.

## What it needs

- The `gh` CLI, or another way for a session to read issues, their comments and their blocked-by links.
- A label that holds a ticket for a person. It is one of the labels `pickup.exclude` lists, which may list others, such as the parent's label.
- A line in a ticket's body that names its parent, where the repo files tickets under a parent.
- Written rules, and a way to list the ones that match a change. A repo with none drops step 6.

## Fitting it to a repo

- Copy the skill from the link above to `.claude/skills/fetch-ticket/SKILL.md`, and credit it to that link as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite its last section, "Running it here": how a session reaches GitHub, the hold label, the parent line and its label, and where the written rules live.
- In a repo with no written rules, take out step 6, the rules line under "Then state" and the "Written rules" line.
- Add this line to the repo's `CLAUDE.md`, so every session runs it:

  ```
  Given an issue number, run the `fetch-ticket` skill first.
  ```
