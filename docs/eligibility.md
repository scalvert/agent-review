# Merge eligibility

`evaluateEligibility({ state, facts })` decides whether a reviewed change may merge without a person. It returns one of three outcomes, with every reason and the exact inputs it evaluated:

- `eligible`: a merge rule matches and nothing blocks.
- `blocked`: something rules it out. The change merges by hand, if at all.
- `escalate`: nothing rules it out, but a person must decide.

The function never acts. Nothing in this repository performs a merge.

## The checks

A change is `blocked` if any of these holds:

| Code                                                                          | Holds when                                                                                                                                                           |
| ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `no-review`, `review-invalidated`, `review-incomplete`                        | No reviewed round exists for this change, or the round is not reported                                                                                               |
| `head-changed`, `merge-base-changed`, `policy-changed`                        | The round covers different commits, or a different trusted policy, than what would merge now                                                                         |
| `merge-disabled`                                                              | `actions.merge.enabled` is not `true`                                                                                                                                |
| `coverage-gaps`                                                               | The panel ran with an accepted gap                                                                                                                                   |
| `escalation-rejected`                                                         | A person rejected an escalation                                                                                                                                      |
| `disqualifying-finding`                                                       | A reported finding at a `disqualifying` severity is not disposed of as `wrong`, `intended` or `not-worth-it`. `accepted` means real and still present, so it blocks. |
| `required-checks-unknown`, `check-missing`, `check-not-green`, `check-failed` | A required check has not passed on the exact head, or any check on the head failed                                                                                   |
| `branch-protection-unknown`, `branch-protection`                              | Branch protection could not be read, or is not satisfied                                                                                                             |
| `target-not-fetched`                                                          | The local target ref, where the policy and merge base were read, is not at the tip the host reports                                                                  |
| `no-rule-matches`                                                             | No merge rule matches. The reason lists why each rule missed.                                                                                                        |

A change goes to a person (`escalate`) if any of these holds:

| Code                                       | Holds when                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `escalation-open`                          | An escalation is open, for example a policy change or an escalation path                                                                                            |
| `needs-judgment`                           | A reported finding is triaged `needs-judgment` and has no disposition                                                                                               |
| `unclassified`, `uncertain-classification` | The change has no category, or its probability is below `thresholds.classify`. Without a category, no rule is checked, so the outcome escalates rather than blocks. |
| `escalation-category`                      | The category is in `escalation.categories`                                                                                                                          |

A classification is evidence for the policy, not permission. A model saying `deps-patch` does not make a change a patch update. The rule checks the dependency changes itself.

## Merge rules

```json
{
  "name": "dependabot-npm-patch",
  "categories": ["deps-patch"],
  "authors": ["dependabot[bot]"],
  "requireVerifiedCommits": true,
  "paths": ["package.json", "package-lock.json"],
  "dependencies": "patch",
  "minApprovals": 0
}
```

A rule matches only if every condition holds:

