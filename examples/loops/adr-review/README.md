# ADR review

A loop that reads each ADR, an architecture decision record: a ticket that proposes a change to the repo's written rules. It accepts the ADR, sends it back, or leaves it for a person.

## What it does

Governor runs an issue review named `adr` on each ticket labelled `type: adr`: one model call, with no tools, that reads the ticket against the checklist in `SKILL.md` and concludes `success`, `failure` or `neutral`. Governor writes the labels in code and posts the review's comment.

- **`success` adds `adr: accepted`.** Every section meets its bar, and the decision is not one a person makes.
- **`failure` adds `adr: needs edit`.** A section is missing or thin, and the filer can close the gap.
- **`neutral` adds `adr: needs a person`.** The ADR is complete, and it spends money, changes what a user sees, loosens a guard, reverses an earlier decision, or has close alternatives.

The ticket ready review asks whether an agent can build a ticket alone. This one asks whether a rule should change. A pass decides a rule with nobody reading it, so start with a long list of what a person decides, and shorten it once you trust what passes.

## When it runs

When an ADR is opened or reopened, and again each time a person edits its body. An edit after a pass starts the review over, and any answer but a pass takes the accepted label off.

A person accepts an ADR the review left for them by adding the accepted label by hand.

## What it needs

- `issueReviews` on in `.github/governor.json`, which holds this entry. The entry sets `"enabled": true`, since the starter kit's files keep issue reviews off.
- Written rules in files, one rule to a file, and a label that marks an ADR. The entry uses `type: adr`.
- Loop: [constraint-review](../constraint-review/README.md), for the rule files' format. Where two rules disagree it files a question for a person, and the answer to one is an ADR.
- Loop: [pr-review](../pr-review/README.md), which holds the pull request that lands an accepted ADR.
- Loop: [ticket-workflow](../ticket-workflow/README.md), for the ready and claim labels.

## Fitting it to a repo

- Copy `SKILL.md` to `.claude/skills/adr-review/SKILL.md`, the path the entry's `prompt.file` reads. Keep that path on the PR review's `humanOnly` list, so no unread pull request loosens the checklist. Credit the copy as ["Credit a copy" in setup.md](../../setup.md#credit-a-copy) says.
- Rewrite the skill's last section, "Running it here": where the rules are, what marks an ADR, how its change lands, and what a person decides in this repo.
- **Make an accepted ADR ready.** Every label a conclusion adds starts with the review's name and a colon. A repo with no other issue review names this one after its ready label's prefix, so a `success` adds the ready label itself. A repo that also runs the ticket ready review keeps the name `adr`, adds `type: adr` to that review's `when.exclude`, and has a person ready each accepted ADR.
- **Let the pull request change the rule.** In `prReview`, `quote` names the rule files and `decides` holds `type: adr`. The pull request that closes an accepted ADR gives the ADR's body a first line, `Constraint now lives at <path>`, and the review then lets that file's change pass. A rule file the pull request adds, removes or renames still waits for a person. Add `{ "labels": ["type: adr"], "unless": ["adr: accepted"] }` to `prReview.tickets.forbid`, so no pull request closes an ADR nobody accepted. The `unless` holds whichever label a pass adds here, and the claim label too where `pickup.claimRemoves` takes that label off.
- Point whoever writes an ADR at the skill's sections, from the issue template or `CLAUDE.md`. The review judges the ticket's text alone.
- Put the claim label in `when.exclude`, as the entry does, so an ADR a session is landing is left alone.

`docs/config-reference.md` lists every key an issue review and the PR review take.
