# Design

## Context

See proposal.md for why. The facts that shape the approach:

- The harness already drives a review step by step. `review next --json` names the next action and who it waits on, and every command refuses a step that breaks the policy (docs/cli.md, "An agent's loop"). A skill therefore needs no workflow logic of its own.
- Host calls today live in `src/adapters/github.mjs` (117 lines): change state for `gc`, and the facts for `eligibility check`. They call `gh api` through an injectable `api` function, which the tests replace.
- The policy already has `actions.post` (default `false`) in its schema and defaults, and `overrides.mjs` lets a repository lower it but not raise it. No code reads it yet.
- The CLI's state root (`src/cli/state-root.mjs`) already reads an older location when the new one is empty, for the earlier rename from `scalvert`. The library's `defaultStateRoot()` knows only the explicit variable and the default path.
- AGENTS.md forbids a migration that moves or edits old files, and asks first before a stored schema changes.
- The factory is converting the repository to TypeScript (#17). This work starts after that merges, so every new module is TypeScript from its first commit.
- The sandboxed implementer cannot read scalvert/skills, so the lens prompts and rubric text have to be in this repository before the factory starts.

## Goals / Non-Goals

**Goals:**

- Every review behavior the skills relied on comes from this package's CLI or from plain reference text in the skill.
- GitHub and GitLab are equal citizens behind one interface, so a third host is one new adapter.

**Non-Goals:**

- A model runner in the CLI. The agent runs models with its own tools, and the harness records what it reports, as `attested` runs.
- Posting approvals, requesting changes, or merging. Merge eligibility stays with `eligibility check` and people.
- Changing the stored review format. Only the directory it lives in changes.

## Decisions

### The skill teaches the loop, and the harness owns the rules

The skill says to call `review next`, do the step it names, and repeat. The alternative was to restate the workflow in the skill, as the old skills did through a shared partial of 128 lines. That restatement is what drifted, so the skill points at the harness instead and keeps only what the harness cannot know: how to run a model, what a lens looks for, and the rubric for each decision.

### Lenses are copied into each skill, with a test that the copies match

An Agent Skills install copies one skill folder, so a shared folder outside it would be missing. Two copies with an equality test cost little, because the lenses change rarely. A build step that generates the copies was the alternative, and it adds a build to a directory that is otherwise plain Markdown.

### Rubric text lives in the skill, and the harness keeps validating labels

The harness already rejects a label outside `DECISION_KINDS`. The rubric paragraphs tell a model how to choose, and that is prompt text, so it belongs in the skill. A test ties the two together by comparing the labels in `decisions.md` with `DECISION_KINDS`. Printing the rubric from `review next` was considered, and it would put prompt wording in the core, which knows nothing about models today.

### Posting and threads go through the host adapter, not through the skill

If the skill called `gh` itself, nothing would enforce `actions.post`, and every skill would need its own GitLab path. A command in the CLI reads the trusted policy and refuses in code, which follows the AGENTS.md rule that commands check their own preconditions.

### The adapter interface is a typed object, chosen once per command

```ts
interface HostAdapter {
  kind: 'github' | 'gitlab';
  changeState(ref: ChangeRef): ChangeState;
  eligibilityFacts(ref: ChangeRef): HostFacts;
  listThreads(ref: ChangeRef): Thread[];
  reply(ref: ChangeRef, threadId: string, body: string): void;
  resolve(ref: ChangeRef, threadId: string): void;
  submitReview(ref: ChangeRef, review: ReviewDraft): { url: string; threads: LinkedThread[] };
}
```

Each adapter takes an injectable runner for its CLI (`gh` or `glab`), as `githubFacts` takes `api` today, so the contract tests replay recorded responses without a network. The CLI resolves the host once per command from the remote, the user config and the trusted policy, in that order, and passes the adapter down. The core receives `HostFacts` and never sees an adapter.

### GitLab goes through glab, not the REST API

`gh` already handles GitHub sign-in, hosts and tokens, so the GitHub adapter never touches a token. `glab api` gives the GitLab adapter the same property, including self-hosted instances that `glab` is signed in to. Calling the REST API with `fetch` would make the harness store and refresh tokens.

### The state copy is a one-time copy with a marker

On first run the CLI copies the old directory into a temporary sibling, renames the sibling into place, and writes `migrated-from.json` with the source path and the time. A failure before the rename leaves no new directory, so the next run tries again. Reading the old directory in place was the alternative, and it keeps the old path in use with no end date.

### The package name is ptal

`agent-review` is taken on npm by an unrelated package. `ptal` ("please take another look") is free, short enough for `npx ptal`, and close to no other package. A scoped name was rejected because people install scoped CLIs less readily.

## Risks / Trade-offs

- [An old `agent-review` install keeps writing to the old state directory after the copy, and the two drift apart] → The copy runs once, and the warning on every fallback tells the user to remove the old install. The `agent-review` command name inside `ptal` uses the new directory.
- [GitLab parity is wider than one task, and GitLab's approval and pipeline models differ from GitHub's] → The contract test suite defines parity by shape, and each difference in meaning (for example, approval rules against required reviews) is mapped in the adapter, with the mapping documented in docs/eligibility.md.
- [Posting as a reviewer could annoy authors if findings are weak] → `actions.post` defaults to false, a repository can only lower it, and the review never approves or requests changes.
- [Codex may not be installed where the skill runs] → The skill records the slot as failed with the reason, and the harness puts the gap in front of a person instead of passing a one-family review.
- [The rename breaks anyone who scripts against `agent-review`] → The old command name, policy file and environment variables keep working for one release, with warnings.

## Migration Plan

1. The owner approves this change, which includes the `host` schema field.
2. The lens prompts and rubric text are committed to `skills/` by hand, because the sandbox cannot read scalvert/skills.
3. The factory builds the task groups in order, each as its own issue and pull request.
4. The owner renames the GitHub repository to `ptal` and publishes the package. GitHub redirects the old URL.
5. One pull request in scalvert/skills deletes the review code from its bundled CLI, copies the three skills, moves the prose checker into `write-clearly`, keeps the guard hook, and points `land-pull-request` at `ptal threads list`. Installed plugins keep their bundled CLI until they update, so nothing breaks in between.

Rollback before step 4 is reverting the merged pull requests. After publishing, a fix ships as a new version, because npm versions are permanent.
