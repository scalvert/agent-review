# Spec Delta

## Purpose

When the factory interrupts the owner, and where it reports everything else.

## ADDED Requirements

### Requirement: The owner is alerted only for taste, a release, or a broken factory

The factory SHALL alert the owner when a change needs taste, when a release is ready, or when the factory itself cannot run. A change needs taste when its issue says the owner decides, or when it needs something on AGENTS.md's "Ask first" list or a new public API or command name. Every other outcome SHALL go only to the status issue.

#### Scenario: A change needs a new runtime dependency

- **WHEN** the implementer finds that an issue needs a new runtime dependency
- **THEN** the factory opens the pull request as a draft with the question at the top, labels the issue `needs-taste`, alerts the owner, and goes on to the next issue

#### Scenario: A routine merge

- **WHEN** a pull request merges after review and CI
- **THEN** the status issue records it and the owner gets no alert

### Requirement: A release alert fires once

The factory SHALL alert that a release is ready when a milestone's issues are all closed, or, when no milestone is open, when the queue is empty and main has user-facing changes since the last tag. It SHALL alert once for a given main commit. It SHALL NOT release, tag or publish.

#### Scenario: The queue empties

- **WHEN** the last open issue merges and main has user-facing changes since the last tag
- **THEN** the owner gets one release alert, and later passes on the same main send none

### Requirement: A status issue shows the factory's state

The factory SHALL keep one pinned issue titled "Factory status" and rewrite its body after every pass with what merged, what is running, what waits and on what, and the open alerts. Each alert SHALL also be a macOS notification and a comment on that issue that mentions the owner.

#### Scenario: The owner checks in

- **WHEN** the owner opens the status issue
- **THEN** it shows the last pass's time and outcome without reading a log
