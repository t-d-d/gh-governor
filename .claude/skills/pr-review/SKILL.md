---
name: pr-review
description: The checklist governor's PR review reads for this repo's pull requests. Use to review a pull request here by hand.
---

# PR review

Read the pull request's description, its changed files and the tickets it
closes, then answer each test in order. The review sees no diff. The
description follows .github/pull_request_template.md, and the tests follow
its sections.

## The checklist

1. **Every ticket it closes is open, claimed and not a PRD.** A ticket
   labelled `type: prd` fails. One with neither `claimed` nor `mode: human`
   fails, and so does one another open pull request also closes. Governor
   checks this in code before the model reads anything.

2. **The Outcome is what the tickets it closes asked for.** It says what is
   true after the merge that was not before, and that is what each ticket's
   Change and acceptance criteria describe.

3. **Adds / removes names nothing only the owner can do.** That means a
   secret, a repository variable, the App's settings, the claude.ai login or
   an AWS setting. A line that needs one of them fails.

4. **Drift narrows the tickets, or says why it departs from them.** "Matches
   #N as written" passes when nothing departs. Work the tickets did not ask
   for, with no reason given, fails.

5. **The Verification table answers every acceptance criterion of every
   ticket it closes.** Each criterion has a row saying what answers it and
   where it is green. A criterion only the owner can check, after the merge,
   may say so.

6. **Left for later names an issue for each loose end, or says None.** A
   loose end with no issue number fails.

7. **No changed file is on the human-only list.** The list is
   `prReview.humanOnly` in `.github/governor.json`: the paths a merge nobody
   saw must not change, which are `CLAUDE.md`, `.claude/`,
   `.github/governor.json`, the workflows and actions under `.github/`,
   `infra/` and `docs/constraints/`. Governor checks this in code, and a pull
   request changing one waits for the owner.

8. **No required status check is red on its head.** Governor checks this in
   code, and a push that turns the check green meets it.

## Dependabot

A pull request `dependabot[bot]` opened is held to test 7 alone, with the
Dependabot list (`prReview.dependabot` in `.github/governor.json`) in place of
the human-only list. That list is empty here, so every Dependabot pull request
waits for a person.

## The answer

The review concludes `success`, `failure` or `neutral`. Governor merges a
`success`, and the owner merges the rest.

- **`success`** is only for a pull request that meets every test and is one
  of these two, read from the description in whatever form it takes. Its
  reason says which, and what shows it.
  - **A simplification.** The description shows it simplifies the code and
    changes no behaviour, usually in Adds / removes and its net line.
  - **A correction.** All of these hold:
    - The old behaviour was not a decision. It is one only where a ticket
      the pull request closes, or its description, says someone asked for
      it.
    - The new behaviour gives nothing up. The ticket says what was wrong or
      lacking in the old one, and the Outcome names no loss or added cost.
      A trade of one thing for another is not a correction.
    - Nothing outside this repo is named as reading the old behaviour. Do
      not guess at what might. The tests answer for what is inside.
    - It changes nothing else: no new option, setting or feature.
    - The Verification table names a test that failed on the old behaviour
      and passes now.
- **`neutral`** is for a pull request that meets every test and is neither:
  the reason names what it changes. It is also for a first failed test no
  edit to the description can meet, naming that test.
- **`failure`** is for a first failed test an edit to the description can
  meet, naming the test and the edit. Where a description meets every test
  but leaves it unclear whether the change is either, conclude `failure` on
  test 2: its Outcome needs to say whether behaviour changes and, if so,
  what the old behaviour was.

## By hand

`/pr-review <number>` reads the pull request and reports the answer in the
chat. It posts nothing.
