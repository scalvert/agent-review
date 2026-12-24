# Spec Delta

## Purpose

How the review harness reaches people and agents: the npm package name, the command names it installs, and the skills that ship inside the package so that each skill matches the CLI version it calls.

## ADDED Requirements

### Requirement: The package publishes as ptal

The package SHALL be named `ptal` in `package.json` and SHALL NOT be marked `private`. Publishing stays a manual step that the owner runs.

#### Scenario: Running the CLI with npx

- **WHEN** an agent runs `npx ptal --version` on a machine with Node 22 or later and no prior install
- **THEN** npm resolves the `ptal` package and the command prints the package version

### Requirement: Two command names for one release

The package SHALL install a `ptal` command. For the first release under the new name it SHALL also install `agent-review` as a second name for the same program, and the release notes SHALL say which release removes it.

#### Scenario: The old command name still works

- **WHEN** a user who installed the package runs `agent-review review next --repo o/r --key 1`
- **THEN** the output is identical to `ptal review next --repo o/r --key 1`

### Requirement: Skills ship inside the package

The package SHALL include a `skills/` directory with the `self-review`, `code-review` and `address-review-comments` skills in Agent Skills format, and `files` in `package.json` SHALL list it.

#### Scenario: The packed tarball contains the skills

- **WHEN** `npm pack --dry-run` runs
- **THEN** its file list includes `skills/self-review/SKILL.md`, `skills/code-review/SKILL.md` and `skills/address-review-comments/SKILL.md`