- The change is classified as one of `categories`.
- The pull request's author, as the host reports it, is one of `authors`. The title and branch name are never read.
- With `requireVerifiedCommits` (the default), every commit was committed and signed by GitHub itself (committer `web-flow`, as Dependabot's commits are), with a verified signature, and was authored by one of `authors`. A verified signature alone is not enough. Someone could sign a commit with their own key and give it the bot's author email, and GitHub would show it as verified and as the bot's. A person pushing a commit onto a bot's branch breaks the match, and so does a pull request with 250 or more commits, because GitHub lists at most 250.
- Every changed path matches `paths`. A rename counts both its old and new paths.
- With `dependencies: "patch"`, every dependency change in `package-lock.json` and `package.json` is a semver patch step, such as `1.2.3` to `1.2.4`, and nothing else changed. None of these match:
  - An added or removed package, a prerelease, or a downgrade.
  - A lockfile entry whose `resolved`, `integrity` or any other field changed without a version change, such as a swapped tarball.
  - A version step that changes the registry host, adds an install script, or changes fields npm does not change for an update.
  - Any `package.json` change outside the dependency sections, such as `scripts` or `overrides`.
  - A range whose operator changed, such as `^1.2.3` to `~1.2.4`, or one that is not a simple `x.y.z`, `^x.y.z` or `~x.y.z`.
  - A missing lockfile, or a lockfile without a `packages` map (lockfile version 1). That is no evidence, not a pass.
- The head has at least `minApprovals` approvals, and at least as many as branch protection requires. Only each reviewer's latest review counts, and only if it is for the current head.

`examples/dependabot-patch.json` is a complete policy built around this rule.

## Facts

The facts come from adapters, observed at decision time:

| Fact                                                                                             | Source                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `head`, `author`, `commits`, `changedPaths`, `checks`, `approvals`, `branchProtection`, `target` | The host adapter's `eligibilityFacts()`: for GitHub, `githubFacts()` in `src/adapters/github.ts`, through `gh api`; for GitLab, `src/adapters/gitlab.ts`, through `glab api`. Both only read. |
| `mergeBase`, `policyDigest`                                                                      | `localFacts()`: the merge base of the target's tip and the head, and the trusted policy's digest with the round's own overrides                                                               |
| `dependencyChanges`                                                                              | `npmDependencyChanges()` in `src/adapters/npm.ts`, from the lockfile diff                                                                                                                     |

Required checks include both check runs and commit statuses. An approval counts only if it is the reviewer's latest review, is for the current head, and the reviewer has write, maintain or admin permission. An approval whose permission cannot be read does not count.

The policy and merge base are read from the review's own target ref, the one `review start` bound. Eligibility blocks if that ref is not at the tip the host reports, so a stale or moved local ref cannot stand in for the real target. Every result records its `factsSource`: `github` or `gitlab` when the harness fetched the facts from that host, `file` when they came from `--facts`. Only fetched facts make a real decision, and `merge dry-run` labels anything else as simulated.

GitHub reports branch protection as satisfied only when `mergeable_state` is `clean`. If the protection settings cannot be read, because the branch has none or the token cannot read them, protection is unknown, and the change is blocked.

### GitLab

GitLab's merge requests, pipelines and approval rules differ from GitHub's pull requests, checks and required reviews. The GitLab adapter maps each one to the same facts, and where GitLab says less than GitHub, the fact is left unknown or not counted, so it can never make a change eligible.

| Fact               | From GitLab                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `head`, `target`   | The merge request's `sha` and `target_branch`, and the target branch's latest commit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `author`           | The merge request author's `username`. `type` is `Bot` or `User` when GitLab says whether the account is a bot, and null otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `commits`          | The merge request's commits. A commit is verified when its signature's `verification_status` is `verified` or `verified_system`; an unsigned commit has the reason `unsigned`. GitLab names a commit's author and committer by name and email, not by account, so both are null. A rule with `requireVerifiedCommits` therefore never matches on GitLab.                                                                                                                                                                                                                               |
| `changedPaths`     | The merge request's diffs, with both the old and new path of a rename.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `checks.runs`      | Each job in the merge request's head pipeline becomes a check run named after the job, and the pipeline itself becomes one more, named `pipeline`. `success` is `completed`/`success`; `failed` is `completed`/`failure`, or `neutral` when the job is allowed to fail; `canceled` is `completed`/`cancelled`; `skipped` is `completed`/`skipped`; `manual` is `waiting`; anything still to run or running has no conclusion. Every run has the pipeline's commit as its `headSha`, so a pipeline on any other commit, such as a merged-results pipeline, does not count for the head. |
| `checks.required`  | `["pipeline"]` when the project allows merging only once the pipeline succeeds, and `[]` otherwise.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `approvals`        | `required` is the sum of the `approvals_required` of every approval rule (GitLab Premium), which is never fewer than GitLab asks for. Without rules, it is the merge request's own `approvals_required`. An approval counts only when the project resets approvals on every push, because only then is it known to be for the current head, and only when the approver has developer access or more. Every other approver is in `ignored` with their access level, or null when it cannot be read.                                                                                     |
| `branchProtection` | Known when the target branch is protected. Satisfied when the merge request's `detailed_merge_status` is `mergeable`, which GitLab reports only when every merge check passes, approval rules included. `mergeableState` is that status.                                                                                                                                                                                                                                                                                                                                               |

A request that fails for any reason other than not found (404) or not allowed (403) is an error, not a missing fact.

## The merge boundary

`prepareMerge({ eligibility, recheck, executor })` is the only path from a decision to a merge:

1. It refuses unless the decision was `eligible`.
2. It refuses unless the executor is a dry run. The harness ships only `dryRunExecutor`.
3. It calls `recheck()`, which must evaluate eligibility again from facts fetched fresh at that moment.
4. It refuses if the fresh outcome is not `eligible`, or if any of these changed: the head, the merge base, the policy digest, the checks, the approvals, the matched rule or the facts' source. Each change is named. Even a harmless-looking change, such as a new approval, needs a new decision.
5. Only then does it call the executor, with the head SHA that was reviewed and rechecked.

A real executor added later must keep this contract. It must pass the reviewed SHA to the host's merge call, so that the host refuses if the head moved in the last moment, and it must never merge any other SHA.

## On the command line

```sh
agent-review eligibility check --repo acme/widgets --key 9 --pr 9 --text
agent-review merge dry-run --repo acme/widgets --key 9 --pr 9
```

With `--pr`, facts come from the code host and the local repository, so fetch the change's head first (`git fetch origin pull/9/head` on GitHub, `git fetch origin merge-requests/9/head` on GitLab). On GitLab, `--pr` takes the merge request's number and `--repo` the project's full path, such as `group/subgroup/app`. The host is chosen from the `origin` remote, the user's configuration and the policy's `host`, as [the policy docs](policy.md#host) describe, and its CLI must be installed and signed in. GitHub on github.com and GitLab, on gitlab.com or a self-hosted instance that `glab` is signed in to, have adapters; GitHub Enterprise is refused with a reason. With `--facts <file>`, they come from a JSON file. `merge dry-run --recheck-facts <file>` uses a second file for the recheck, so you can see what a moved head does.
