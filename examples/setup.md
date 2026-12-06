# Setting a repo up for governor

Directions for an agent working in the repo being set up. Each path below that starts `examples/` or `docs/` is in https://github.com/t-d-d/gh-governor: read it there. Where this file and [docs/config-reference.md](../docs/config-reference.md) differ, the reference wins.

There are two jobs. Do the one the person asked for.

## Set a repo up

1. **Read the repo.** List its labels, with their descriptions. Read its CI workflows under `.github/workflows/`, and find its default branch. Keep the workflow names: the pull request lists them.
2. **Map the labels to roles.** [examples/loops/ticket-workflow/README.md](loops/ticket-workflow/README.md) names the roles a label plays. Give each role the label the repo already uses for it:
   - **Kind of ticket.** A kind that is never built whole, such as an epic or a PRD, goes in `pickup.exclude`.
   - **Ready.** The label that says an agent may build a ticket alone goes in `pickup.ready`. Where the repo has none, propose one, such as `mode: afk`.
   - **Claimed.** Governor adds it when a session starts. Use the repo's in-progress label if it has one, or propose `claimed`. Governor creates it if it is missing.
   - **Held for a person.** Every label that keeps a ticket from being built, such as `blocked` or `needs design`, goes in `pickup.exclude`.
   - **Waiting for a date.** A ticket waits on a `Blocked until:` line, not a label, so this setup adds none.
   - **Order between tickets.** GitHub's own blocked-by link, not a label. Say so in the pull request if the repo marks order with labels today.

   Where two labels could play one role, ask the person which one does. Do not guess.
3. **Write the files.**
   - `.github/governor.json`, with `$schema` copied from [examples/starter/.github/governor.json](starter/.github/governor.json), and `runsOn`, `pickup` and `prMessages`. `prMessages` is `{}`, which turns it on. Leave every other section out: a section left out is off.
   - `.github/workflows/config-check.yml`, copied unchanged from [examples/starter/.github/workflows/config-check.yml](starter/.github/workflows/config-check.yml). Its pin and the `$schema` commit stay the same.

   ```json
   {
     "$schema": "<copied from the starter kit>",
     "runsOn": { "environment": "SET-ME" },
     "pickup": { "ready": ["<ready label>"], "claim": "<claim label>", "exclude": ["<kind and hold labels>"] },
     "prMessages": {}
   }
   ```
4. **Leave `runsOn.environment` as `SET-ME`.** It names the person's claude.ai cloud environment, which you cannot see. Do not fill it with a guess or an id.
5. **Open a pull request.** Its description holds:
   - a table of every label you used, with the role it plays, and every label you proposed, marked as new
   - the CI workflows you found, for the person to turn on `ciMessages` later
   - a line saying the person sets `runsOn.environment` to their environment's name before merging, and installs governor's App on the repo if it is not already.

## Add one loop

Each folder under `examples/loops/` is one loop: [code-review](loops/code-review/README.md), [backlog-review](loops/backlog-review/README.md), [weekly-review](loops/weekly-review/README.md) and [ticket-workflow](loops/ticket-workflow/README.md). Read the loop's README first. Its "Fitting it to a repo" section says what to change.

1. **Copy its skill**, if the folder has one, into the repo's skills folder, `.claude/skills/<name>/`.
2. **Add its entry.** Lay the loop's `entry.json` over `.github/governor.json`: add its keys beside the ones already there, and replace none. A periodic goes under `periodics.sessions`, beside any loops the file already runs.
3. **Fit it to the repo.** Use the repo's own labels where the entry names one, as in step 2 above, and its own paths where the entry counts paths. Set the schedule to the repo's pace.
4. **Open a pull request** that names the loop, links its README, and lists each value you changed from the example and why.
