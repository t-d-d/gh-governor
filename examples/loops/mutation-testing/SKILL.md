---
name: mutation-testing
description: "Run mutation testing over one suite of the repo's tests, group the surviving mutants by the hole they share, and open one pull request with the tests that close them, the run's write-up and its row in the ledger. Run by governor's `Mutation testing` periodic or by hand; it pushes and raises a pull request."
disable-model-invocation: true
---

# Mutation testing

Read § Running it here first: it names, for this repo, what the steps below describe by purpose.

Passing tests show the code works today. They do not show that a test would fail if the code changed. A mutation tool changes the code one operator, literal or branch at a time, and runs the tests against each change, a mutant. A mutant that survives is a change no test sees.

Unattended. Push and raise the pull request without asking.

## 1. Pick the suite

A suite is a set of modules and the test files that run them. The ledger lists each suite's runs, and the clusters of modules no suite covers yet.

Read the ledger on the remote default branch, and search for open pull requests titled `Mutation testing: <suite>`. Leave a suite that has one, since an earlier run holds it. Of the rest:

1. A suite never run goes first. A cluster the ledger lists as not yet run counts as one, and this run scopes it into a new suite. On a tie, the first in the ledger wins.
2. Then the suite with the most commits since its last run, counting its modules, its test files and its own definition. Count from the commit that added its last ledger row, so a run's own tests do not count.

A suite with no commit since its last run is skipped, because a second run returns the same survivors. Where every suite is skipped, say so in your reply and sign off. That run records nothing.

## 2. Scope a new suite

Name the modules, then every test file that drives them, a caller's tests included even where they import none of the modules' exports. Leave out every other test file. The tool runs all of the suite's test files once per mutant, so each one added costs its run time again for every mutant.

A narrow suite overstates its survivors, since a test it leaves out may kill one. Step 5 checks each survivor you act on.

## 3. Run it

Where you changed the suite or its tests, run the tool's dry run first. A broken suite then fails in seconds, not an hour in.

A run takes an hour or more. Start it in the background and keep the session working until it exits, since a session left idle can be stopped with the run half done. Where the run stops before it ends, split the suite in two in the file that defines the suites, and open the pull request with the split and no ledger row. Keep the tool's raw report out of the repo. Write the survivors out as a list of file, line, mutator, replacement and source line.

## 4. Group the survivors

Read one at a time, survivors give a pile of nits. Group them by module, then by mutator, then by line, and look for the shape that repeats.

- **One direction tested.** A guard whose tests give it only inputs it must refuse, so every mutant that widens it survives. For each module that accepts and rejects, ask whether the tests check both.
- **A path no test enters.** Survivors cluster in one branch, and the mutant that deletes the branch survives too.
- **A test that passes for the wrong reason.** A survivor sits in code a test is named for. The test runs the code and checks nothing the mutant changes.
- **Only equality checked.** A normaliser tested only with inputs that must match passes when it maps every input to one value. Look for the missing pair that must differ.
- **Unreachable code.** The branch never runs. Write it down, since it is not a hole in the tests.

On a second run of a suite, compare its survivors with the last run's list: which are new, and which are gone. The score is not the result.

Do not write a test whose only point is to kill a mutant. Many survivors are equivalent, and no test can tell them from the code. Record them as equivalent.

## 5. Check before you write

A survivor is a candidate. For each one you act on:

- Call the code across the boundary the mutant changes, and read what it does. Correct code that nothing checks wants a test. Wrong code is a defect. File an issue for it, and write no test that pins the wrong behaviour.
- Where a test outside the suite may kill it, apply the mutant by hand, run the repo's tests, and restore the code.
- Apply the mutant, run the new test, watch it fail, and restore the code. A test that passes under its mutant checks nothing.

## 6. Write up and push

Every run that finishes opens one pull request, titled `Mutation testing: <suite>`, even where it adds no test. The ledger row in it is the run's record. It holds:

- the new tests;
- the write-up: the shapes the survivors made, the survivors left alive and why, and the issues filed;
- the survivors list, for the next run to compare against;
- the suite's row in the ledger, and, for a new suite, its cluster struck from the list not yet run.

Its description opens with the score and one line of counts: survivors / killed by its tests / filed / left alive. Push and raise it by the repo's own steps.

## Running it here

Replace each line with this repo's own.

- **Remote default branch:** `origin/main`, never a local `main`.
- **Mutation tool:** the command that runs one suite and its dry run, such as `npm run mutate -- <suite>` and `npm run mutate -- <suite> --dry` over StrykerJS, and the file that defines the suites.
- **Ledger:** `<path>`, with a table of runs (suite, date, mutants, score, write-up) and a list of clusters not yet run.
- **Write-up:** `<dir>/mutation-<suite>-<yyyy-mm>/`, holding `README.md` and the survivors list.
- **Longest run:** the time a run may take here, and how the session waits on it, such as a background command it waits on until it exits.
- **Push steps:** the repo's own skill or checklist for a push, such as a `pre-push` skill.
- **Pull request search:** the call this session can make, such as `gh api -X GET search/issues -f q='repo:<owner>/<name> is:pr is:open in:title "Mutation testing:"'`.
