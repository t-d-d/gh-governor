# Setting a repo up for governor

Directions for an agent working in the repo being set up. Each path below that starts `examples/` or `docs/` is in https://github.com/t-d-d/gh-governor: read it there. Where this file and [docs/config-reference.md](../docs/config-reference.md) differ, the reference wins. There are four jobs. Do the one the person asked for.

## Set a repo up

1. **Read the repo.** List its labels, with their descriptions. Read its CI workflows under `.github/workflows/`, and find its default branch. Keep the workflow names: the pull request lists them.
2. **Map the labels to roles.** [examples/loops/ticket-workflow/README.md](loops/ticket-workflow/README.md) names the roles a label plays. Give each role the label the repo already uses for it:
   - **Kind of ticket.** A kind that is never built whole, such as an epic or a PRD, goes in `pickup.exclude`.
   - **Ready.** The label that says an agent may build a ticket alone goes in `pickup.ready`. Where the repo has none, propose one, such as `mode: afk`. Step 6 asks the person whether to create it: governor creates only the claim label.
   - **Claimed.** Governor adds it when a session starts. Use the repo's in-progress label if it has one, or propose `claimed`. Governor creates it if it is missing.
   - **Held for a person.** Every label that keeps a ticket from being built, such as `blocked` or `needs design`, goes in `pickup.exclude`.
   - **Waiting for a date.** A ticket waits on a `Blocked until:` line, not a label, so this setup adds none.
   - **Order between tickets.** GitHub's own blocked-by link, not a label. Say so in the pull request if the repo marks order with labels today.

   Where two labels could play one role, ask the person which one does. Do not guess.
3. **Write the files.**
   - `.github/governor.json`, with `$schema` copied from [examples/starter/.github/governor.json](starter/.github/governor.json), and `runsOn`, `pickup` and `prMessages`. `prMessages` is `{}`, which turns it on. Leave every other section out: a section left out is off. Where the repo has no kind or hold label, leave `pickup.exclude` out too, which keeps its default, `["type: prd"]`; an empty list drops it.
   - `.github/workflows/config-check.yml`, copied unchanged from [examples/starter/.github/workflows/config-check.yml](starter/.github/workflows/config-check.yml). Its pin and the `$schema` commit stay the same.

   ```json
   {
     "$schema": "<copied from the starter kit>",
     "runsOn": { "environment": "SET-ME" },
     "pickup": { "ready": ["<ready label>"], "claim": "<claim label>", "exclude": ["<kind and hold labels>"] },
     "prMessages": {}
   }
   ```
4. **Leave `runsOn.environment` as `SET-ME`.** It names the person's claude.ai cloud environment, and only they know which one governor should use. Do not fill it with a guess or an id.
5. **Open a pull request**, without waiting on an answer about the environment or a new label. Its description holds:
   - a table of every label you used, with the role it plays, and every label you proposed, marked as new
   - the CI workflows you found, for the person to turn on `ciMessages` later
   - a line saying `runsOn.environment` is `SET-ME` until the person names their environment, and that they install governor's App on the repo if it is not already.
6. **Ask, in your reply.** Once the pull request is open, ask the person which environment governor should use. Where you can list their cloud environments, list them by name, leaving out any Remote Control bridge, which runs sessions on their own machine, and ask which one. Ask too whether to create each label you proposed, but the claim label, which governor creates. When they name an environment, set `runsOn.environment` to that name, push the name to the pull request, and drop the description's `SET-ME` line. On a yes, create that label in the repo. On a no, leave it, and say in the pull request that the person creates it before the first ticket.

## Add one loop

Each folder under `examples/loops/` is one loop: [code-review](loops/code-review/README.md), [backlog-review](loops/backlog-review/README.md), [weekly-review](loops/weekly-review/README.md), [module-review](loops/module-review/README.md), [mutation-testing](loops/mutation-testing/README.md), [constraint-review](loops/constraint-review/README.md), [retro](loops/retro/README.md), [cost-review](loops/cost-review/README.md), [ticket-verify](loops/ticket-verify/README.md), [first-line-operator](loops/first-line-operator/README.md), [ticket-ready-review](loops/ticket-ready-review/README.md), [adr-review](loops/adr-review/README.md), [pr-review](loops/pr-review/README.md), [skills-sync](loops/skills-sync/README.md) and [ticket-workflow](loops/ticket-workflow/README.md). Read the loop's README first. Its "What it needs" section names the other sections the loop needs on and any loop it works beside, and its "Fitting it to a repo" section says what to change.

A loop that works only beside another names it in "What it needs" as one bullet. The bullet starts `Loop:`, links that loop's README by relative path, such as `../ticket-workflow/README.md`, and then says what this loop uses from it. The [backlog review](loops/backlog-review/README.md) has one. A loop with no such bullet works alone.

1. **Read the loops it depends on.** Read each loop a `Loop:` bullet names before fitting this one. Where the repo runs neither that loop nor its own way of doing the job, add it in the same pull request, or say in the pull request that it is missing.
2. **Copy its skill**, if the folder has one, to `.claude/skills/<loop>/SKILL.md` in the repo, the path its prompt reads. Fit the skill's closing section, where it has one, to the repo. A loop with no skill in its folder brings none: where the repo has its own skill for the job, name it in the prompt. A loop whose prompt runs a skill kept elsewhere says in its README where the session reads it.

   **Copy its prompt file**, if the folder has a `prompt.md`, to the path its entry's `prompt.file` names, which its README gives. Fit the prompt's closing section, "Running it here", to the repo. Credit each copy, skill or prompt, as "Credit a copy" below says.
