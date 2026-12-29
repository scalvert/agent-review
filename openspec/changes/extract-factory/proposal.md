# Proposal

## Why

ptal is a standalone review harness, and its package ships only `dist`, `schema`, `skills`, the license and the README. Its repository, though, also holds the software factory that builds it: about 3,200 lines in `.sandcastle/`, the review agents in `scripts/review/`, and six factory scripts in `package.json`. The factory grew there because it started as "set up Sandcastle in this repository".

Almost none of that code is about ptal. The service and supervisor, rollback to the last good version, waiting on CI, rebasing conflicts, Dependabot, flaky checks, splitting issues, the review loop and the alerts would serve any repository. While the factory lives in ptal, it serves only ptal, its names follow ptal (`ptal-factory`, `npm run factory:install` in ptal's scripts), and every change to it goes through ptal's history and review.

The owner wants the pieces separate: Sandcastle runs agents in sandboxes, ptal reviews changes, and a third project of the owner's wires them into a factory that can serve any of their repositories.

## What Changes

- A new public repository, `scalvert/factory`, holds the factory. It is not published to npm, and it runs from its own checkout on the owner's Mac.
- One login service serves every repository the owner adds with `factory add <checkout>`, working on one issue at a time across all of them, so agents never compete for the machine.
- Each repository keeps only what is its own in `.sandcastle/`: the implement, review and split prompts, the craft guide, its agents' logins in `.env`, and a `factory.json` for anything the defaults get wrong, such as its checks or the paths that need a second reviewer.
- The factory reviews every pull request through ptal: it starts a ptal review, runs the reviewers ptal asks for, and merges only when `ptal eligibility check` says `eligible`. When ptal waits on a person, the factory alerts the owner, as it does now for taste.
- **BREAKING** for the owner's Mac: ptal loses `.sandcastle/` code, `scripts/review/`, the factory's npm scripts and their tests. Its service is replaced by the factory's.
- Every agent run records castlewatch's events beside its Sandcastle log, so `castlewatch` shows exact tool calls, failures and totals.
- The factory serves its own repository: factory issues go to `scalvert/factory`, and the factory implements and merges them like any other.
- The factory depends on ptal and castlewatch from npm, so the move waits until the owner releases both. The owner decides when that is.

## Capabilities

### New Capabilities

- `factory-repos`: how the factory learns which repositories to serve, where it keeps their clones, and what each repository declares.
- `factory-review`: how the factory reviews a pull request through ptal and turns ptal's answer into merge, fix or alert.

### Modified Capabilities

- `factory-service`, `factory-recovery`, `factory-alerts` and `factory-quality` from the `autonomous-factory` change move to `scalvert/factory` with the code. Their behavior stays the same, except that the service serves several repositories.

## Impact

- ptal: `.sandcastle/*.ts`, `scripts/review/`, the `factory*`, `sandcastle`, `review-pr` and `review:smoke` scripts, the `factory-*` and `review-agents` tests, and the factory parts of `AGENTS.md` are removed. `.sandcastle/` keeps the prompts, `craft.md` and a `factory.json`.
- `scalvert/factory`: new repository with the factory code and tests, the owner's TypeScript standards, and CI.
- The owner's Mac: the ptal service is uninstalled, and the factory's service is installed once.
- Out of scope: running on a host other than the owner's Mac, publishing the factory, and changing what the factory does for an issue beyond the review step.
