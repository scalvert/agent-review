# Design

## Context

The factory is `.sandcastle/factory.ts`, about 350 lines. It walks the owner's open issues oldest first, runs `main.ts` to implement each in a seatbelt sandbox and open a pull request, runs `review.ts` for a second agent's verdict, loops the implementer on findings, waits for CI, and squash-merges. It already waits on `Depends on #N` lines, restacks pull requests after a merge, deletes an empty stale branch before a retry, and labels anything it cannot finish `needs-human`.

The seatbelt sandbox is macOS's own, so the factory needs no Docker and runs well on the owner's Mac. `gh event listen` delivers pull request events (reviews, pushes, check suites, state changes) but not new issues, and its subscriptions expire after 24 hours.

## Goals and non-goals

Goals: the factory runs without a session or terminal watching it, handles routine failures itself, holds code to the owner's craft rules, and interrupts the owner only for taste or a release.

Non-goals: a cloud runner, releasing without the owner, a general CI system, or replacing Sandcastle.

## Decisions

### A LaunchAgent, running from the factory's own clone

The factory runs from its own clone, never from a checkout people or other agents use. By default the clone is `<repo>-factory/clone`, beside the main checkout the owner installs from, so it sits in the same directory tree and gets whatever the owner's machine sets by directory there, such as a git identity or a mise environment. `--dir` puts it elsewhere. The factory itself knows nothing about identity. A LaunchAgent runs `npm run factory:service` there with `KeepAlive`, so launchd starts it at login and restarts it after a crash. When the repository has a `mise.toml`, the LaunchAgent starts it through `mise exec` in the clone, which loads the repository's tools and the environment of any mise files above the clone, as a shell there would. That supervisor, `.sandcastle/supervise.ts`, runs one factory pass at a time as a child process, because a factory that throws at startup cannot roll itself back; only a process outside it can. The log goes to `~/Library/Logs/sandcastle-factory-<repo>.log`, and the LaunchAgent's label is `dev.sandcastle.factory.<repo>`. `<repo>` is the name at the end of the `origin` URL, so one Mac can run a factory for each repository that has one. The agents log in with the factory's own logins in `~/.local/state/sandcastle-factory/<repo>`, which `npm run factory:login` makes once: a Claude Code token, and a Codex home that Codex refreshes itself, separate from the owner's own Codex. `npm run factory:install` refuses to run without them, makes the clone if it is missing, and then checks the clone the way the service will run, through the same launcher with only `HOME`, `USER`, `LOGNAME` and `PATH`: which identity git commits as, which account gh uses, and whether that account can open the repository. It prints the identities, and it refuses to load the service when a check fails. Only then does it write the plist and load the agent. The owner runs it once, because installing a service is the owner's call.

The factory wraps each issue's work in `caffeinate -i`, so the Mac does not sleep in the middle of a run, but it lets the Mac sleep between passes. Work that a sleep interrupts restarts from GitHub's state on wake, which is safe because every step already reads the current state first.

Alternatives: a terminal tab, which is what failed this week, and a cloud runner, which the owner ruled out for now.

### Poll issues, listen to pull requests

New issues are checked every minute with one `gh issue list` call, because `gh event listen` does not cover issues and a minute is short against a 6 to 18 minute implementation. While the factory waits on a pull request, it listens for its check suite and review events with `gh event listen` instead of polling `gh pr checks`, and it reads the current state after each event, since events can repeat and earlier ones are not replayed.

### The factory updates itself, with a fallback

Issues labeled `factory` may change `.sandcastle/`. After each pass, the service fetches main and restarts on it if `.sandcastle/` changed. Before it restarts, it records the commit it was running as the last good version in `good`, beside the clone. If the new version exits within its first pass, the service checks out the last good version, runs from that, and alerts the owner, because a factory that cannot start cannot fix itself. It records the failed commit in `bad` and does not move to it again, so it waits for the next change to `.sandcastle/` on main. The supervisor loads its own code once, so after a new version that changed the supervisor finishes its first pass, the supervisor exits and launchd starts the new one. A supervisor that throws at startup is the one failure this fallback does not cover; the owner sees launchd restarting it in the log.

