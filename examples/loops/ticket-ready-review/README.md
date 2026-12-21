# Ticket ready review

A loop that reads each new ticket against one question: can an agent build this alone, with nobody reading it first. It labels the ticket ready, needing an edit, or waiting for a person.

## What it does

Governor runs an issue review named `mode` on each ticket: one model call, with no tools, that reads the ticket against `prompt.md`'s checklist and concludes `success`, `failure` or `neutral`. Governor writes the labels in code and posts the review's comment.

- **`success` adds `mode: afk`**, the ready label, so pickup starts a session on it.
- **`failure` adds `mode: needs edit`.** The filer can close the gap by editing the ticket.
- **`neutral` adds `mode: needs a person`.** The ticket is clear but not obvious.

A `success` readies a ticket that nobody has read. So a repo starts with a strict checklist, as `prompt.md` is, and loosens it once it trusts what passes.

## When it runs

When a ticket is opened or reopened, and again each time a person edits its body, so an edit that answers a `failure` starts the review over. A ticket carrying a label in `when.exclude` is not reviewed. Once that label comes off, the review reads it, unless it already read the ticket's body as it stands.

## What it needs

- `issueReviews` on in `.github/governor.json`, which holds this entry. The entry sets `"enabled": true`, since the starter kit's files keep issue reviews off.
- `pickup` on, with `mode: afk` as `pickup.ready`, so a `success` starts a build.
- Loop: [ticket-workflow](../ticket-workflow/README.md), for the roles its labels play.

## Fitting it to a repo

- Copy `prompt.md` to `.github/issue-review/mode.md`, the path the entry's `prompt.file` reads. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the prompt's last section, "Running it here": what only the owner can do, and where the repo keeps its rules.
- Use the ticket workflow's labels. The `success` label is `pickup.ready`, and the `neutral` label goes in `pickup.exclude`, as `docs/config-reference.md` advises. The claim label, the kinds never built whole and every hold label go in `when.exclude`, so the review leaves a held ticket alone.
- Every label a conclusion adds starts with the review's name and a colon, so a review named `mode` may add `mode: afk`. Rename the review and its labels together.
- Governor counts a ready label only from someone the repo's `trust.start` lets in, or from its own App, as this review's is.

`docs/config-reference.md` lists every key an issue review takes.
