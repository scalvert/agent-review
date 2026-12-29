# Tasks

The move starts after the owner releases ptal and castlewatch. Until then, the factory keeps running from ptal.

## 1. Create the factory repository

- [ ] 1.1 Copy ptal, keep `.sandcastle/*.ts`, `scripts/review/` and the factory tests with `git filter-repo`, and push the result as the public `scalvert/factory`. Verify: `git log --follow .sandcastle/service.ts` shows its history from ptal.
- [ ] 1.2 Set up the repository like the owner's other TypeScript repositories with `apply-repo-standards`: mise, Vitest, ESLint and Prettier, and CI. No release setup, because it is not published.
- [ ] 1.3 Move the code out of `.sandcastle/` into `src/`, with a `factory` command built on commander. Verify: every factory test passes from the new layout.

## 2. Serve several repositories

- [ ] 2.1 Add `factory add <checkout>` and `factory remove <name>`, with the list in the factory's untracked state. Verify: tests with temporary checkouts cover the refusals in the spec.
- [ ] 2.2 Read `.sandcastle/factory.json` with a JSON schema, with defaults for an npm repository, and move ptal's second-review paths into ptal's file. Verify: a repository with no file gets the defaults.
- [ ] 2.3 Make one pass take the oldest eligible issue across all repositories. Verify: a test with two repositories starts the older issue first.
- [ ] 2.4 Move `factory install` and `factory uninstall` to the factory's own checkout, with the checks from ptal#89. Verify: install refuses on a machine where gh cannot reach a served repository.

## 3. Review through ptal

- [ ] 3.1 Depend on the released ptal through a version range, and drive a review with `review start`, `review next`, the recording commands and `eligibility check`. Verify: a test with a fake ptal walks a review from start to `eligible`.
- [ ] 3.2 Turn `blocked` into implementer feedback, and a person's step or `escalate` into `needs-taste` with an alert. Verify: tests for each answer.
- [ ] 3.3 Remove the factory's own reviewer selection and verdict parsing, which ptal now does.

## 4. Record castlewatch events

- [ ] 4.1 Depend on the released castlewatch through a version range, and pass `withEvents` as the `logging` option of every Sandcastle run. Verify: after a run, the events file sits beside its log and `castlewatch` prints the run from it.

## 5. Switch over

- [ ] 5.1 The owner uninstalls ptal's service, installs the factory's, and adds ptal and the factory's own checkout. Verify: the install prints the identities, and the first pass reviews through ptal.
- [ ] 5.2 Open a ptal pull request that removes `.sandcastle/*.ts`, `scripts/review/`, the factory scripts and tests, and the factory parts of `AGENTS.md`, and adds `.sandcastle/factory.json`. Verify: the new factory reviews and merges it.
- [ ] 5.3 Move the `autonomous-factory` change's specs to the factory repository and archive the change in ptal.
- [ ] 5.4 Add `.sandcastle/` prompts, `craft.md` and a `factory.json` to `scalvert/factory` that gives changes to its merge and review steps a second reviewer, then file one small factory issue there. Verify: the factory implements, reviews and merges its own change.
