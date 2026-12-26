# Decisions about findings

Each confirmed finding gets four decisions, recorded with `review decide`. Each decision has a label, a probability from 0 to 1 that says how confident the deciding model is in that label, and a one-sentence rationale. The harness refuses a label that is not listed here, and `review next` says which model may make each decision.

## finding-verification

Decide whether the finding is real. Read the code yourself, and do not trust the finding's own evidence.

- `confirmed`: the precondition can occur, and you can show the call path or a repro that reaches the problem.
- `refuted`: the precondition cannot occur, or the code already handles it. Name the line that handles it.
- `unclear`: you cannot show either.

The probability is your confidence that the finding is real, whatever the label.

## finding-severity

- `blocker`: wrong behavior, data loss, a security problem, or a broken public contract.
- `should-fix`: changed behavior without a test, an unclear name in a public API, or a likely future bug.
- `nit`: anything else.

A repository's REVIEW.md severity rules override these.

## finding-triage

- `agent-fixable`: one correct fix exists, it is local, and the author would accept it without discussion, such as a missing null check, a wrong constant, or a missing test for changed behavior.
- `needs-judgment`: the fix involves a tradeoff, a product or API decision, or more than one reasonable answer.

## finding-origin

Decide where the problem came from.

- `introduced`: the commits under review cause it, because it is on a line they change or a line they change makes other code wrong. In a follow-up round, the commits under review are only the new ones.
- `missed`: in a follow-up round only, this pull request caused it, but it was already there at the last reviewed head. Check the code at that head.
- `pre-existing`: it happens at the merge base too, so this pull request did not cause it. Check with `git show <mergeBase>:<file>`.

Only an introduced finding can be a blocker.
