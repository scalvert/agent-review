# Spec Delta

## Purpose

Reading and answering the review threads on a pull request or merge request through the host adapter, so that skills which address review comments work the same on GitHub and GitLab.

## ADDED Requirements

### Requirement: threads list reads open threads

`ptal threads list --repo <owner/repo> --key <number>` SHALL print every unresolved review thread with its ID, file, line, author and comments, as text by default and as JSON with `--json`. It SHALL be read-only and SHALL NOT need `actions.post`.

#### Scenario: Listing threads as JSON

- **WHEN** a pull request has two unresolved threads and one resolved thread, and the user runs `ptal threads list --json`
- **THEN** the output is a JSON array of the two unresolved threads, each with `id`, `path`, `line`, `author` and `comments`

### Requirement: Replying and resolving need the policy's consent

`ptal threads reply` and `ptal threads resolve` SHALL refuse unless the trusted policy sets `actions.post` to `true`. `threads reply` SHALL read its text from `--body-file`, with `-` for standard input, so that text never passes through a shell string.

#### Scenario: Replying when posting is off

- **WHEN** `actions.post` is false and an agent runs `ptal threads reply --thread T1 --body-file reply.md`
- **THEN** nothing reaches the host, and the command exits non-zero with the policy's source

### Requirement: A thread that changed is not answered blindly

`threads reply` and `threads resolve` SHALL accept `--expect-comments <n>` and SHALL refuse when the thread has a different number of comments, so an agent does not answer a thread that moved on since it read it.

#### Scenario: Someone replied in the meantime

- **WHEN** the agent read a thread with two comments, a person added a third, and the agent runs `threads resolve --thread T1 --expect-comments 2`
- **THEN** the thread stays open, and the command says that it now has three comments
