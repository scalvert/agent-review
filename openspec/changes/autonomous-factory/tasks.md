# Tasks

Group 1 is done by hand on the host, because the sandbox may not edit `.sandcastle/` until it lands. Each later group becomes one issue labeled `factory`, in this order.

## 1. Let the factory change itself, and stop masking failures (by hand)

- [x] 1.1 Write `.sandcastle/craft.md` from the owner's code, comment, test and prose rules, with nothing private in it, and include it in `prompt.md` and `review.md`. Verify: both rendered prompts contain the craft rules.
- [x] 1.2 Remove the timeout advice from the CI feedback in `factory.ts`, and say instead that a slow or flaky test is fixed at its cause. Verify: the feedback text names no timeout, skip or retry as a fix.
- [x] 1.3 Add to `review.md` that a change which makes a check pass with a timeout, skip, retry, loosened assertion or deleted test is a blocking finding, and that a violation of `craft.md` is a finding. Verify: a review of #58's diff reports its 30-second timeouts.
- [x] 1.4 Let issues labeled `factory` edit `.sandcastle/`: the prompt allows it for those issues only, and AGENTS.md states the exception. Verify: an unlabeled issue's prompt still forbids `.sandcastle/`.
- [x] 1.5 Add public API and command names to AGENTS.md's "Ask first" list. Verify: the list names them.

## 2. Run as a service on the Mac

- [x] 2.1 Add `npm run factory:install` and `factory:uninstall`, which make the factory's own clone, write and load a LaunchAgent with `KeepAlive`, and log to `~/Library/Logs/sandcastle-factory-<repo>.log`. Verify: after install, killing the process starts a new one, and uninstall stops it and removes the plist.
- [x] 2.2 Check for issues every minute, and wait on pull requests with `gh event listen`, reading the current state after each event. Verify: a merge happens within a minute of the last check passing, and a repeated event changes nothing.
- [x] 2.3 Wrap each issue's work in `caffeinate -i`. Verify: `pmset -g assertions` shows the assertion during a run and not between passes.
- [x] 2.4 After each pass, fetch main and restart on it when `.sandcastle/` changed, recording the previous commit as the last good version, and fall back to it when the new version exits during its first pass. Verify: a factory commit that throws at startup leads to a run on the last good version and an alert.

## 3. Handle flaky checks

- [x] 3.1 When a failed check passes on a rerun of the same commit, file a flake issue named for the failing test, with the failed log and commit, and let the pull request merge if everything else passed. Verify: a test that fails once and passes once produces one flake issue and a merge.
- [x] 3.2 Put flake issues at the front of the queue. Verify: a pass with an older feature issue and a newer flake issue implements the flake first.

## 4. Retry, then split, before alerting

- [x] 4.1 When an implementation or fix does not land, delete the branch and retry once from main with the earlier attempt's summary. Verify: a run that fails once and succeeds on the retry merges without a label.
- [x] 4.2 When the retry fails, have an agent split the issue into two or three issues with "Done when" lines and `Depends on` links, file them as the owner, and close the original with links. Verify: the pieces are picked up in dependency order, and an issue that was already split gets `needs-human` instead.

## 5. An independent reviewer

- [x] 5.1 Run the reviewer on Codex. Verify: the review log names the Codex model, and an approval still exits 0 and a request for changes exits 3.
- [x] 5.2 Add a second reviewer on Claude when the diff touches `schema/`, the CLI's output or `.sandcastle/`, and merge only when both approve. Verify: a diff to `schema/` runs two reviews, and one request for changes blocks the merge.

## 6. Alerts and the status issue

- [x] 6.1 Keep a pinned "Factory status" issue, rewritten after each pass with what merged, what runs, what waits and on what, and open alerts. Verify: after a pass the issue body matches the pass's summary.
- [ ] 6.2 When a change needs taste, open its pull request as a draft with the question at the top, label the issue `needs-taste`, alert, and move on. Verify: the next issue in the queue is implemented while the draft waits.
- [ ] 6.3 Alert when a release is ready: a milestone's issues are all closed, or the queue is empty with user-facing changes on main since the last tag. Verify: the alert fires once for a given main commit, not on every pass.
- [x] 6.4 Send each alert as a macOS notification and as a status-issue comment that mentions the owner. Verify: an alert produces both, and a pass with no alert produces neither.
