# ptal

A code review harness that people and AI agents run through the same commands.

The harness owns the review lifecycle, the evidence each step needs, the repository's review policy, and what actions are allowed. Models supply the judgments: findings, verification, severity and classification. Each command checks its preconditions and refuses with a reason. So a skipped step is an error, not a prompt someone forgot to follow.

## What it enforces

- **Steps happen in order, on the right commit.** A review is bound to a head and a target. A run or decision for another commit is refused, and a new head starts a new round.
- **Independent verification.** A finding is verified, rated and triaged by a different model than the one that found it, and by default a different model family. When verifiers disagree, a person decides.
- **People keep the calls that matter.** Only a person can clear a blocker, settle a dispute, change a change's classification or resolve an escalation.
- **The policy comes from the target branch.** A pull request cannot weaken its own review policy. A stricter policy added after the branch was cut still applies.
- **History is kept.** Every step is an event in an append-only log, with who did it and on what evidence. Parallel agents can write at once without losing updates.
- **Merging stays a human decision.** `eligibility check` and `merge dry-run` say whether a change could merge and why. Nothing in this package merges.

## Status

Version 0.3. The design is settled, but it has had little use outside one person's work, and the JSON output and policy format may change before 1.0. [scalvert/skills](https://github.com/scalvert/skills) bundles it into its review skills.

The package is named `ptal` ("please take another look"). Once the owner publishes a release under that name, run it with `npx ptal`, or install it:

```sh
npm install ptal
```

## Quick start

```sh
ptal review start --repo acme/widgets --key 7 --head HEAD --actor human:you
ptal review next --repo acme/widgets --key 7
```

`review next` says what the review needs next and who it waits on: an agent or a person. Run the step it names, then ask again. [docs/cli.md](docs/cli.md) walks through a full review, as an agent and as a person.

## Docs

- [CLI](docs/cli.md): the commands, with walkthroughs.
- [Workflow](docs/workflow.md): states, steps, independence and retries.
- [Policy](docs/policy.md): `ptal.json`, and why a change cannot weaken it.
- [Eligibility](docs/eligibility.md): merge rules, such as Dependabot patch updates, and the dry run.
- [Store](docs/store.md): the event log, locking, work directories and gc, and the v1 import.

## Migrating from agent-review

The package used to be named `agent-review`. Everything from that name keeps working for one release, with a warning on stderr that names the new one:

- The `agent-review` command is installed too, and runs the same program as `ptal`.
- The policy file is `ptal.json`. Without it, `agent-review.json` at the same ref is read. Run `ptal migrate` to stage `git mv agent-review.json ptal.json`, then review and commit it. With both files, `agent-review.json` is ignored.
- `PTAL_ACTOR` and `PTAL_STATE_DIR` replace `AGENT_REVIEW_ACTOR` and `AGENT_REVIEWS_STATE_DIR`.
- State moves from `~/.local/state/agent-reviews` to `~/.local/state/ptal`. The first `ptal` command copies the old directory once and records the copy in `migrated-from.json`. The old directory is never changed, so remove any older `agent-review` install: it would keep writing there.

## Limits

- Independence is checked on the model each caller declares. The harness cannot tell when two names are the same model.
- Probabilities from models are not calibrated. Thresholds in the policy are settings, not guarantees.
- Locking covers writers on one machine, not a shared network directory.

## Develop

```sh
npm test
```

Node 22 or later. The package has no runtime dependencies. See [AGENTS.md](AGENTS.md) for the rules contributors and agents follow.

## License

MIT
