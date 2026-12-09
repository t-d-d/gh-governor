---
name: pr-description
description: "Write or rewrite a pull request title and body that a reviewer can read in one screen. Use when raising or updating a pull request (pre-push step 5 points here), or when asked to tidy a description."
---

# Pull request description

## Who reads it

The owner, who merges, and anyone reading this public repo afterwards.
Neither reads the diff first. They want to know whether the change is
going the right way: is it more complicated than it needs to be, and has
it drifted from what the issue, the PRD or a decision record said. Nothing
already decided there is argued again here.

The body is also the record the next session reads to learn what the
system now is.

## Inputs

Fill it from the diff, the issue and the constraint files the change
touched. Do not fill it from memory of the session. Read the diff once
more before writing, and read the issue again from GitHub: an issue edited
after you picked it up changes what the pull request must meet.

For the step line, read what the issue is part of: the parent its body
names, its blockers, and the tickets it blocks
(`gh api repos/{owner}/{repo}/issues/<n>/dependencies/blocking`).

## Title

Imperative and specific. It says what changes, and for whom. "Refuse an
ask whose link is not https", not "Fix link validation".

## Body

Use `.github/pull_request_template.md`. Fill every section, strip the
comments, and add no sections. Aim for about 200 words before *Left for
later*. Every sentence must make sense to someone who has not opened the
diff.

**Outcome.** One sentence, two at most. Most readers skim, and this is
the sentence they keep, so it carries both halves: what is true after merge
that was not before, and what that buys. Keep the first sentence near 25
words, and a second one shorter. State the effect, not the diagnosis, and
leave how it works to *Adds / removes*. Where the change corrects a
behaviour, name the old behaviour and the new one.

What it buys is who gains, and what they no longer do, wait for or get
wrong. "Cleaner" and "more consistent" name no gain. A fixed fault is its
own gain, so do not say it twice. A change to tests, structure or tooling
needs the gain most: its effect alone reads as churn.

**Steps.** Where the ticket is one step of longer work, add a paragraph of
its own below that, two short sentences at most. It is a step when it has a
parent issue or a native blocked-by link, when an open ticket is blocked by
it, or when it finishes what an earlier ticket left for later. It names:

- which step this is, and the issue the work started from;
- the next step, and what is true once the last one merges;
- anything this step alone leaves worse until then.

A ticket that stands alone gets none.

**Adds / removes.** One line per thing the system gains or loses: a
module, a route, a tool field, a dependency, a permission, a stored item,
a test tier. Removals count. Then one net line: simpler or more complex,
and what the complexity buys. Never "nothing" when a new mechanism exists.

**Drift.** Only where the pull request departs from the issue's acceptance
criteria, the PRD, a decision record, or the obvious approach, and why. A
criterion met differently from its wording goes here, first. "Matches #N
as written" when there is none.

Found work done in this pull request goes here too: one line each,
saying what was done and why the pull request would be wrong or
incomplete without it. Found work that does not meet that test is an
issue of its own, not a line here.

**Closing keywords.** Only the `Closes #N` line at the top puts a closing
word next to an issue number. GitHub matches close, fix or resolve plus
`#N` anywhere in the body and reads no negation, so "does not fix #N"
closes it. Write "#N is not addressed here".

**Pages.** When the pull request adds or changes a file in `docs/pages/`,
link a preview of each such page under *Outcome*. Pages publishes only from
main, so the link renders the branch's file through raw.githack.com:
`https://raw.githack.com/t-d-d/gh-governor/<branch>/docs/pages/<page>.html`.

**Verification.** A table with one row per acceptance criterion of each
issue this closes. Every criterion gets a row, including ones nothing
answers yet. The rows come from the issue, never from what the session
chose to test.

`Green at` is one of:

- `merge`: a gate test answers it.
- `deploy`: the deploy's read-back (scripts/conformance.mjs) or the task's
  probe answers it.
- `by hand`: only the owner can check it, such as a session a real ticket
  starts, or an alarm email arriving. Say exactly what to do.
- an issue number: nothing answers it yet, and that issue owns it. The
  number appears again under *Left for later*.

Where the change corrects a behaviour, the row for it names the test and
says that it failed on the old behaviour. The review sees no diff, and
reads that to tell a correction from a new feature.

A dash is not a value. Below the table, say what was not checked and why,
one line each.

**Left for later.** One line per issue filed, with its number and why it
waits. "None" when there is nothing.

## Not in the body

- The story of the work. No "failing test first" or "the review found". A
  Verification row saying its test failed on the old behaviour is a fact
  about the change, not the story.
- Test counts, line numbers, commit hashes. A number goes in only when it
  changes what the reader decides.
- A file list. The diff has it.
- A defence of a choice nobody would question.
- A restatement of the PRD or a decision record. Link it, or say where
  this departs from it.

Run the `unslop` skill over the result.

## Self-check

1. Could a reader who has not opened the diff say in one sentence what
   this adds to the system and what it costs?
2. Does the first sentence of *Outcome*, read alone, say what changed and
   why it is worth merging? Where this is a step, does the next line say
   what follows it?
3. Is the first sentence of *Drift* the thing most likely to make the
   owner stop the merge?
4. Does every acceptance criterion appear in the table, and does every
   row that is not green at merge say who checks it or which issue owns it?

## Example

An illustration of the shape, not a real pull request.

> Closes #12
>
> ## Outcome
> A served repo can write its own sign-off ask, so the ask fits how its
> sessions end their work. Until now every repo got the default.
>
> ## Adds / removes
> - Adds the `signOff` prompt key to the config file's schema.
> - Net: one more prompt key. No new switch, table record or grant.
>
> ## Drift
> Matches #12 as written.
>
> ## Verification
> | Acceptance criterion | Answered by | Green at |
> |---|---|---|
> | A file's `signOff` replaces the default ask | `test/dispatch-deliveries.test.ts` | merge |
> | A file without it gets the default | `test/dispatch-deliveries.test.ts` | merge |
> | An unknown prompt key fails the schema | `test/dispatch-repos.test.ts` | merge |
> | A session in a served repo hears the repo's ask | The owner comments on a served repo's PR and reads the message its session gets | by hand |
>
> ## Left for later
> None.

A step's *Outcome*, from a pull request that changes only tests:

> ## Outcome
> The turn tests use the turn's own deps shape, so a deps change no
> longer needs a helper kept in step.
>
> This is step 2 of 3 from #40. After #42, a misplaced fake fails the
> types in every turn test, and until then one passes unnoticed in four
> files.
