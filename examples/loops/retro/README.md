# Retro

A loop that reads the week's session transcripts, files a ticket for each defect, and proposes changes to the factory itself.

## What it does

Governor starts a session, and the session follows the skill. It reads the transcript of every session since its last run, reduces each to its signals, and has a fresh reader write a short digest of each: where the user corrected the agent, what failed, and what would have prevented it.

- **A defect becomes a ready ticket in the same run.** A broken script, hook or check is reproduced first, then filed for another session to build.
- **A proposed change to the instructions, the skills or the checks goes on a ledger**, one issue a person reviews. Most proposals wait to be seen in a second week first, since many causes seen once do not come back.

The retro opens no pull request. A person accepts a proposal on the ledger, and it becomes a ticket.

## When it runs

Every 7 days. `when` in `entry.json` sets this.

## What it needs

- `periodics` on in `.github/governor.json`, which holds this entry under `periodics.sessions`.
- Session transcripts in a drop box. The [session-logs plugin](https://github.com/t-d-d/claude-plugins/tree/main/plugins/session-logs) ships them, and its README says how to deploy the drop box.
- Access to the drop box from the session governor starts: to list and read the transcripts, and to write the digests back.
- A reducer: a script that turns one transcript into a small signals file. This folder ships none. The skill's step 2 lists what it extracts, and a session can write one from that list, with tests.
- One issue for the ledger.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/retro/SKILL.md`. The entry's prompt reads it from there. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": the drop box and how the session reads it, the reducer's command, the ledger's number, the labels a defect's ticket carries, and where the repo keeps its hooks, checks and rules.
- Put the entry under `periodics.sessions` in `.github/governor.json`, beside any loops already there.
- The retro readies its own defect tickets. Governor counts a ready label only from someone the repo's `trust.start` lets in, so check that the session's account is one of them.
- A transcript can hold anything a session read. Keep the drop box private, and keep the skill's rule that nothing is quoted from one. The ledger names each repo the sessions ran in, so keep it in a private repo where any of those is private.
- Keep the prompt's last sentence, which tells the session to sign off.

`docs/config-reference.md` lists every key a periodic takes.
