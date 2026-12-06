---
name: constraint-review
description: "Read a repo's constraint files as one set, in groups of related files, for files that disagree and decisions that no longer fit together. Correct text errors in one pull request, file an issue for each decision, and record the run. Run by governor's `Constraint review` periodic or by hand; it pushes and raises a pull request."
disable-model-invocation: true
---

# Constraint review

Read § Running it here first: it names, for this repo, what the steps below describe by purpose.

A session about to edit code reads the few constraint files its task matches, and treats each as complete and in force. A review of a change reads the files that change touches. Whether an edited file still agrees with the files nobody opened is a property of the set. This review is the one reader of the set: constraints against constraints, not code against constraints.

Unattended. Push and raise the pull request without asking.

## 1. Whether to read

Read the earlier run records. The newest names the commit it reviewed.

- If no file in the constraint directory, the conventions file included, changed between that commit and the tip of the remote default branch, and a run read the set within the last six weeks, record a skip and stop.
- Otherwise read the whole set. The six weeks are there because an instruction file outside the constraint directory can change what it restates while no constraint file changes.
- With no record, read the whole set.

Work from a checkout of the remote default branch's tip, and confirm the constraint directory matches it before grouping. The readers read the checkout, and the record names the tip.

## 2. Group the set

Group the files yourself. No script and no list does it: a fixed grouping reads the same files together every run, so two files it separates are never compared.

1. Read each file's task-match and decision lines, and note which files name each other.
2. Read the groups of the last few runs from the records.
3. Group the files by what they decide about. A file that belongs with two subjects goes in both groups. Where two sensible groupings exist, take the one that puts together files the last few runs kept apart.
4. Check the grouping. Every constraint file is in at least one group. No group is a single file. No group passes about 100 KB, counted over its files and the conventions file, since every reader gets that too. A reader given more under-reports and does not say so, so split a group over the limit.

Never one reader over the whole set.

## 3. One reader per group

Each group gets its own subagent, given the group's file paths, the conventions file and the questions below, and nothing else: no earlier finding, no suspicion, no area to look at. A reader handed a suspicion confirms it. Each reader may open the other instruction files that restate constraints, and the code the files bind, to check a restatement or to see which side the code takes.

Tell each reader:

> Read these constraint files whole. Answer both levels of questions below. Report each finding with both sides quoted as `file:line`. Before you report one, try to reconcile the two quotes: a stated exception, a different part of the system, a narrower scope. Report only what survives. "None found" is a valid answer. Where a finding needs a file you were not given, say which.

### Level 1: does the set say one thing?

Read as a session that loaded only part of the set.

- Each fact has one owning file. Wherever else that fact is stated, does the statement still match the owner's?
- Where a file sends its reader to another file for a rule, does the reader find that rule there?
- Can every task a rule binds reach the rule, through whatever matches a file to a task, or through a matching file that points to it?
- Does each term mean the same thing in every file that uses it?
- Other instruction files restate some constraints. Does each restatement still say what the owning file says?

### Level 2: does the set still describe one design?

Read as the person who has to hold the whole architecture.

- Does each decision's stated reason still hold, given the decisions made after it?
- Where the same decision is made separately for parallel parts of the system, do those decisions take the same shape where the forcing fact is the same? Does a stated fact account for each difference?
- Has one rule gathered exceptions in several files? Exceptions are evidence that the rule's boundary is in the wrong place.
- Do the file boundaries follow the system's boundaries? A rule that lives far from the code it binds says they do not. So does a file whose readers always need a second file.
- Has the code made a deliberate decision that no file records?

A level 1 finding is an error in the text. A level 2 finding is a question for a person. Most runs have no level 2 finding.

This skill names the questions, not the kinds of defect past runs found, and holds no example taken from a finding: a list of kinds finds only what was found before. Keep it that way when editing it.

## 4. Judge every finding

Re-read both quotes of every finding yourself before acting on it. Drop one whose quotes do not say what the reader reported.

The code decides which side is in force. Code that disagrees with a set that agrees with itself is a code review's finding, not this one: drop it here.

Route each finding by the repo's route for changing a constraint:

- **The text is wrong and nothing has to be decided.** A pointer names the wrong file, a restatement lags an owner the code agrees with, or a file's task match misses a task its rule binds. Correct it in this run's pull request.
- **Two files each state a rule and one implementation cannot hold both, or the finding is level 2.** Do not choose. File one issue for each decision, with both quotes, what the code does today, the question, and what not deciding costs. Search the open issues first: a decision an open issue already asks for is not filed again, and the record names that issue. The pull request never settles a disagreement between two stated rules.
- **A disagreement that would lead no session to a wrong edit** gets no issue. It is a `Declined:` line on the record, with both quotes.

Where a reader said a finding needed a file from another group, the record names both files. That is the evidence for judging the grouping.

## 5. A repeated kind becomes a check

Before filing, read the findings on the earlier records. A kind of finding that an earlier run also reported is a class. The same finding read again while its issue is open is not one. Raise one ticket to hold the class with the cheapest mechanism that can see it, most often a check over the constraint files, and name both runs' findings in it. This review exists for what no check can see, so its own findings should fall over time.

## 6. Fix, push, record

Fix the text errors in one pull request, titled `Constraint review: <base>..<head>` with short commit ids. `<base>` is the previous record's commit, or `start` on the first run. `<head>` is the commit of the remote default branch this run read. Open a pull request only when it carries a change.

Every run, with a pull request or not, adds one record:

```
Constraint review: <base>..<head>
Groups: one line per group, its files; or "skipped: no constraint file changed"
Also opened: <any other file a reader opened, or none>
Findings: <n> found / <n> fixed / <n> filed / <n> declined / <n> dropped
- <one line per finding: both file:line, and the pull request, issue, or Declined: line>
Across groups: <file pairs a finding joined from two groups, or none>
Classes: <tickets raised under step 5, or none>
PR: <link, or none>
```

Without the record the next run reads from the same commit again.

## Running it here

Replace each line with this repo's own.

- **Remote default branch:** `origin/main`, never a local `main`.
- **Constraint directory:** `docs/constraints/`. **Conventions file:** `docs/constraints/README.md`, which every reader also gets.
- **What matches a file to a task:** its `Relevance:` line. **Its decision:** its `Decision:` line. **Its stated reason:** its `Why:` line.
- **Other instruction files that restate constraints:** the root `CLAUDE.md`, any scoped `CLAUDE.md`, and `.claude/skills/**`.
- **Route for changing a constraint:** where the conventions file says how a rule's meaning changes, and who agrees it. A text fix here changes no meaning, and goes through the repo's own steps for a push.
- **Issues:** the repo's labels for a new ticket, and where its checks over the constraint files live.
- **Records:** one comment for each run on the record issue, an issue opened once and then closed: `<its number>`.
- **Shallow clone:** where git calls the record's commit a bad revision, fetch the default branch's full history first.
- **Sibling reviews:** which review reads code against the constraints, such as a module review. That one owns code that disagrees with a consistent set.
