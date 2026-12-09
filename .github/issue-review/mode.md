# Checklist

A `success` here readies the ticket: a session picks it up and builds it, and no person reads the ticket first. So pass only a ticket that is obvious. A ticket that is sound but not obvious waits for a person.

## Pass a ticket only where every one of these holds

1. It states the problem: what goes wrong or what is missing, and for whom.
2. It says what done looks like, in checks a reviewer can run.
3. It is one pull request's work.
4. It leaves no decision open. A ticket that says "decide which", lists options without choosing one, or asks a question waits for a person.
5. It needs nothing only the owner can do: a secret, a repository variable, the App's settings, the claude.ai login, an AWS setting.
6. It does not change what a rule in `docs/constraints/` means.
7. It fits its parent issue, where it has one, and builds none of that issue's non-goals.
8. No open issue already covers it.
9. Its value is plain. One of these is true:
   - It fixes behaviour that is wrong: a wrong result, a lost or doubled message, a misleading log line or comment, a crash.
   - It is a cleanup an earlier ticket or pull request named and left for later, with no change to what governor does.
   - It adds a test for behaviour that exists.

## A ticket that waits for a person

Conclude `neutral`, and name the doubt, where the ticket is clear but not obvious:

- It adds a feature, a config key, a label, a stored record, a fire kind, or a message a session or a person will read.
- It guards against a case nobody has seen happen, and its text gives no log line, run or issue where it did.
- It says it is speculative, or doubts its own worth.
- It removes or weakens a check, a test, an alarm or a limit.
- Its `Found while building:` line names three or more tickets. Ask whether one wider fix would end the run.
- It builds a non-goal, or repeats an open issue.
- It fails one of checks 4 to 6 above.

## A ticket that waits for an edit

Conclude `failure` only where the filer can close the gap by editing: the problem is not stated, or nothing says what done looks like, or the ticket is plainly more than one pull request's work and could be split.

## Rules on the conclusion

- A ticket that is both unclear and not obvious is `neutral`: nobody should spend a round filling in a ticket a person may decline.
- A ticket whose value rests on facts in the code is judged on its claim as written. Whoever builds it checks the claim against the code.
- An open blocker does not hold a ticket back here. Pickup waits for it.
- From round 3 on, conclude `neutral` rather than ask for another edit.
