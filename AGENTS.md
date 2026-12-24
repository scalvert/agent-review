# Working in agent-review

## Layout

- `src/core/` is the harness: policy, workflow, store and decisions. It imports nothing from `src/adapters/` and knows nothing about specific models, agent runtimes or repository hosts. A test enforces this.
- `src/adapters/` holds git, GitHub, runner and classifier adapters. They depend on the core, never the other way.
- `test/` uses only temporary state directories. Never read or write a real review state directory in a test.

## Rules

- Make each change in its own worktree.
- Issues the repository owner opens are implemented by the factory (`npm run factory`). For each one, an agent implements it in a sandbox, the host runs the repository's checks and opens a pull request, a second agent reviews it, the first fixes what the review finds, and the factory merges it once the review approves and CI passes. An issue that does not get there is labeled `needs-human` and left open. Pull requests open ready for review, not as drafts.
- Agents in the sandbox never push, merge or call `gh`. Only the factory, on the host, does those steps.
- Releases stay manual: the owner decides when to release.
- Every command that changes state checks its preconditions and fails with a reason. Do not rely on callers to follow instructions.
- Never lose or rewrite review history. Migrations copy; they do not move or edit old files.
- Keep the core free of runtime dependencies unless a pull request explains why one is needed.

## Ask first

- Adding a runtime dependency.
- Changing a stored schema or a JSON output shape that a consumer reads.

## Never

- Give the harness's own code a way to merge. It decides eligibility and ships only a dry-run executor; merging this repository's pull requests is the factory's job, not the package's.
- Publish a package to a registry, tag or release, unless the owner asks for that release.
- Put credentials, private repository details or company-internal names in code, tests, fixtures or docs.
