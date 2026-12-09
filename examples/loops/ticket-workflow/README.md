# Ticket workflow

How tickets move from filed to built. Governor reads a repo's labels by the role each plays, so a repo keeps its own labels and names them in `.github/governor.json`.

## What governor needs from a repo

- **Tickets move by labels.** Governor reads a ticket's labels and no Projects field, board column or status.
- **An order between tickets is a native blocked-by link.** Governor starts no ticket while one it is blocked by is open, and starts it when the last one closes. The link is the only record: a ticket's body carries no `Blocked by:` line, since governor reads none and a line can disagree with the links.

## The roles

| Role | Set by | Read by | The kit's label |
|---|---|---|---|
| Kind of ticket | the filer | an issue review's `byLabel`, and `pickup.exclude` for a kind never built whole | `type: bug`, `type: enhancement`, `type: prd` |
| Ready: an agent may build it alone | a person, or an issue review that passes | `pickup.ready` | `mode: afk` |
| Claimed | governor | `pickup.claim` | `claimed` |
| Held for a person | a person, or an issue review | `pickup.exclude` | `mode: human` |
| Waiting for a date | the filer, with a `Blocked until:` line | `waits.label` | none |
| Order between tickets | the filer | pickup, from the native blocked-by link | no label |

A ticket is picked up when it carries every `pickup.ready` label, does not carry the claim label or any `pickup.exclude` label, has no open blocker, was opened by someone in `trust.task`, and its body's first non-empty line holds no `Blocked until:` date still to come and no such line governor cannot read. A ready label counts only where someone in `trust.start` added it last, or governor's App did, as an issue review that passes does.

## What it does

`entry.json` holds the `pickup` and `waits` keys, with the starter kit's labels as the worked case. Governor claims a ready ticket and starts a session on it, and the session builds it through to a pull request. `exclude` keeps a PRD, which is never built whole, and a ticket held for a person out of pickup. `waits` tells every session how to make a ticket wait for a date.

The session a ready ticket starts should gather the ticket's context first. The [fetch-ticket skill](../../skills/fetch-ticket/README.md) does that.

## Fitting it to a repo

- Map each role to the label the repo already uses, and write it into the key that reads it. A repo with no label for a role leaves the key out, except the two pickup needs: `ready` and `claim`.
- Put every hold label in `pickup.exclude`, or a blocker's close starts a session on a ticket a person held.
- Add `waits.label` to name a label that lists the waiting tickets. The date in the `Blocked until:` line holds a ticket either way.
- Where an issue review sets the ready or hold labels, its conclusions' labels start with the review's name, so a review named `mode` may add `mode: afk`.

`docs/config-reference.md` wins where this differs from it.
