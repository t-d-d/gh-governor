# What keeps a ticket from pickup
Relevance: What keeps a ticket out of pickup, or holds it: scripts/lib/{ready-work,dispatch-router}.mjs, dispatch/{ticket-verdict,pickup,launch-plan,waits,unblocked}.mjs
Decision: One module, dispatch/ticket-verdict.mjs, decides whether a ticket may start, and a ticket's own `Blocked until:` line always holds it.

Why: Pickup, the claim's second read and a blocker's close each decided a
ticket's readiness once, and they drifted: a ticket read ready on one path
and blocked on another, and a session started on work a person had held.

## Rules

- Every path that may start a ticket takes its verdict from
  `ticketVerdict` (dispatch/ticket-verdict.mjs): start, hold with why, or
  refuse with why. The selection, for the sweep, a ready label's fire and a
  blocker's close, asks it in two steps (`rowVerdict`, then `readVerdict`)
  so it reads GitHub only as far as its cap needs; the claim's second read
  asks it whole. `sayVerdict` posts the one refusal comment and logs.
- The verdict reads the label and line checks through `ticketStatus`
  (scripts/lib/ready-work.mjs), and no other file combines those checks.
  Two callers read one check alone: the PR review's test 1 reads
  `labelRow`, and wait end reads `isWaiting`, or `carryOf` for a line that
  waits for a label on the blockers.
- The checks are the claim label, `pickup.exclude`, the ticket's own
  `Blocked until:` line, an open blocker by its dependency summary, the
  failed-launch record, a label of a pickup `byLabel` entry whose
  environment does not resolve (served-repos.md), the author's
  association under `trust.task`, an
  open blocker by its `blocked_by` rows where it has no summary, a blocker
  that lacks the label a `Blocked until: blockers carry <label>` line waits
  for, and who added the ready labels under `trust.start`, in that order.
  That line holds a ticket while any blocker is open, closed as completed
  without the label, or left out of the `blocked_by` rows where the
  summary counts more, or where there is no summary and no rows. Its rows are read only for a ticket that
  nothing else holds, and a ticket with the line and no blocker is not
  held. A ticket's labels meet the repo's
  labels in any case, as GitHub matches labels.
- A ticket's own `Blocked until:` line holds it whatever the switches say,
  and a line governor cannot read holds it too and gets one comment. A line
  a person wrote is never silently ignored.
- The claim's second read (dispatch/launch-plan.mjs) also holds a ticket
  whose newest dispatch comment of governor's names a session that is not
  archived (`liveBuilder`, dispatch/held.mjs), since the claim label is the
  only other thing that says a builder holds it, and anyone who can write
  labels can take it off. It needs a comments read and a session read, which
  `ticketStatus` cannot make, so it is read at the claim, which every path
  that claims a ticket passes. A session the sessions API no longer has has
  ended. A read that fails starts nothing and never reads as ended. A
  dispatch comment that names no session holds nothing. No timer decides it.
- A launch that started nothing does not start its ticket again at once.
  Governor puts the ticket's failed-launch record in the state table before
  it puts back the labels the claim took off, and pickup skips the ticket
  while the record stands. A read of it that fails refuses the repo's pickup
  for the turn.

## Examples

- The verdict and its fitness tests: `fitness: one module decides whether a
  ticket may start (ticket-readiness.md)` in test/ticket-verdict.test.ts.
- The line: `isWaiting` in scripts/lib/ready-work.mjs; its comments in
  dispatch/waits.mjs.
- The failed-launch hold: `failedLaunchesOf` in dispatch/pickup.mjs.
- The live builder's hold: `liveBuilder` and its once-only comment in
  dispatch/held.mjs, read by `claim` in dispatch/launch-plan.mjs.

## Do not

- Do not decide whether a ticket may start anywhere but `ticketVerdict`, nor
  combine the readiness checks anywhere but `ticketStatus`: a second copy
  drifts, and a ticket reads ready on one path and held on another.
- Do not put a ticket's `Blocked until:` line behind a switch: a repo that
  turned the switch off would start work a person held.
- Do not hold a ticket on a dispatch comment's age: it holds tickets nobody
  is building. Read the session's own record.
- Do not put the ready labels back after a failed launch before the
  failed-launch record: the label's own fire would start the ticket again at
  once, and a broken environment would spend the login in a loop.

Judgment: that no new file combines the readiness checks for itself, no check sees: the verdict's tests hold what `ticketVerdict` answers, not who else reads a check.
History: Split out of the dispatcher repos file in #698, which kept only the rules that pass the admission test; that file's history, with every earlier decision, is in git. A ticket's own `Blocked until:` line holds it whatever the file says, and joins what keeps a ticket out of the selection, since #186, under PRD #185. A ticket whose launch started nothing is held from pickup for an hour by its failed-launch record since #391. Pickup's labels match a ticket's labels in any case since #465. A ready, unclaimed ticket whose newest dispatch comment names a session still live is held at the claim since #758. Every path that may start a ticket takes its verdict from dispatch/ticket-verdict.mjs since #720. The lint rule that refused a new caller of the checks, and the tests that held the paths together, went in #883, as #720 decided. A label of a pickup `byLabel` entry whose environment does not resolve holds the ticket since https://github.com/t-d-d/gh-governor/issues/1110. A `Blocked until: blockers carry <label>` line holds a ticket until every blocker carries the label since https://github.com/t-d-d/gh-governor/issues/1195, which the owner agreed to, reversing a non-goal of PRD #185.
