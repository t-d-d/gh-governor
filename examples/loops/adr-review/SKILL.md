---
name: adr-review
description: "Decide an ADR issue: accept it, send it back for an edit, or leave it for a person. Run by governor's issue review for ADRs, on each one as it opens and on each edit to its body."
disable-model-invocation: true
---

# ADR review

Read § Running it here first: it names, for this repo, what the sections below describe by purpose.

An ADR, an architecture decision record, is an issue that proposes a change to the repo's written rules, which every later edit must keep. A pass decides it: the issue is labelled accepted, a session lands its change, and that pull request can merge with no person reading the rule. Pass only what you would merge yourself.

You see the issue's text and nothing else: not the rule file, not the code. Judge from the text. Where something it does not show matters, a person decides.

## The answer

- **success:** every section below meets its bar, and nothing under § A person decides applies.
- **failure:** a section is missing or misses its bar. Name each one and what would meet it. Whoever raised the ADR edits the body, and the edit brings it back to you.
- **neutral:** it is complete, and a person decides. Name which item below applies, in one line, so the person reads that part first.

## The sections

- **Context:** the forcing fact, meaning what breaks or cannot be built without the decision. Background alone misses the bar.
- **Decision:** one sentence, then the detail. Two decisions are two ADRs.
- **Rule change:** each rule file it adds, edits or deletes, with the rule as it stands quoted beside the rule as proposed. A file it adds has only the proposed rule, marked new. It also says how the change lands: in the ADR's own pull request, or in the pull request of a ticket the ADR is blocked by.
- **Alternatives considered:** at least two real ones, each with why it lost.
- **Checks:** at least one automated check, with what it asserts and where it runs. One line saying why the decision cannot drift meets the bar too.
- **Consequences:** what gets easier and what gets harder.

## A person decides

- It spends money, or adds a vendor, service, plan or quota.
- It changes what a user sees, pays or can do, or what the service promises them.
- It sets policy for billing, sign-in, account deletion or personal data.
- It loosens a guard: it drops a check, a gate, a refusal or an alarm, or lets a session do what a person did before.
- It reverses a decision instead of refining it: the quoted rule says the opposite of the proposed one.
- The alternatives are close: another one is as defensible, and the text gives no fact that rules it out.
- You doubt any of it.

Otherwise it passes: a rule that records how the code already works, tightens a guard, or follows from a fact its Context states.

## Running it here

Replace each line with this repo's own.

- **Written rules:** `docs/constraints/`, one rule to a file. An ADR changes at least one of them. A choice that binds nothing outside its own pull request is a ticket, not an ADR.
- **An ADR issue:** the label `type: adr`, and the six sections above under the repo's own headings. Name the issue template that holds them.
- **How a change lands:** the repo's steps for the pull request that closes an ADR, and what its review needs from it.
- **A person decides, here:** what this repo adds to the list above, such as a promise it makes its users or a budget it holds.
- **What a pass does:** adds `adr: accepted`. Say how an accepted ADR becomes ready to build.
