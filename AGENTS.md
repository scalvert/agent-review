# Working in agent-review

## Layout

- `src/core/` is the harness: policy, workflow, store and decisions. It imports nothing from `src/adapters/` and knows nothing about specific models, agent runtimes or repository hosts. A test enforces this.
- `src/adapters/` holds git, GitHub, runner and classifier adapters. They depend on the core, never the other way.
- `src/cli/` is the `ptal` command (also installed as `agent-review` for one release), built on commander. `src/index.ts` is the library entry point.
- `test/` holds the Vitest tests. `test/boundaries.test.ts` checks the core's imports, and `test/cli-bin.test.ts` pins the command line's output: help and usage errors run as a process with bintastic, and command flows call `main()` in process. Tests run the source in `src/`, not `dist/`.
- `test/` uses only temporary state directories. Never read or write a real review state directory in a test.
- `dist/` is the tsup build output. It is generated; do not edit or commit it.
- `schema/` holds the policy JSON schema, `docs/` the reference docs, `examples/` sample policies, and `scripts/smoke-test-package.mjs` the packed-package smoke test.
- `.sandcastle/` is the factory that implements, reviews and merges the owner's issues.

## Commands

| Command                     | What it does                                                      |
| --------------------------- | ----------------------------------------------------------------- |
| `npm run build`             | Builds `dist/` with tsup.                                         |
| `npm run dev`               | Rebuilds on change.                                               |
| `npm test`                  | Runs the Vitest tests once, against the TypeScript source.        |
| `npm run test:watch`        | Runs Vitest in watch mode.                                        |
| `npm run test:package`      | Packs the package and smoke-tests the result. Needs a build.      |
| `npm run typecheck`         | Type-checks with `tsc --noEmit`.                                  |
| `npm run lint`              | Lints with ESLint. `npm run lint:fix` fixes what it can.          |
| `npm run format:check`      | Checks formatting with Prettier. `npm run format` rewrites.       |
| `npm run test:all`          | Lint, typecheck, build, test and the package smoke test.          |
| `npm run factory`           | Runs the factory over the owner's open issues. Host only.         |
| `npm run factory:login`     | Signs the factory's agents in and checks them. Host only.         |
| `npm run factory:install`   | Installs the factory as a login service on the Mac. Host only.    |
| `npm run factory:uninstall` | Stops the factory service and removes its LaunchAgent. Host only. |
| `npm run sandcastle`        | Implements one issue in a sandbox and opens its PR. Host only.    |
| `npm run review-pr`         | Runs the review agent on a pull request. Host only.               |
| `npm run review:smoke`      | Sends one prompt to each review agent. Calls models. Host only.   |

Run `npm test`, `npm run typecheck`, `npm run lint` and `npm run format:check` before each commit. CI runs the same checks, plus the package smoke test on Node 22 and 24.

## Rules

- Make each change in its own worktree.
- Issues the repository owner opens are implemented by the factory (`npm run factory`). For each one, an agent implements it in a sandbox, the host runs the repository's checks and opens a pull request, a second agent reviews it, the first fixes what the review finds, and the factory merges it once the review approves and CI passes. An issue that does not get there is labeled `needs-human` and left open. Pull requests open ready for review, not as drafts.
- The factory also takes Dependabot's pull requests, after the owner's issues. It merges a patch or minor update that passes CI as it is. For a major update, or one that fails CI, an agent fixes the code on Dependabot's branch, and the result goes through the same review and CI before the merge. An update that adds a runtime dependency, or that the agent cannot get through, is labeled `needs-human`.
- Agents in the sandbox never push, merge or call `gh`. Only the factory, on the host, does those steps.
- Agents in the sandbox change `.sandcastle/` only for an issue the owner labels `factory`.
- Code follows `.sandcastle/craft.md`, the owner's rules for code, comments, tests and prose. The factory's reviewer checks them.
- Releases stay manual: the owner decides when to release.
- Every command that changes state checks its preconditions and fails with a reason. Do not rely on callers to follow instructions.
- Never lose or rewrite review history. Migrations copy; they do not move or edit old files.
- Keep the core free of runtime dependencies unless a pull request explains why one is needed.
- Use version ranges for dependencies, not exact pins.

## Do not release

Releasing is the owner's job. Unless the owner asks for a release:

- Do not run `npm publish`, `npm version`, `release-it` or any release script.
- Do not create or push git tags, or create GitHub releases.
- Do not start a release workflow.
- Do not bump the version in `package.json` or add a release to `CHANGELOG.md`.

## Ask first

- Adding a runtime dependency.
- Changing a stored schema or a JSON output shape that a consumer reads.
- Adding or renaming a public API export or a CLI command, option or name.

## Never

- Give the harness's own code a way to merge. It decides eligibility and ships only a dry-run executor; merging this repository's pull requests is the factory's job, not the package's.
- Publish a package to a registry, tag or release, unless the owner asks for that release.
- Put credentials, private repository details or company-internal names in code, tests, fixtures or docs.
