---
name: retro
description: "Run the retrospective over recent Claude Code sessions: read their transcripts from the session-logs drop box, distil each into a digest, file a ticket for each defect, and put every other proposed change to the instructions, skills, hooks and checks on a ledger for a person. Run by governor's `Retro` periodic, or when asked for a retro or to review the ledger."
---

# Retro

Read § Running it here first: it names, for this repo, what the steps below describe by purpose.

The inner loop is one session: a task, a pull request, a review. This is the outer loop: what the last week of sessions says about the workflow, meaning the instructions, the skills, the hooks and the permissions, and what to change.

Its input is the session-logs drop box. The session-logs plugin ships every session's transcript there after each turn, from every repo the operator works in. So this is the operator's retro across all of them. It reads every session, and every proposal names the repo whose files it changes.

## What good looks like

Two outputs, and no weekly issue.

- **A defect becomes its own ticket** in the run that finds it, ready for another session to build. Nobody decides it first.
- **Everything else goes on the ledger**: one issue, closed, unlabelled and never reopened. It is what the retro remembers between runs, and the list the operator reviews each week.

A person can act on the ledger in ten minutes: a handful of proposals, each a concrete edit to a named file, each with its sessions per window. It is not a summary of what happened, and it holds no praise. If the week was clean, say so in a two-line comment on the ledger and stop. An empty retro is a valid retro.

## 1. Sync the window

The window runs from the last run to now, or over the seven days ending today on a first run. The caller may give another.

Copy the window's transcripts from the drop box into the session's scratch space, never into the repo. The plugin's README gives the key layout: one prefix for each writer, and one for each day under it. The day is the one the session started on, so take a transcript by when it was last written, not by its day: a session that began before the window and ran on into it belongs to the window. Read only the prefixes of writers you know. Name an unknown one in the ledger comment and leave it unread.

For each transcript, record its ETag and the repo it came from, which is the upload's `repo` metadata. A transcript whose metadata cannot be read is still digested, with no ETag.

Skip a session that an earlier run digested, where the digest's `source-etag` line equals the transcript's ETag. A session that has moved on since is digested again. Keep its earlier digest: in step 4 it counts in this window only for what the earlier digest does not hold.

## 2. Reduce

Never hand a raw transcript to a model. One can be megabytes. Run the reducer over each, which writes a signals file of a few KB:

- the typed user prompts, in order;
- tool failures, with what was asked;
- permission denials and hook feedback;
- the skills invoked and the mix of tool calls;
- the model and effort of each reply, where more than one model means a fallback or a switch;
- the branch and the duration;
- the session's own `Lesson:` lines, where the repo's sessions write them;
- how the session started and its permission mode.

A transcript the reducer cannot read is skipped and named, and the rest go on.

Split on how a session started before you compare sessions. An unattended run has nobody to correct it, so its count of corrections is zero by construction, not by merit.

The signals do not say how hard a task was or how the work turned out. Whether a change merged ranks nothing where nearly every pushed change merges. Say what is not collected, and do not put another figure in its place.

## 3. Digest each session

One subagent for each session, with a fresh context, given only its signals file, its ETag and repo, this brief and step 4's table. It writes a digest of under 40 lines, which opens with two lines, `source-etag: <ETag>` and `repo: <owner/name>`. Then:

- **Task.** One line, from the first prompt and the branch.
- **Corrections.** Every place the user redirected, repeated or pushed back. Quote the prompt. These are the main signal.
- **Friction.** Tool failures, denials, hook nags, retries, anything the agent did twice, and each place the user pasted something the session could have fetched: a ticket, a log, a pull request, a run.
- **Lessons.** The session's own, as written. Check each against the corrections and failures, and do not take it on trust.
- **Fix.** One entry for each cause behind the corrections and friction, not one for each item. Name the row of step 4's table that would have prevented it, or "none" for a model error with no rule behind it. Say what it cost: turns, or a wrong result that left the session, such as a ticket, a pull request or a push. Draft the fix in one sentence, and name the file where you can.
- **Outcome.** Done, partial or abandoned, and whether a pull request was raised.

A session of under three turns with no failure gets a one-line digest.

## 4. Synthesise

Read the ledger first. Do not propose again what its *Decided* section rejected. A cause behind an open ticket under *Filed* gets this window's count on that line, not a second ticket.

Read every digest. Group the fixes, lessons and friction by cause. A cause becomes a proposal only with sessions behind it and a moment in one of them to point at, such as the prompt or the failing command. Propose nothing for a table row no session hit.

A defect, the table's last row, needs one session. Any other cause needs two windows. At first sight it goes under the ledger's *Watching*, and a second window moves it to *For review*. Two cases skip the wait: five or more sessions in this window, or a wrong result that left a session. Many causes seen once do not come back, and a change made for one adds a rule nobody needed.

Each proposal names the repo whose files it changes, most often the one its sessions ran in. Never propose against a file you have not read. Where you cannot read another repo's files, list the cause and its sessions under that repo as unread.

Route each cause to the cheapest home that holds it:

