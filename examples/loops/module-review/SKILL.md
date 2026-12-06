---
name: module-review
description: "Review one high-risk module whole, as it stands on the default branch, for sibling paths that disagree and written rules the code no longer holds, and open one pull request with the fixes. Run by governor's `Module review` periodic or by hand; it pushes and raises a pull request."
disable-model-invocation: true
---

# Module review

Read § Running it here first: it names, for this repo, what the steps below describe by purpose.

This review reads code, not a diff. A review of each batch of merges sees what changed that week. This one reads one module whole, for what builds up across weeks:

- sibling paths that should agree and do not: two doors, two guards, two renderers;
- state a write can leave that nothing reads back;
- a written rule the code no longer holds.

Unattended. Push and raise the pull request without asking.

## 1. Pick the module

Collect every `Module review: <module>` record, with its date, from two places:

- **Pull request titles.** Search the repo's pull requests for titles that start `Module review:`. A record's date is the day the pull request was opened. Read every page.
- **Reviews with no pull request.** The comments on the record issue, each dated by when it was posted. Read every page.

Search ignores the colon, so it also returns titles that only mention a module review. Count a record only when it starts `Module review: ` and then a module's whole name from the list. A record for `api-gateway` is not one for `api`.

For each module on the list, find its newest record. Take the module whose newest record is oldest. A module with no record goes first, and on a tie the earlier row wins.

## 2. Read, then review

Read every file of the module whole on the remote default branch, with its tests and every written rule that binds its paths. Then run the code review over the module's paths, so it reviews the files as they are and not a diff. Do not let it apply fixes: that would edit the code before any test had gone red.

## 3. Judge every finding

Each finding ends one of four ways:

- **Dismissed**, after you traced it through the code and it is wrong.
- **Fixed**, in this pull request.
- **Declined**: correct but not worth doing. It is a `Declined:` line in the pull request, or on the record where the run opens none, not an issue.
- **Filed** as an issue, which says what leaving it costs.

## 4. Fix, push, record

Fix each finding test first: turn a test that covers it red on the unfixed tree, then make the edit. Push and raise the pull request by the repo's own steps. Title it `Module review: <module>`. Its description opens with one line of counts: findings found / fixed / filed / declined / dismissed.

Open a pull request only when it carries a change. A run that opens none records the module as a comment on the record issue: `Module review: <module>: clean` where it found nothing, and otherwise `Module review: <module>: no change`, then the line of counts and each `Declined:` line. Without the comment, step 1 picks the same module again next time.

## Running it here

Replace each line with this repo's own.

- **Remote default branch:** `origin/main`, never a local `main`.
- **Modules:** the table below, each module with its tests. Start with the areas where a fault costs most: money, sign-in, data that cannot be rebuilt. Add a module when another review keeps finding the same area. Drop one after three clean reviews.

  | Module | Paths |
  |---|---|
  | `<name>` | `<paths>` |

- **Record issue:** one issue, opened once and then closed, that holds a comment for each review that opened no pull request: `<its number>`.
- **Written rules:** where the repo keeps them, such as `docs/constraints/`, and how a rule names the paths it binds.
- **Code review:** the command that reviews paths, such as `/code-review high <paths>`.
- **Push steps:** the repo's own skill or checklist for a push, such as a `pre-push` skill.
- **Pull request search:** the call this session can make, such as `gh api -X GET search/issues -f q='repo:<owner>/<name> is:pr in:title "Module review:"'`.
