---
name: self-review
description: Review your own branch before you open or merge a pull request. Runs independent reviewers on at least two model families through the ptal review harness, verifies every finding, fixes the findings that have one clear answer in a separate commit, and lists the findings that need your judgment. Use when asked to self-review, check my changes, review my branch, review before I open a PR, or get a branch ready to merge.
---

# Self-review

Input: the current branch, with its work committed. Output: a report in this conversation, at most one commit with the agent-fixable fixes, and the review's history in the `ptal` harness.

For someone else's pull request, use `code-review`. To answer comments on your own pull request, use `address-review-comments`.

## What this skill may change

- It may add one commit to the branch under review, holding the fixes for findings triaged `agent-fixable`, kept apart from the work it reviews.
- It never pushes, posts, approves or merges. Ask the user before any of those, and name the exact action.
- It never edits the review's files by hand. The harness owns them.

## The harness runs the review

`ptal` records every step and refuses a step that breaks the repository's policy, with every reason. The workflow's order and rules live in the harness, not in this skill. Fix what a refusal names and run the command again. Never work around a refusal.

Run `ptal` with `npx ptal` when it is not installed. Run every command from the repository root. In the commands below, `<repo>` is `owner/name`, `<key>` is the branch name, and `<skill>` is the folder that holds this SKILL.md. Pass `--actor agent:<runtime>`, such as `agent:claude-code`, to every command that changes the review. Output is JSON; a refused step exits 1 and prints its reasons on stderr.

Some steps are a person's call, and the harness refuses them from an `agent:` actor. Pass `--actor human:<name>` only to record a decision the user made in this conversation, and only that decision. Never decide one yourself and record it as theirs.

## The loop

Ask the harness for the next step, do it, and ask again:

```sh
ptal review next --repo <repo> --key <key> --json
```

It prints `status`, `waitingOn` and `action`. Do what `action.do` names, as below, then run `ptal review next` again. Stop when `waitingOn` is `human` or `action` is null.

### start

```sh
ptal review start --repo <repo> --key <key> --head HEAD --actor <actor>
```

Add `--depth quick` or `--depth deep` when the user asks for one. `--target` defaults to the remote's default branch; pass `--target origin/<base>` for a branch that merges elsewhere. Tell the user the depth `review start` chose in one line. When it refuses with `round-cap`, stop: tell the user the change has had that many reviews and suggest the author step back and reconsider the approach.

### run

`action.slots` lists the reviewer slots. Run one reviewer per slot, each with a fresh context, on its own. A reviewer sees the diff from the round's merge base to its head (both in `ptal review status --repo <repo> --key <key>`), the repository, the repository's `AGENTS.md` and `REVIEW.md`, and its lens. Do not review a slot yourself instead.

Each slot names a lens. Its prompt is `<skill>/lenses/<lens>.md`. Give each reviewer that prompt and ask for a JSON array of findings, each with `title`, `file`, `line`, `precondition`, `scenario`, `evidence`, `class` (the kind of bug, in kebab-case), `instances` (other places with the same mistake, as `{ "file", "line" }`) and, for taste, `axiom`.

The panel needs at least two model families (`action.requirements`; `action.familiesSoFar` shows what it has). Run the second family with Codex:

```sh
codex exec --sandbox read-only --model <model> --output-last-message <findings file> - < <prompt file>
```

Write the prompt to a file first, so nothing from the diff passes through a shell string. Run the other slots as subagents on your own model. Wait for every reviewer before the next step, and never end your turn while one is running.

Record each slot, including one that found nothing, with the model and its family as `provider/model`, such as `openai/gpt-5` for Codex:

```sh
ptal review run --repo <repo> --key <key> --slot <slot> --status ok --model <provider/model> --findings <findings.json> --head HEAD --actor <actor>
```

When a reviewer fails, or `codex` is not on the path, record the slot with `--status failed --reason "<why>"`. Retry a failure that may pass. Never fill a second-family slot with your own family. Only a person can let the panel go ahead without a slot, so the harness shows the gap to them.

### advance

```sh
ptal review advance --repo <repo> --key <key> --actor <actor>
```

Before you advance, merge candidates that share a root cause (same file, nearby lines, same failing scenario) into the clearest one, by the numbers in `ptal review status`:

```sh
ptal review merge --repo <repo> --key <key> --into <n> --duplicates <n,n> --actor <actor>
```

Merge only true duplicates. Two bugs on one line stay separate.

### verify, verify-again and decide

Each entry in `action.findings` names a candidate, its author and `verifierMust`: the model or family the decision may not come from. Start a fresh verifier on a model that meets it, with Codex when that is the other family. Give it the finding, the diff, and the section of `<skill>/decisions.md` for the kind to decide. The verifier reads the code itself. Record each answer:

```sh
ptal review decide --repo <repo> --key <key> --candidate <n> --kind <kind> --label <label> --probability <0..1> --rationale-file <file> --verifier-model <provider/model> --head HEAD --actor <actor>
```

`--kind` is `finding-verification`, `finding-severity`, `finding-triage` or `finding-origin`, and `decide` lists which each finding still needs. Record what each verifier says, even when it is unsure, and never look for another verifier to raise a low number. When two verifiers disagree, the harness sends the finding to a person.

### classify

Pick one of `action.categories` for the change and record it with `ptal review classify`, passing `--category`, `--probability`, `--rationale`, `--classifier-model` and `--head`.

### report

```sh
ptal review report --repo <repo> --key <key> --actor <actor>
```

The next `ptal review next` carries the report: each finding's number `n` and `section`. `ptal review status` gives each finding's title, place, scenario and decisions.

### Waiting on a person

When `waitingOn` is `human`, show the user `ptal inbox --text` and stop. Each line says what the person must decide. Give them the command for it, and record their decision only when they make it in this conversation.

## Fix the agent-fixable findings

For each reported finding triaged `agent-fixable`:

1. Make the smallest change that fixes it. Do not refactor nearby code.
2. Add or update a test when the finding is about behavior.
3. Run the repository's checks from `AGENTS.md`.

Put the fixes in one commit, separate from the work it reviews, with a message about what the fixes change and one line per fix in the body. Leave the review out of the message: no finding numbers, models or rounds. If the checks fail and the fix is not clear, revert it and list the finding as needing judgment. Then record each fix:

```sh
ptal review dispose --repo <repo> --key <key> --finding <n> --as fixed --actor <actor>
```

A finding triaged `needs-judgment` is the user's call. List it with the choice to make and the option you recommend.

## The report

Lead with the verdict, then the findings by section, each starting with its number in bold, such as `**2.**`, as its own paragraph. Leave out empty sections.

```markdown
**Verdict:** Needs changes: 1 blocker, 2 should fix. <One sentence that says why.>

**Blockers**

**1.** `path/file.ts:42` <title>. <scenario>. <evidence>. Also at `path/other.ts:7`.

**Should fix** / **Pre-existing** (not from this change) / **Smaller items** (at most 5)

**Needs your judgment**

**Checked:** <depth> review: <lenses>, on <model families>, at <short head>. <What you ran.>
**Not checked:** <what a reader might assume you covered but you did not>.
```

Put code in backticks. Use plain words, short sentences and active voice. Report only what the harness reported.

## Done when

- `ptal review next` waits on a person or has no action.
- The fix commit exists, or no finding was `agent-fixable`.
- The report is in this conversation, with every `needs-judgment` finding listed.
- Nothing was pushed, posted or merged without the user's approval.