| What happened | Home |
|---|---|
| A slip with a fixed shape: a command form, a banned call, a file in the wrong place | A check that refuses it: a hook, a lint rule, a test over the repo's files |
| A search for a file or fact, or a slow path beside a faster one | A pointer from the file the session was already reading: the skill it ran, the rule, the README |
| A judgement call a review let through | The written rule the review checks |
| Something the session needed and could not reach | Access: a grant, a log, a tool, a step at session start |
| An instruction that misled or was unclear | That instruction, where it lives |
| A skill that fits the task did not run | That skill's `description`, which decides when it runs |
| The user pasted a ticket, log, pull request or run the session could have fetched | The skill that owns that step, so it fetches it |
| A defect: a broken script, hook or config | The fix, even at one session |

When sessions miss guidance that already exists, do not propose it again. If it is clear and sits where the session reads it, the miss is execution: propose a check that refuses the slip, or nothing. If it is buried, or lives where the session does not look, propose moving it.

Before proposing a new check, look for one that should have fired. If one exists but is unwired, too narrow or broken, fixing it is the proposal.

The instruction file every session loads is the last home, because every session pays for every line of it. A proposal that adds to it says why no narrower file would be read when the rule is needed.

Rank by cost, then by how cheaply it fixes. Cost is the number of sessions times what each lost. A wrong result that left a session outranks lost turns. A nag every session sees can rank below a quiet dead end that cost one session an hour. Draft each proposal: the file, the change, and the sessions behind it, each by writer, date and session id, so a person can pull the transcript.

Look also for the opposite: a rule or check that sessions keep tripping over, and that costs more than it saves. Count the hook feedback and the denials across the week's signals, then read the tool failures for refusals by a hook, a lint rule or a test. Propose removing or narrowing a check that fires on correct work. Prefer a proposal that cuts or corrects an instruction to one that adds one. These files only grow, and stale guidance costs more than missing guidance.

## 5. File it

**A ticket for each defect.** A defect is a cause the table's last row holds: a broken script, hook, config or check, or a command in a skill that fails as written. Reproduce it in this session first. Then file one ticket for each fix, with the repo's bug label and its ready labels. The ticket holds the reproduction as run here, what was expected against what happened, what leaving it costs with the sessions per window, and acceptance criteria that include the failing test. Search the open issues first, so you file none twice. A defect this session could not reproduce is not filed: it goes on the ledger under *For review*, with what was tried. A defect in another repo goes on the ledger, naming the repo.

**The ledger.** Rewrite the ledger's body whole and keep its sections. Leave it closed and unlabelled, and open no other.

- *For review*: one row for each proposal that waits for the operator's verdict. The change, the file with its repo, the sessions per window with the oldest first, and a recommendation. A row seen again gets this window's count.
- *Watching*: causes below the bar in step 4, with their sessions per window and the last window seen. Drop a row not seen for four windows.
- *Filed*: the open tickets a retro filed. Drop a line when its ticket closes. A cause that recurs after its fix shipped is a new row under *For review* that names the closed ticket.
- *Decided*: each verdict with its reason, so no later run proposes it again. Read the comments since the last run for the operator's verdicts. File each row the operator accepted as a ticket and move it to *Filed*. Move each row they rejected here.
- *For the operator, outside the repos*: what no file in a repo can change, such as an environment's settings or an unknown writer.

Then post one comment on the ledger: the window, the sessions read for each repo, the tickets filed, and the sessions behind each row this run touched, each by writer, date and the start of its id. No table of sessions and no digest. Link to nothing in the drop box, which is private.

Then write the digests back to the drop box, under a prefix for the day of the run, so the next run can skip these sessions.

## Reviewing the ledger with the operator

When the operator asks to review the retro or its ledger, read the ledger and its comments since the last review. Take the *For review* rows one at a time, the one with most sessions first: the change, what it cost, the recommendation. Record each verdict in the body as it is given. File an accepted row as a ticket, as step 5 does, and move it to *Filed*. Move a rejected row to *Decided* with the operator's reason. Raise the *For the operator* lines last.

## Rules

- Transcripts are private. Nothing from them reaches a ticket or the ledger except in the paraphrased form above. Never quote a tool result, a file, or anything that looks like a credential, even a redacted one.
- Do not open a pull request from a retro. A defect is a ticket another session builds, and a proposal is for a person to accept.
- Do not edit the repo's written rules. A change to one goes by the repo's own route.
- The run is unattended. If the drop box is empty or cannot be read, say so in a comment on the ledger and stop. Do not guess at what the sessions held.

## Running it here

Replace each line with this repo's own.

- **Drop box:** the bucket and its region, and where this session reads them from, such as an environment variable. Keep the bucket's name out of a public repo.
- **Read access:** the identity this session reads the bucket with. It needs to list and read the transcripts, and to write under the digests prefix.
- **A proxy that signs writes:** in a cloud environment whose proxy adds the plugin's writer secret to requests for the bucket's own hostname, read through the region's endpoint, `--endpoint-url https://s3.<region>.amazonaws.com`. A read sent to the bucket's hostname arrives with no signature.
- **Known writers:** the prefixes under `drop/` that are yours.
- **Scratch space:** where the transcripts, signals and digests go during a run, outside the repo.
- **Reducer:** `<the command>`, which writes one signals file for each transcript. Step 2 lists what it extracts.
- **Ledger:** one issue, opened once and then closed: `<its number>`.
- **Ticket labels:** the repo's bug label and its ready labels.
- **A verdict:** how a person's comment on the ledger is told from a session's. A session's post ends with its footer, so a comment with none is a person's.
- **Homes:** where this repo keeps each row of step 4's table: its hooks, its lint rules, its tests over the repo's files, its written rules, and the instruction file every session loads.
