---
name: cost-review
description: "Review last month's cloud bill against the month before, file an issue for each saving worth making, and record the month's figures. Run by governor's `Cost review` periodic or by hand; it reads the bill and changes nothing."
disable-model-invocation: true
---

# Cost review

Read § Running it here first: it names, for this repo, what the steps below describe by purpose.

Most of a small service's bill is fixed: things billed whether or not anyone uses them. This review reads one whole month, finds what moved and what is paying for nothing, and hands a person the decisions.

It changes nothing itself. It opens no pull request, writes nothing to the cloud account and deletes nothing.

## 1. What you can read

- **The bill, through the cloud's cost API.** Where each request is billed, group and filter in one request. Do not loop over services or days. A review needs ten to twenty requests.
- **Other accounts and other bills.** Read each one the session has access to. Name on the record each one you could not read.
- **A refused read is not an answer.** Do not conclude a thing is missing from a read that was refused, and do not work round the refusal. Put the command in the issue for a person to run.
- Costing something never needs a user's data.

## 2. The month's figures

Review each whole calendar month that is not yet on the record, oldest first, each against the month before it. That is normally one month: the last. A run someone asks for, or one after a missed month, can find two months, or none. With none, say so in your reply and stop. A run with no record yet reviews the last month only. Where the last month's bill may not be final yet, review it and say so on the record.

1. One request for both months, by service. The period runs from the first day of the earlier month to the first day of this month.
2. For each service over the threshold, or over the floor and moved by more than a fifth, the same request by usage type. The usage type says what was billed: alarm-months, GB stored, GB sent out, compute seconds.

Report before tax. Tax is its own line and is not a saving.

Where two stages share an account and the bill cannot split them, count the stage's resources or usage by name and price them.

## 3. Where to look

These are pointers, not a checklist. Follow the money you find.

- **What bills for each month it exists.** Alarms, custom metrics, firewall rules, keys, secrets, DNS zones, stored images, volumes, snapshots, log storage. For each: is every one still used?
- **The test stage.** It has no users. What it needs is what the tests use. Spend beyond that is the usual saving.
- **Orphans.** A resource no stack owns: a stopped instance, an unattached volume, a key nothing has used for 90 days. Before you call it one, search the whole repo for what names it. A resource a procedure uses by hand is named in a doc, not in the infrastructure code.
- **Usage that moved.** A service up by a fifth with no matching rise in use. Find the usage type, then the function, bucket or workflow behind it, before you say why.
- **Cost per unit of use.** Compute against the work done, month on month.

Before you look, read what is already known:

- **Every earlier cost issue,** open and closed. An open one is a saving raised and not yet made. One closed as done is made. One closed as declined was decided against, and its body says what would change the answer.
- **The last two months on the record.** Each lists what moved, and what was looked at and left.

## 4. What is worth an issue

File one issue for each saving at or over the threshold. A smaller one is a line on the record. Each issue carries the cost of not doing it, by the month and by the year, the request and the numbers behind it, what to change, and what is lost.

A saving decided against is not raised again unless it has at least doubled, or what its issue says would change the answer has happened. Then file a new issue that links the old one.

**Ready, or a person's?** Mark an issue ready to build only when all of these hold:

- Nothing is lost. What goes is unused, duplicated or expired, and no test, alarm, backup or behaviour a user sees goes with it.
- The fix is a change to this repo that a session can make and a review can check.
- No written rule of the repo changes meaning.

Otherwise file it not ready, and say in the body what a person has to decide, the options, and what each one loses. A trade is always a person's: less test depth, less sight of a stage, a failure found later.

Do not file an issue for a saving you would not recommend. Give it a line on the record under looked at and left.

Something only a person can remove, such as an orphan no stack owns, gets the exact commands in the issue and a plain statement of what is gone for good. Where the repo is public, the issue says how to find the resource and leaves its id for the person to fill in. Never run a command yourself.

## 5. The record

Add one record for each month reviewed, headed `Cost review: <YYYY-MM>`. It is what the next review reads. The savings have issues of their own.

- The month's total before tax and with it, the month before, and the change.
- A table of every service over the floor: this month, last month, change. One line for the rest.
- One line for each other account or bill, or that it was not read.
- What moved, and why, one line each. Say when a cause is a guess.
- Raised: each issue filed, its size, and whether it is ready or waits for a person.
- Looked at and left: one line each, with the reason.
- Still open: issues earlier reviews raised that are not yet closed.
- How many billed requests the review made.

No account id, resource id or ARN goes on the record or in an issue where the repo is public.

## Rules

- The review only reads. The role may be able to write in places, and this review never does.
- A month's cost, before tax. Say when a figure is an estimate, and from what.
- A cause you did not trace to a usage type and a resource is a guess. Call it one.
- If the bill cannot be read, say so on the record and stop.

## Running it here

Replace each line with this repo's own.

- **The bill:** AWS Cost Explorer, `aws ce get-cost-and-usage`, with `--granularity MONTHLY --metrics UnblendedCost` and `--group-by Type=DIMENSION,Key=SERVICE`, then `Key=USAGE_TYPE` under a `SERVICE` filter. Give `--time-period Start=<first day of the earlier month>,End=<first day of this month>`: the end date is not counted. Each request costs $0.01. On another cloud, name its billing export or cost API here, and what a request costs.
- **Access:** the profile or role the session reads the bill with, and the other accounts it can read. A bill no session can read, such as the code host's, is named here so the record says it was not read.
- **Threshold:** $5 a month is worth an issue. Set it to what a saving has to be before you would spend a pull request on it.
- **Floor:** $1 a month. A service under it is one line with the rest on the record, and gets no request of its own.
- **Stages:** how the test stage's resources are told from the live stage's, such as a name prefix.
- **Expected, and not an orphan:** each resource a procedure uses by hand, with the doc that names it.
- **Cost issues:** the title prefix that marks one, such as `cost: `, the repo's labels for a new ticket, its ready label, and how a declined one is closed.
- **Written rules:** where they live, and the repo's route for changing one.
- **Record:** one comment for each month on the record issue, an issue opened once and then closed: `<its number>`.