3. **Add its entry.** Lay the loop's `entry.json` over `.github/governor.json`: add its keys beside the ones already there. Where the file already sets a key, as it sets `pickup` after the setup above, keep the repo's value. A periodic goes under `periodics.sessions`, a hook under `hooks.sessions` and an issue review under `issueReviews.reviews`, beside any the file already holds. Where the file turns the section off with `"enabled": false`, the entry's `"enabled": true` turns it on.
4. **Turn on what it needs.** Add each section "What it needs" names that the file leaves out. Step 1 covers its `Loop:` bullets. The backlog review needs `heartbeat`, whose `issue` is an issue whose body carries `<!-- governor:heartbeat -->`. Ask the person which issue, or open one and say so in the pull request.
5. **Fit it to the repo.** Use the repo's own labels where the entry names one, as in step 2 of the setup above, and its own paths where the entry counts paths. Set the schedule to the repo's pace.
6. **Open a pull request** that names the loop, links its README, and lists each value you changed from the example and why. List too each step only the owner can do, such as minting a hook's key or creating a label, so they know what is left before the loop runs.

## Add one skill

Each folder under `examples/skills/` is one skill a session runs, whether or not a loop started the session. Governor never starts a skill, and a skill has no entry: [fetch-ticket](skills/fetch-ticket/README.md). The skill itself is in https://github.com/t-d-d/skills, and its README here links it. Read the README first.

1. **Copy its skill** from the link its README gives to `.claude/skills/<skill>/SKILL.md` in the repo. Credit it as "Credit a copy" below says, with that link as the `url`. Above `credits:`, add the comment line that repo's [vendor-skills](https://github.com/t-d-d/skills/blob/main/skills/vendor-skills/SKILL.md) skill gives.
2. **Fit it to the repo.** Make each change its README's "Fitting it to a repo" lists, starting with the skill's closing section, "Running it here".
3. **Add its line** to the repo's `CLAUDE.md`. Its README gives the line, which tells every session when to run the skill.
4. **Open a pull request** that names the skill, links its README, and lists each value you changed from the example.

## Credit a copy

Each file copied from `examples/` names its example, pinned to the commit it was copied from, so a later session can update it. Add this block to the copy's front matter. A copy of a `prompt.md` has none, so open it with the block between two `---` lines. Where the copy has credits already there, put the new one above them and leave them as they are: the first credit names what the copy was copied from, and any below it say where that came from. `git ls-remote https://github.com/t-d-d/gh-governor main` prints the commit. Governor drops a prompt file's front matter and Claude Code drops a skill's, so the block costs nothing at run time. On a copy of a governor example, keep the comment line above `credits:`: it tells a session that opens the copy that this file, and no other procedure, updates it. A copy whose first credit points into another repo takes the comment line that repo's `vendor-skills` skill gives instead, as "Add one skill" says.

```yaml
metadata:
  # A copy of a governor example. To update it, read https://github.com/t-d-d/gh-governor/blob/main/examples/setup.md
  credits:
    - skill: <the example's folder>
      url: "https://github.com/t-d-d/gh-governor/blob/<commit>/examples/<path to the file>"
```

## Update a copy

1. **Find the copies.** This file is the one procedure that updates a copy of a governor example, a copy whose first credit points into `examples/` in this repo, at `https://github.com/t-d-d/gh-governor/blob/`. Where a copy's first credit points into any other repo, that repo's `vendor-skills` skill updates it: leave it. Where a governor copy has no comment line above `credits:`, add the one "Credit a copy" gives. A copy with no `credits` block predates this section. Pin it to the last commit that changed its example before the repo added the copy. A copy whose `credits` is a mapping holds one credit: make it a list with that one entry.
2. **Read what changed upstream.** Follow the first credit only, and diff only the file the first credit names, never the rest of its folder: a loop's `README.md`, `prompt.md` and `entry.json` go elsewhere in the repo or nowhere. In a clone of the repo the first credit's `url` names, with its history, `git diff <commit> main -- <path>` shows what changed in that file since that commit. Where it shows none, leave the copy. Where the path is gone from `main`, `git log --follow` finds where the example moved. The `fetch-ticket` skill moved to another repo. Take what changed here first: `git diff <commit> 205117de946221c157d9da6fb6c25011e6005aaf -- <path>`. Then pin the copy to where the skill [arrived there](https://github.com/t-d-d/skills/blob/74914344bdfca16c5e5adc407950b42864227078/skills/fetch-ticket/SKILL.md), which holds the same text. Swap its comment line for the one `vendor-skills` gives, and stop there for that copy: skip steps 3 to 5, keep that pin, and leave its later updates to that skill.
3. **Apply them to the copy.** Keep its "Running it here" and every other line the repo changed. A diff of the example at `<commit>` against the copy shows those lines. Where both changed the same lines, merge them and say how in the pull request.
4. **Read the example's README** again. A new line under "What it needs" or "Fitting it to a repo" may need another change, such as a key in `.github/governor.json`.
5. **Move the pin.** Put the full id of the commit you updated to, which `git rev-parse main` prints in that clone, in the first credit's `url`.
6. **Open a pull request** that lists each copy, the upstream changes it took, and any it left out and why.
