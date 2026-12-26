# Spec Delta

## Purpose

The rules that make the factory's code match the owner's standards, and the review that enforces them.

## ADDED Requirements

### Requirement: Implementer and reviewer share the craft rules

`.sandcastle/craft.md` SHALL hold the owner's rules for code, comments, tests and prose in this repository, and both the implementer's and the reviewer's prompts SHALL include it. It SHALL contain no private or company-internal details.

#### Scenario: A comment narrates history

- **WHEN** a change adds a comment that describes what an earlier version did instead of why the code is the way it is
- **THEN** the reviewer reports it as a finding against `craft.md`

### Requirement: No check passes by hiding a failure

The reviewer SHALL block a change that makes a check pass by adding a timeout, a skip, a retry, a loosened assertion or a deleted test. The factory's CI feedback SHALL NOT suggest any of these as a fix.

#### Scenario: A test gets a longer timeout

- **WHEN** a change raises a test's timeout so that CI passes
- **THEN** the reviewer requests changes and names the cause it should fix instead

### Requirement: The reviewer is independent of the implementer

The reviewer SHALL run on a different model family from the implementer. A change that touches a stored schema, the CLI's output or `.sandcastle/` SHALL get a second reviewer, and SHALL merge only when both approve.

#### Scenario: A schema change

- **WHEN** a pull request changes a file under `schema/`
- **THEN** two reviewers on different model families review it, and either one can block the merge
