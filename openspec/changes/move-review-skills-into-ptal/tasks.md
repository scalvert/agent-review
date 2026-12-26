# Tasks

Each numbered group becomes one issue for the factory, in this order, after #17 (the TypeScript conversion) merges. Group 1 is done by hand on the host, because the sandbox cannot read scalvert/skills.

## 1. Source text from scalvert/skills (by hand)

- [x] 1.1 Copy the eight lens prompts from `scalvert/skills` `cli/src/lenses/` into `skills/self-review/lenses/` and `skills/code-review/lenses/`. Verify: both directories hold the same eight files, byte for byte.
- [x] 1.2 Write `skills/self-review/decisions.md` and `skills/code-review/decisions.md` from the four rubric paragraphs in `scalvert/skills` `cli/src/classify.mjs` (verification, severity, triage and origin). Verify: every label in `src/core/workflow/kinds` appears in the file under its kind.
- [x] 1.3 Copy the current `self-review`, `code-review` and `address-review-comments` SKILL.md files, with their partials expanded, into `openspec/changes/move-review-skills-into-ptal/reference/` as the starting text for group 7. Verify: the three files exist and contain no `{{>` partial markers.

## 2. Host adapter interface and GitHub adapter

- [x] 2.1 Define the `HostAdapter` interface and the `ChangeRef`, `HostFacts`, `Thread` and `ReviewDraft` types in `src/adapters/host.ts`. Verify: typecheck passes and `test/boundaries` still shows the core importing no adapter.
- [x] 2.2 Move `pullState` and `githubFacts` behind a GitHub adapter that implements `changeState` and `eligibilityFacts`, with no change in behavior. Verify: the existing eligibility and gc tests pass unchanged.
- [x] 2.3 Add `listThreads`, `reply`, `resolve` and `submitReview` to the GitHub adapter through `gh api graphql`, with an injectable runner. Verify: unit tests with recorded responses cover each call and its error paths.
- [x] 2.4 Add a contract test suite that any adapter must pass, and run it against the GitHub adapter. Verify: the suite passes for GitHub and fails when a required field is removed.

## 3. Host selection and the policy's host field

- [x] 3.1 Add `host` (`kind`, optional `cli`, optional `url`) to `schema/policy-v1.schema.json`, validation and docs/policy.md. Verify: a policy with `host.kind: "bitbucket"` is refused with a reason.
- [x] 3.2 Resolve the host from the `origin` remote, then `~/.config/ptal/config.json`, then the trusted policy, with later sources winning. Verify: tests cover each source winning, an unknown self-hosted remote refusing with the field to set, and a missing CLI refusing with the sign-in command.

## 4. GitLab adapter

- [x] 4.1 Implement `changeState` and `eligibilityFacts` for GitLab through `glab api`, mapping pipelines to check results and approval rules to required approvals, and document the mapping in docs/eligibility.md. Verify: the contract suite passes for these calls with recorded GitLab responses.
- [x] 4.2 Implement `listThreads`, `reply`, `resolve` and `submitReview` for GitLab discussions. Verify: the full contract suite passes for GitLab.

## 5. Posting and threads commands

- [x] 5.1 Add `ptal review post`, which refuses unless `actions.post` is true and the review is reported at the current head, submits one comment-only review, and records each thread as `review link` does. Verify: tests cover the refusals, a finding with no changed line going to the body, no internal finding numbers in line comments, and a second run printing the first URL without posting.
- [x] 5.2 Add `ptal threads list`, `threads reply` (with `--body-file` and `-` for stdin) and `threads resolve`, with `--expect-comments` on the two that write and an `actions.post` check. Verify: tests cover each command, the policy refusal, and the moved-thread refusal; bintastic tests cover the help text.

## 6. Rename to ptal and migration

- [x] 6.1 Rename the package to `ptal`, remove `private`, add the `ptal` bin and keep `agent-review` as a second bin. Verify: `npm pack --dry-run` lists both bins, and a bintastic test runs each name.
- [x] 6.2 Read `ptal.json`, falling back to `agent-review.json`, and `PTAL_ACTOR` and `PTAL_STATE_DIR`, falling back to the old names, with one warning per fallback. Verify: tests cover each fallback, both policy files present, and the warnings.
- [x] 6.3 Copy the old state directory once on first run through a temporary sibling and a rename, and write `migrated-from.json`. Verify: a test checks that old files keep their bytes and modification times, that a second run copies nothing, and that a failure leaves no new directory.
- [x] 6.4 Add `ptal migrate`, which stages `git mv agent-review.json ptal.json` and refuses with a reason when it cannot. Verify: tests cover the rename and each refusal.
- [x] 6.5 Update README, docs and examples to the new names. Verify: `grep -rn "agent-review" docs README.md examples` finds only the migration notes.

## 7. The three skills

- [ ] 7.1 Write `skills/self-review/SKILL.md` and `skills/code-review/SKILL.md` from the reference text in group 1, cut down to the `review next` loop, running the second family with `codex exec`, the lens and decision files, the handoff to a person, and what each skill may change. Verify: each skill names only commands that exist (task 7.4).
- [ ] 7.2 Write `skills/address-review-comments/SKILL.md` on `ptal threads list`, `threads reply` and `threads resolve`. Verify: as in 7.1.
- [ ] 7.3 Add `skills` to `files` in `package.json`. Verify: `npm pack --dry-run` lists the three SKILL.md files.
- [ ] 7.4 Add the tests that the lens copies match, that `decisions.md` matches the harness's decision kinds, and that every `ptal` command and flag in a SKILL.md exists in the CLI. Verify: each test fails when its condition is broken on purpose, then passes.

## Workflow follow-up

- The owner renames the GitHub repository to `ptal` and publishes the package.
- A pull request in scalvert/skills, done on the host after the release: delete the review code from `cli/` (ledger, harness bridge, pin, model plan, capabilities, lens runner, rubrics, threads), keep the permission guard as a standalone hook, move the prose checker into `write-clearly` as a dependency-free script, copy the three skills from the `ptal` package, and point `land-pull-request` at `ptal threads list`.
- A later change switches `.sandcastle/review.ts` to the `code-review` skill.
- Archive this change with `openspec archive move-review-skills-into-ptal` once the groups merge.
