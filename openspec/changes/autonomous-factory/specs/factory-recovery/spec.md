# Spec Delta

## Purpose

What the factory does with flaky checks, failed runs and issues too large for one pull request, so that routine failures do not wait for a person.

## ADDED Requirements

### Requirement: A flake becomes its own issue

When a check fails and then passes on a rerun of the same commit, the factory SHALL file an issue named for the failing test, with the failed log and the commit, and SHALL implement that issue before any other eligible issue. The pull request that hit the flake SHALL merge when everything else it needs has passed.

#### Scenario: A test fails once

- **WHEN** a test fails on a pull request and passes on the rerun of the same commit
- **THEN** a flake issue is filed, the pull request merges, and the flake issue is the next one implemented

### Requirement: A failed run is retried from main

When an implementation or a fix does not land, the factory SHALL delete the issue's branch and retry once from the current main, with the earlier attempt's summary as context.

#### Scenario: The first attempt fails

- **WHEN** the implementer stops without opening a pull request
- **THEN** the factory retries once from main, and labels nothing yet

### Requirement: An issue that fails twice is split

When the retry also fails, the factory SHALL split the issue into two or three issues, each with a "Done when" line and `Depends on` links, file them, and close the original with links to them. An issue that came from a split SHALL NOT be split again; it SHALL get `needs-human`.

#### Scenario: A split piece fails

- **WHEN** an issue that came from a split fails twice
- **THEN** it is labeled `needs-human` and the owner is alerted
