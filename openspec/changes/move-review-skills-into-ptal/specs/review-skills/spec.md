# Spec Delta

## Purpose

The skills that teach an agent to run a review with this CLI. They hold only what the CLI cannot: how to run a reviewer on a given model, what each lens looks for, how to make each recorded judgment, and when to hand off to a person.

## ADDED Requirements

### Requirement: The skills drive the review through review next

The `self-review` and `code-review` skills SHALL tell the agent to ask `ptal review next --json` for the next step, to do that step, and to repeat until the review waits on a person or is done. They SHALL NOT restate the workflow's order or rules, which the harness owns.

#### Scenario: The review waits on a person

- **WHEN** `review next` reports that the review waits on a human
- **THEN** the skill tells the agent to show the user `ptal inbox` and stop

### Requirement: The two review skills differ only in what they may change

The `self-review` skill SHALL allow the agent to fix findings triaged `agent-fixable` in a separate commit on the branch under review. The `code-review` skill SHALL NOT change the code under review.

#### Scenario: Reviewing someone else's pull request

- **WHEN** the `code-review` skill finishes with confirmed findings
- **THEN** no commit is made, and the findings are reported or posted

### Requirement: The second model family is Codex

The review skills SHALL tell the agent to run reviewer slots and verifications that need another model family with `codex exec`, and to record each result with `review run` or `review decide`, naming the model and family that ran it.

#### Scenario: Codex is not installed

- **WHEN** a slot needs a second family and `codex` is not on the path
- **THEN** the skill tells the agent to record the slot as `failed` with the reason, so the harness shows the gap to a person

### Requirement: Lens prompts ship with each review skill

Each of `self-review` and `code-review` SHALL carry a `lenses/` directory with the eight lens prompts (api-compat, correctness, data, docs, security, spec-fit, taste and tests) as Markdown. A test SHALL fail when the two copies differ.

#### Scenario: One copy is edited

- **WHEN** `skills/self-review/lenses/security.md` changes and `skills/code-review/lenses/security.md` does not
- **THEN** the test suite fails and names the file

### Requirement: Decision rubrics ship as reference text

Each review skill SHALL carry a `decisions.md` that defines the labels for finding-verification, finding-severity, finding-triage and finding-origin. A test SHALL fail when a label in `decisions.md` is not one the harness accepts for that kind, or when the harness accepts a label that `decisions.md` does not define.

#### Scenario: The harness adds a label

- **WHEN** a new severity label is added to the harness's decision kinds
- **THEN** the test suite fails until `decisions.md` defines it

### Requirement: Skill text names only real commands

A test SHALL parse every `SKILL.md` under `skills/` and fail when it names a `ptal` command, subcommand or flag that the CLI does not define.

#### Scenario: A command is renamed

- **WHEN** a skill still says `ptal review start --since` after the flag is removed
- **THEN** the test suite fails and names the skill, the line and the flag

### Requirement: address-review-comments answers threads through the CLI

The `address-review-comments` skill SHALL read open threads with `ptal threads list`, verify each claim against the code before changing anything, and answer with `ptal threads reply` and `ptal threads resolve`. It SHALL NOT post a top-level comment.

#### Scenario: A claim that is not a problem

- **WHEN** the agent shows that a reviewer's claim cannot happen
- **THEN** it changes no code, replies with the line or test that shows it, and resolves the thread
