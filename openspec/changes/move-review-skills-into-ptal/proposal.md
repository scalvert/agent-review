# Proposal

## Why

The review skills in scalvert/skills do not use this repository's CLI directly. They call a second `agent-review` CLI of about 3,700 lines that the skills repository bundles into each skill. Most of that code serves review work that belongs here, and some of it duplicates this repository's store outright: the v1 findings ledger is 763 lines, and a 331-line bridge shows harness reviews in the old ledger's shape. Because the skill text and the commands it calls live in different repositories, they drift apart, and nobody reviewing either repository sees the whole system.

This change makes this repository the one place for review. It ships skills that only teach an agent how to use this CLI, adds the host commands those skills need, and publishes the package on npm under a name an agent can run with `npx`. The skills repository then deletes everything that served review.

## What Changes

- **BREAKING** The package is renamed from `agent-review` to `ptal` and is published on npm, so skills run `npx ptal`. The `agent-review` command name stays for one release. The policy file becomes `ptal.json`, the environment variables become `PTAL_*`, and the state directory becomes `~/.local/state/ptal`.
- On first run, `ptal` copies an existing `agent-review` state directory into its own and leaves the original untouched. `ptal migrate` renames a repository's policy file for the owner to commit. The old file name and the old environment variable names are still read, with a warning.
- Three skills ship in the package under `skills/`: `self-review`, `code-review` and `address-review-comments`. Each teaches the agent to drive a review with `ptal review next`, carries its own copy of the eight lens prompts, and carries the four decision rubrics (verification, severity, triage and origin) as reference text. The skills tell the agent to run the second model family with Codex.
- A host adapter interface has a GitHub version and a new GitLab version at full parity: pull request or merge request state, eligibility facts, review threads and posting. The host is detected from the git remote. A user configuration file sets a default, and the repository's policy file overrides it.
- New commands go through the host adapter. `review post` submits one comment-only review with a comment on the line of each reported finding, and refuses unless the trusted policy sets `actions.post`. `threads list`, `threads reply` and `threads resolve` read and answer review threads, and the two that write also need `actions.post`.
- **BREAKING** for the skills repository only: it deletes its bundled CLI's review code, copies the three skills from this package, keeps its permission guard hook as a standalone hook, and moves the prose checker into the `write-clearly` skill.

## Capabilities

### New Capabilities

- `distribution`: the npm package name, the command names, and the skills that ship inside the package.
- `legacy-migration`: how state, policy files and environment variables from `agent-review` reach `ptal` without losing or rewriting review history.
- `review-skills`: the three skills, their lens and rubric reference files, and the check that keeps the skill text in step with the CLI.
- `host-adapters`: the interface every code host implements, the GitHub and GitLab versions, and how the host for a repository is chosen.
- `review-posting`: posting a review's reported findings as line comments, gated by the trusted policy.
- `review-threads`: listing, replying to and resolving review threads on a pull request or merge request.

### Modified Capabilities

None. The repository has no specs yet.

## Impact

- Code: `src/adapters/` gains a host interface and a GitLab adapter, and the GitHub adapter moves behind the interface. The CLI gains `review post`, `threads` and `migrate`. The CLI's state root learns the new directory and the copy from the old one.
- Schema: the policy schema gains a `host` field. AGENTS.md asks for approval before a stored schema changes, and approving this proposal is that approval.
- Package: `package.json` changes its name, drops `private`, adds a `ptal` bin, and adds `skills` to `files`.
- Dependencies: no new runtime dependency. GitLab calls go through the `glab` CLI, as GitHub calls go through `gh`.
- The skills repository (scalvert/skills): a pull request after the `ptal` release removes `cli/` except the guard and the prose checker, copies the three skills, and repoints `land-pull-request` at `ptal threads list`.
- Out of scope: switching the factory's own reviewer (`.sandcastle/review.ts`) to these skills. That is a later change.
