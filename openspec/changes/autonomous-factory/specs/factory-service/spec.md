# Spec Delta

## Purpose

How the factory runs on the owner's Mac without a person or a terminal watching it.

## ADDED Requirements

### Requirement: The factory runs as a login service

The factory SHALL run as a LaunchAgent that starts at login and restarts when the process exits, from a clone of the repository that only the factory uses. The owner SHALL install and remove it with `npm run factory:install` and `npm run factory:uninstall`.

#### Scenario: The process crashes

- **WHEN** the factory process exits unexpectedly
- **THEN** launchd starts it again, and it continues from the state on GitHub

#### Scenario: The owner removes the service

- **WHEN** the owner runs `npm run factory:uninstall`
- **THEN** the factory stops and the LaunchAgent is removed

### Requirement: New work is picked up within a minute

The factory SHALL check for eligible issues at least once a minute. While it waits on a pull request, it SHALL wait on that pull request's events and SHALL read the pull request's current state after each event.

#### Scenario: CI finishes

- **WHEN** the last required check on an approved pull request passes
- **THEN** the factory merges it within a minute

### Requirement: The factory updates itself with a fallback

After a pass, the factory SHALL restart on the current main when main changed `.sandcastle/`, and SHALL record the commit it ran as the last good version. When a new version exits during its first pass, the factory SHALL run the last good version and alert the owner.

#### Scenario: A factory change breaks startup

- **WHEN** a merged change makes the factory throw at startup
- **THEN** the service runs the last good version, and the owner gets an alert naming the commit that failed
