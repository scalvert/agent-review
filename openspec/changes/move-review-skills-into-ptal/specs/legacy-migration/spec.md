# Spec Delta

## Purpose

How state, policy files and environment variables from the `agent-review` name reach `ptal`, so that renaming the tool never loses or rewrites review history.

## ADDED Requirements

### Requirement: State is copied once and never moved

When the `ptal` state directory holds no reviews and the `agent-review` state directory does, the CLI SHALL copy the old directory's contents into the new one before it runs the command, and SHALL write a marker that records the copy. It SHALL NOT change, move or delete any file in the old directory. An explicit `PTAL_STATE_DIR` turns the copy off.

#### Scenario: First run after the rename

- **WHEN** `~/.local/state/agent-reviews` holds reviews, `~/.local/state/ptal` does not exist, and the user runs any `ptal` command
- **THEN** `~/.local/state/ptal` holds a copy of every review, a marker records the copy and its source, the command runs against the new directory, and every file in the old directory has the same bytes and modification time as before

#### Scenario: The copy does not repeat

- **WHEN** the marker exists and the user runs `ptal` again
- **THEN** nothing is copied, even if the old directory has changed since

#### Scenario: A failed copy leaves nothing half done

- **WHEN** the copy fails partway, for example because the disk is full
- **THEN** the command exits non-zero with the reason, no marker is written, and the new directory is removed so the next run tries again

### Requirement: Old names are still read

The CLI SHALL read `ptal.json` as the policy file, and SHALL read `agent-review.json` when `ptal.json` is absent at the same ref. It SHALL read `PTAL_ACTOR` and `PTAL_STATE_DIR`, and SHALL fall back to `AGENT_REVIEW_ACTOR` and `AGENT_REVIEWS_STATE_DIR`. Each fallback SHALL print one warning to standard error that names the new name.

#### Scenario: A repository that has not migrated

- **WHEN** the base branch has `agent-review.json` and no `ptal.json`
- **THEN** the trusted policy is read from `agent-review.json` and a warning suggests `ptal migrate`

#### Scenario: Both policy files exist

- **WHEN** the base branch has both files
- **THEN** `ptal.json` is the trusted policy, and a warning says that `agent-review.json` is ignored

### Requirement: ptal migrate renames the policy file

`ptal migrate` SHALL rename `agent-review.json` to `ptal.json` in the working tree with `git mv` and SHALL NOT commit. It SHALL refuse with a reason when `ptal.json` already exists, when there is no `agent-review.json`, or when the working tree is not a git repository.

#### Scenario: Migrating a repository

- **WHEN** the user runs `ptal migrate` in a repository with `agent-review.json`
- **THEN** `git status` shows the rename staged, and nothing is committed
