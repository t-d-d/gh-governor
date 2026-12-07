---
name: ticket-verify
description: "Resolve closed tickets to verified: read each closing pull request's verification table, confirm the checks it names are green on what deployed, and file a ticket for anything still unanswered. Run by governor's `Ticket verify` periodic or by hand; it writes labels, comments and issues."
disable-model-invocation: true
---

# Ticket verify

Read § Running it here first: it names, for this repo, what the steps below describe by purpose.

This loop reconciles closed tickets. It does not do the verifying. The build, the merge gate and the deploy answered most acceptance criteria before it runs, so the only question is what is left.

It is one session with no subagents. It files tickets and never starts a session on one.

## 1. Select

Read the tracking issue first. Its last comment dates the previous run and gives that run's counts.

1. Take the closed tickets in the queue: built, and not yet marked verified.
2. Drop a kind that is never built whole, such as a PRD. Its children are verified, not it.
3. Drop any closed with no merged pull request: nothing was built. Drop any whose closing pull request merged before the start date. Compare the pull request's merge time, not the ticket's close time.
4. Drop any whose merge has not deployed yet. A failed or pending deploy leaves the ticket queued.
5. Work oldest first.

The start date does not roll. A pull request merged before the repo's descriptions carried a verification table has no table, so every one of its criteria would read as unanswered. Never widen the date to sweep history. Never narrow it to a rolling window, which would drop unverified tickets out of the queue and hide what this loop exists to find.

## 2. Resolve

For each ticket, read its acceptance criteria, then its closing pull request's verification table and its note on where it departed from the ticket. The closing pull request is the merged one whose closing line names the ticket. Where more than one merged pull request names it, say so in the report and leave the ticket queued.

1. Check the table's rows against the ticket's criteria. A criterion with no row is unanswered. Read the departures before judging a mismatch: a criterion met differently from its wording is recorded there, and that is an answer.
2. Resolve each row against live state. The table says where each criterion goes green, and § Running it here says what proves each value.
   - A row that names a gate test is green when the checks on the merge commit are green. Where a row names something no check runs, such as a reading of the diff, the merge is the answer. Do not hold a ticket waiting for a check nobody wrote.
   - A row that names a later check is green when that check has run green on a deploy that carried the merge. A skipped job answers nothing.
   - A row that names another ticket is green when that ticket is closed.
   - A row left for a person is unanswered until a person records the result on the ticket.
3. Where there is no table at all, every criterion is unanswered. Do not rebuild one from the diff.
4. A row that resolves red is a bug, not a gap. File it as a bug, write the bug's number on that row in the verification comment, and leave the ticket queued. File no second bug for a row whose bug is still open.
5. Write the ticket's verification comment, one for each ticket, edited in place and found by its marker. Write it after § 3 has filed anything missing, so an outstanding row carries the number of the ticket that now owns it.
6. When every criterion is green, add the verified label.

The pull request's table stays the authority on what the criteria are. The comment holds only where each one stands, so a lost comment costs a second check and never a wrong label.

```markdown
<!-- ticket-verify -->
**Verification**, <date>.

| Acceptance criterion | Answered by | State |
|---|---|---|
| <criterion> | `test/foo.test.ts` | green at merge `abc1234` |
| <criterion> | the deploy's check | green on the deploy of <date> |
| <criterion> | <the ticket that owns it> | open |

<One line: verified, or which criteria are outstanding.>
```

## 3. File, do not start

A criterion with no answer is a ticket that should have been filed when the pull request left it. File it now. That ticket and the verified label are this loop's whole output.

For each unanswered criterion, or each group of them on one ticket:

- The title names what is unverified, not what is broken.
- The body holds the criterion word for word, the ticket it came from, what is already checked nearby, and where you would put the check. That last is advice the builder may overturn.
- Where the check is a person's, the ticket says who runs it and what to do, and is not a ticket to build.
- Set no ready label. Whether a person is needed is for whoever readies tickets, and a loop that readies its own tickets is how a check nobody can run gets started.
- Link it as blocked by the ticket it came from, never the reverse. That ticket is closed, so the link holds nothing back, and it hands the builder the context.

Leave the parent in the queue. It comes back on every run and is marked verified once every criterion is green.

Never write the check here, and never start a session.

## 4. Report

Add one comment to the tracking issue: how many tickets were marked verified, how many tickets were filed, and the age of the oldest ticket still in the queue. Past the age limit, name what is stuck and why.

That age is the health of the scheme. Once it grows without bound the label stops meaning anything, and nobody reads the queue.

If a ticket cannot be resolved for a reason this file does not cover, say so in the report and leave it queued. Never stamp to clear a backlog.

## Running it here

Replace each line with this repo's own.

- **The queue:** closed tickets that carry the claim label, `claimed`, and not the verified label. **Verified label:** `verified`.
- **Never built whole:** `type: prd`.
- **Start date:** the merge time of the pull request that brought the verification table into the repo's pull request template: `<date and time>`.
- **Deployed:** the ticket carries the `deployed: <target>` label of the target the later checks run against, which governor adds when `deployMessages.deployedLabels` is on. A repo without it names how a merge is known to be live, such as a tag the deploy moves.
- **The table:** the one under the `Verification` heading of the pull request template, which the PR review reads too. Its `Green at` column says where a criterion goes green. List each value that column takes here, with what proves it: the gate, the deploy's own check, a scheduled test run, a person.
- **Departures:** the section of the description that records them, such as *Drift*.
- **A filed ticket:** the repo's label for a missing check, its label for a bug, and how a blocked-by link is made.
- **Tracking issue:** an issue opened once and then closed: `<its number>`. **Age limit:** 14 days.
