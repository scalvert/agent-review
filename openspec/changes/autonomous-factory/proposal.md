# Proposal

## Why

The factory is fast once it runs and slow everywhere else. On 2026-12-26 it took issues #48 to #53 from implementation to merge in 92 minutes, with each one taking 6 to 18 minutes to implement and 2 to 12 minutes from pull request to merge. The same six issues had been open for 46 hours before that, because the factory stopped on failures it could have handled and needed a person to restart it:

- A stale local `issue-48` branch made the agent work on an old main, and it gave up twice.
- Flaky CI either merged on a lucky rerun (#55) or sent the implementer into fix loops.
- The factory ran in a terminal tab, so it stopped whenever that tab or the session around it did.

The quality bar also slipped in ways the owner would not accept. The CI feedback the factory writes tells the implementer to "give that test a realistic timeout", and #58 did exactly that. The reviewer is told to leave out style, so nothing checks the owner's craft rules, and it runs the same model as the implementer, so it is not an independent second opinion.

The owner wants a factory that runs on its own and produces code that matches their standards, and that alerts them only when a change needs taste or a release is ready.

## What Changes

- The factory runs as a background service on the owner's Mac, started by launchd at login and restarted when it exits. It checks for new issues every minute, waits on pull request events instead of polling them, and survives a restart because it reads its state from GitHub.
- The factory handles the failures that stopped it this week. A test that fails and then passes on the same commit is a flake: the factory files a flake issue with the logs, puts that issue at the front of the queue, and does not count the flake against the pull request. A run that fails for other reasons is retried from a clean branch, and an issue that fails twice is split into smaller issues before anyone is alerted.
- Nothing may pass by hiding a failure. The CI feedback no longer suggests timeouts, and the reviewer blocks a change that adds a timeout, a skip, a retry or a loosened assertion to make a check pass.
- The review checks craft as well as correctness. The implementer and the reviewer both read `.sandcastle/craft.md`, which holds the owner's rules for code, comments, tests and prose. The reviewer runs Codex, a different model family from the implementer, and a second reviewer is added when the change touches a stored schema, the CLI's output or the factory itself.
- The factory alerts the owner only for taste or a release. Taste means what AGENTS.md lists under "Ask first", a new public API or command name, or an issue that says the owner decides. A release alert fires when the unreleased changes complete a milestone. Everything else goes into a status issue the factory updates after each pass.
- The factory may change its own code under `.sandcastle/` for issues the owner labels `factory`, so it can build most of this change. The service keeps the last factory version that finished a pass and falls back to it when a new version fails to start.

## Capabilities

### New Capabilities

- `factory-service`: how the factory runs, starts, restarts and updates itself on the owner's Mac.
- `factory-recovery`: what the factory does with flaky checks, failed runs and issues too large to land in one pull request.
- `factory-quality`: the craft rules, the independent reviewer, and the rule that no check may pass by hiding a failure.
- `factory-alerts`: when the factory interrupts the owner, and the status issue that replaces the terminal log.

### Modified Capabilities

None. The factory has no spec yet.

## Impact

- Code: `.sandcastle/` only. The package, its CLI and its stored schemas do not change.
- AGENTS.md: the rule that the sandbox never edits `.sandcastle/` gains an exception for issues labeled `factory`, and the "Ask first" list gains public API and command names.
- The owner's Mac: a LaunchAgent at `~/Library/LaunchAgents/`, installed by `npm run factory:install`, which the owner runs once. The factory runs from its own clone, so it does not share a checkout with people or other agents.
- Accounts: the factory keeps using the owner's `gh` and agent credentials. Codex needs to be signed in on the Mac.
- Out of scope: running the factory in the cloud, releasing without the owner, and replacing Sandcastle.
