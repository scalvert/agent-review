# Spec Delta

## Purpose

The single interface through which the harness asks a code host for facts and sends it writes, with a GitHub and a GitLab version, and the rules that choose which host and CLI a repository uses.

## ADDED Requirements

### Requirement: Every host call goes through one interface

Every call the harness makes to a code host SHALL go through one adapter interface that covers change state, eligibility facts, listing threads, replying to and resolving a thread, and submitting a review with line comments. The core SHALL NOT import an adapter.

#### Scenario: The core stays host-free

- **WHEN** the boundaries test scans `src/core/`
- **THEN** no module there imports from `src/adapters/`

### Requirement: GitHub and GitLab are at parity

A GitHub adapter that uses `gh` and a GitLab adapter that uses `glab` SHALL each implement every call in the interface.

#### Scenario: gc on a GitLab repository

- **WHEN** `ptal gc` runs for a review whose repository is on GitLab and whose merge request is merged
- **THEN** the work directory is reported `done`, as it would be for a merged GitHub pull request

#### Scenario: Eligibility on GitLab

- **WHEN** `ptal eligibility check` runs on a GitLab merge request whose pipeline failed
- **THEN** the result is `blocked` and names the failed job, as it would for a failed GitHub check

### Requirement: Adapters share one contract test suite

The same contract tests SHALL run against both adapters with recorded host responses, and SHALL fail when either adapter returns a different shape for the same situation.

#### Scenario: An adapter omits a field

- **WHEN** the GitLab adapter's eligibility facts lack `requiredApprovals`
- **THEN** the contract tests fail for GitLab and name the field

### Requirement: The host is chosen by remote, user config, then repository policy

The CLI SHALL choose the host and its CLI in this order, with later sources winning: detection from the `origin` remote's URL, the user configuration file `~/.config/ptal/config.json`, then the `host` field in the repository's trusted policy. The policy schema SHALL define `host` with a `kind` of `github` or `gitlab`, an optional `cli` command, and an optional `url` for a self-hosted instance.

#### Scenario: A self-hosted GitLab remote

- **WHEN** the remote is `git@gitlab.example.com:team/app.git` and nothing is configured
- **THEN** detection cannot tell the host, and the command refuses with a reason that shows the `host` field to set

#### Scenario: The repository overrides the user

- **WHEN** the user configuration says `github` for a repository and its trusted policy says `gitlab` with `cli: glab`
- **THEN** the CLI uses GitLab through `glab`

### Requirement: A missing host CLI is a clear refusal

When the chosen host CLI is not on the path, or is not signed in, a command that needs the host SHALL refuse with the CLI's name and the command that signs in. Commands that do not need the host SHALL still run.

#### Scenario: glab is not installed

- **WHEN** `ptal threads list` runs for a GitLab repository and `glab` is missing
- **THEN** it exits non-zero and says that `glab` is needed and how to sign in, and `ptal review status` for the same review still works
