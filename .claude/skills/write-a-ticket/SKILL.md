---
name: write-a-ticket
description: "Write a GitHub issue for this repo from its bug or enhancement template. Run before raising any issue: work found in passing, a follow-up, or a ticket a person asked for."
allowed-tools: Bash(cat .github/ISSUE_TEMPLATE/bug.md .github/ISSUE_TEMPLATE/enhancement.md)
---

# Write a ticket

The repo's two issue templates, as a person opening an issue in the browser
sees them:

!`cat .github/ISSUE_TEMPLATE/bug.md .github/ISSUE_TEMPLATE/enhancement.md`

The block above should show two templates, each opening with front matter.
If it shows an error or nothing, the command did not run, or a template is
missing. Run it yourself from the repo root, or read both files under
`.github/ISSUE_TEMPLATE/`. Do not write a ticket from memory.

## Steps

1. **Pick a template.** The bug template is for something governor does
   wrong. The enhancement template is for everything else. The template's
   `labels:` line is the label the issue carries.
2. **Fill every section.** The body is the template below its front
   matter: leave out the `---` lines and the `name:`, `about:`, `title:` and
   `labels:` lines between them. Keep the template's lines and headings in
   its order, and write under each heading in plain words and whole
   sentences. Give the issue a short title that names the change, since the
   template's `title:` is empty.
   - `Parent PRD:` names the `type: prd` issue the ticket serves. Delete the
     line where there is none.
   - `Found while building:` names the ticket you were building when you
     found the work, then copies the tickets on that ticket's own
     `Found while building:` line. Delete the line where you did not find
     the work while building a ticket.
   - The acceptance criteria are checks a reviewer can run, and end with
     `npm run gate` passes.
3. **Strip the comments.** No `<!-- -->` guidance from the template stays in
   the body.
4. **Sign the body.** End it with this session's
   https://claude.ai/code/session_… link alone on a line, then the Claude
   Code footer, as the session rules in `CLAUDE.md` say.
5. **Run `unslop`** over the body, then raise the issue the way the
   `github-tooling` skill says, with the template's label.
6. **Record a blocker as a native link,** never as a line in the body, as
   soon as the issue exists and before anything else. The API wants the
   blocker's `id`, not its number: read it with
   `gh api repos/{owner}/{repo}/issues/<blocker number> --jq .id`, then add
   the blocked-by link with
   `gh api repos/{owner}/{repo}/issues/<new issue number>/dependencies/blocked_by -F issue_id=<that id>`.