A factory pull request always gets a second reviewer, and the reviewers check that the merge, label and alert paths still behave as specified. The rule that the package's own code never gains a merge path does not change: the factory merges, the package does not.

### A flake does not block the pull request that found it

When a check fails and passes on a rerun of the same commit, the factory treats the failure as a flake. It files an issue named for the failing test, with the failed job's log and the commits it failed on, and gives that issue priority over everything else in the queue. The pull request that hit the flake merges if everything else passed, because the flake is not its fault. A flake issue is fixed at its cause, and the quality rules below make a timeout or a retry an invalid fix.

A failure that repeats on the rerun is real, and the implementer gets the log as it does today.

### Retry fresh, then split, then alert

When an implementation or a fix does not land, the factory deletes the branch and tries once more from main with the previous attempt's summary as context. If that also fails, it asks an agent to split the issue into two or three smaller issues, each with its own "Done when" line and `Depends on` links, files them, and closes the original with a link to them. Only a split that fails, or an issue already split once, gets `needs-human`.

### Craft rules live in the repository

`.sandcastle/craft.md` holds the owner's rules that apply to this repository's code: comments explain why and use JSDoc, use the repository's existing pattern or a maintained library before custom code, version ranges for dependencies, tests that prove behavior without timeouts or retries, error messages that state the reason, and prose in plain, active sentences without em dashes. The implementer's prompt includes it, and so does the reviewer's.

The sandbox cannot read the owner's dotfiles, so the rules are copied in, not linked. The copy holds no private or company details, per AGENTS.md.

### An independent reviewer that checks craft

The reviewer runs Codex, so its model family differs from the implementer's Claude. It reports craft findings against `craft.md` as well as correctness findings, and it still leaves out preferences that no rule backs. It blocks any change that makes a check pass by adding a timeout, a skip, a retry, a loosened assertion or a deleted test. A second reviewer, on Claude, runs when the change touches a stored schema, the CLI's output, or `.sandcastle/`.

Once `ptal` can drive its own review (`ptal review next` with the shipped `code-review` skill), the reviewer should move onto it. That is a later change, because it needs a policy file in this repository (#22).

### Alerts

The factory interrupts the owner in two cases. A change needs taste when the issue says the owner decides, or when the implementer or reviewer finds that it needs something on AGENTS.md's "Ask first" list or a new public API or command name. The factory opens that pull request as a draft with the question at the top, labels the issue `needs-taste`, and moves on to other issues. A release is ready when a milestone's issues are all closed, or, without milestones, when the queue is empty and main has user-facing changes since the last tag.

Each alert is a macOS notification from the service and a comment that mentions the owner on the status issue. The status issue, pinned and titled "Factory status", is rewritten after every pass with what merged, what is running, what waits and on what, and any open alerts. A `needs-human` label still exists for the factory being broken, and it also alerts.

## Risks and trade-offs

- A factory that edits itself can break its own merge path. The fallback to the last good version, and the second reviewer on factory changes, are the mitigation. The owner can stop the service with `npm run factory:uninstall`.
- Merging past a flake lets a real intermittent bug through for a while. The flake issue goes first in the queue, which bounds that time to one implementation.
- Splitting an issue can produce pieces the owner did not intend. Each piece links to the original, and the original's text stays the source of truth.
- The Mac must be awake and logged in. Work pauses when it sleeps and resumes when it wakes.

## Migration

Group 1 of the tasks is done by hand on the host, because until it lands the sandbox may not edit `.sandcastle/`. From group 2 on, the factory builds this change itself. The terminal-tab factory keeps running until the service is installed, and then the tab is stopped.
