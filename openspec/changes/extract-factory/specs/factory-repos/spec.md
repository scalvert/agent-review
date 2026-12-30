# Spec Delta

## Purpose

How the factory learns which repositories it serves, where it keeps them, and what each one declares.

## ADDED Requirements

### Requirement: The owner adds and removes repositories

The factory SHALL serve the repositories the owner adds with `factory add <checkout>` and SHALL stop serving one the owner removes with `factory remove <name>`. The list SHALL live in the factory's untracked state, never in the factory repository.

#### Scenario: The owner adds a checkout

- **WHEN** the owner runs `factory add ~/workspace/personal/ptal`
- **THEN** the factory clones the checkout's `origin` into `.factory/ptal` in the checkout's parent directory, checks that the factory's agents have logins, checks git and gh in the clone the way the service runs, and adds it to the list

#### Scenario: The checkout cannot be served

- **WHEN** the checkout has no `origin`, no `ptal.json`, or a `.sandcastle/factory.json` that does not validate
- **THEN** the factory refuses with the reason and does not add it

#### Scenario: The owner removes a repository

- **WHEN** the owner runs `factory remove ptal`
- **THEN** the factory takes no more issues from it and leaves its clone on disk

### Requirement: One issue at a time across all repositories

The service SHALL work on one issue at a time across every repository it serves, taking the oldest eligible issue first.

#### Scenario: Two repositories have open issues

- **WHEN** two served repositories each have an eligible issue
- **THEN** the factory finishes the older issue before it starts the other

### Requirement: A repository declares only what differs from the defaults

A repository MAY have `.sandcastle/factory.json`. Without it, the factory SHALL run the repository's `typecheck`, `lint`, `format:check` and `test` npm scripts that exist, and give each pull request one reviewer from a model family other than the implementer's.

#### Scenario: A repository names paths for a second reviewer

- **WHEN** `factory.json` lists `schema/` for a second reviewer and a pull request changes a file under it
- **THEN** the review adds a second reviewer

#### Scenario: A repository has no config file

- **WHEN** a served repository has no `factory.json`
- **THEN** the factory uses the defaults

### Requirement: The factory serves its own repository

The factory SHALL serve `scalvert/factory` like any other repository, from a served clone separate from the clone the service runs.

#### Scenario: A factory issue lands

- **WHEN** the factory merges a change to its own repository
- **THEN** the service moves to it only after the pass ends, and goes back to the last good version if the new one fails its first pass

### Requirement: Every agent run records castlewatch events

Each Sandcastle run the factory starts SHALL use castlewatch's `withEvents` logging, so an events file sits beside the run's log.

#### Scenario: The owner watches a run

- **WHEN** the owner runs `castlewatch` in a served clone during a run
- **THEN** it prints the run's tool calls and failures from the events file
