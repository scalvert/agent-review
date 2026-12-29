# Spec Delta

## Purpose

How the factory reviews a pull request through ptal and acts on ptal's answer.

## ADDED Requirements

### Requirement: Every pull request is reviewed through ptal

The factory SHALL review each pull request with ptal: start a review for its head, run each agent step that `ptal review next` names in a read-only sandbox, and record the result with ptal. It SHALL merge only when `ptal eligibility check` answers `eligible` and the pull request's checks pass.

#### Scenario: ptal finds the change eligible

- **WHEN** the review is reported and eligibility answers `eligible`, and CI passes
- **THEN** the factory merges the pull request

#### Scenario: ptal blocks the change

- **WHEN** eligibility answers `blocked`
- **THEN** the factory sends ptal's reasons to the implementer as feedback, and the new head starts a new ptal round

### Requirement: ptal's calls for a person reach the owner

When `ptal review next` waits on a person, or eligibility answers `escalate`, the factory SHALL label the issue `needs-taste`, alert the owner with ptal's reason, and move on to other work.

#### Scenario: A finding needs judgment

- **WHEN** ptal says a person must dispose of a finding
- **THEN** the issue is labeled `needs-taste`, the owner is alerted with the finding, and the factory takes the next issue

### Requirement: The factory uses a released ptal

The factory SHALL depend on ptal through a version range from npm and SHALL NOT run ptal from a checkout.

#### Scenario: ptal's main changes

- **WHEN** a change lands on ptal's main but is not released
- **THEN** the factory keeps reviewing with the released version
