# Changelog

## 0.4.0

Each review gets a work directory for its scratch files. Leases say who is using one, every directory has a status, and `gc` removes only those that are done or idle.

- `agent-review review workdir` prints the review's `work/` directory under its state directory, creates it, and gives the caller a lease (`leases/<id>.json`, 4 hours by default). `--lease <id>` renews it, `--pid` ends it when that process exits, and `--release --lease <id>` ends it. It needs an actor. The review must exist. Nothing is written to the event log, so earlier builds read the review as before.
- `agent-review workdirs` lists every work directory as `in-use`, `protected`, `in-review`, `paused`, `done` or `idle`, with its size, whether `gc` may remove it, and why. The status comes from leases, git work, the review's workflow state, the pull request on GitHub, and idle time.
- `agent-review gc` removes the `done` and `idle` ones: merged or closed pull requests after a day without changes, and anything idle for `--idle-days` (default 30). It is a dry run unless `--apply`, which needs an actor. A leased directory, or one with uncommitted, untracked, unpushed or stashed git work, is never removed. Each removal assesses the directory again under the review's lock. Events and snapshots are never removed.
- A directory that `gc --apply` cannot remove is reported as `failed`, with the error, and may be partly removed; its leases stay. The other directories are still removed, the whole result is printed, and the command exits 1 with `store/remove-failed`.
- `reviewPaths()` returns `work`. New exports: `workdir`, `releaseWorkdir`, `readLeases`, `pruneLeases`, `scanWorkdir`, `assessWorkdir`, `planGc`, `applyGc`, `LEASE_SCHEMA`, `DEFAULT_LEASE_MS`, `MAX_LEASE_MS`, `DEFAULT_IDLE_DAYS`, `CLOSED_GRACE_DAYS` and `WORKDIR_STATUSES`, plus `repoWorkState` from the git adapter and `pullState` from the GitHub adapter.
- `review report` refuses with the new reason code `no-triage` while a confirmed or disputed candidate has no `finding-triage` decision. 0.3.0 reported it, and then no triage could be recorded, so a `needs-judgment` call could never be made on it. `review next` asks for triage on disputed candidates as well as confirmed ones.
- The round cap counts imported v1 rounds once per head: a v1 retry at a head v1 had already reviewed is not a round. A v1 round with no recorded head still counts on its own.
- `review next` shows `roundsSoFar` with the same count, so a v1 ledger with two rounds at one head and one at another shows 2 where 0.3.0 showed 3. `legacy[].rounds` in `review status` still holds the raw v1 round count.
- A model ID may have more than one slash. `gateway/provider/model` is accepted wherever `provider/model` was, so a model reached through a gateway can keep its route in the ID. Each segment must be nonempty. The default family is the provider segment: the first segment of `provider/model` and the second of `gateway/provider/model`. A caller can still pass the family. IDs with one slash are unchanged.

## 0.3.0

Findings are named by number. Internal keys such as `F2` never reach a person, so they cannot end up in a report or a pull request comment.

- **Breaking:** `review decide` takes `--candidate <n>` instead of `--finding <id>`, and `review merge` takes `--into <n> --duplicates <n,n>` instead of `--into <id> --ids <ids>`. A candidate is a reviewer's claim in the current round, numbered 1, 2, 3 in the order recorded.
- **Breaking:** `review dispose` and `review link` take `--finding <n>`, the number the report gave the finding. A round numbers its reported and disputed findings when it reports, in report order, after the numbers earlier rounds used, so a number names one finding for the whole review. `link` now needs a numbered finding.
- **Breaking:** an internal key passed to `--candidate`, `--finding`, `--into` or `--duplicates` is a usage error, exit 2. The library's `decide`, `merge`, `dispose` and `link` take the same numbers.
- `review next`, `inbox`, `review status`, eligibility reasons and refusals name candidates and findings by number. `review next` lists each candidate with its title, file and line, and its report shows `findings` (number and section), `disputed` and `dropped`.
- A dispute's escalation names the finding by number and title.
- `dispose` on a disputed finding says the dispute is settled first, and names the escalation.
- New exports: `SECTIONS`, `placement`, `numberReport`, `publicReport` and `publicState`.
- A review written by 0.2 is numbered when it is read, the same way a report numbers findings now, and its dispute messages name the finding by number instead of its key. The log keeps what 0.2 wrote. Cached snapshots are rebuilt.

## 0.2.0

- `review.maxRounds` (default 3) caps review rounds on new code per change, counting imported v1 rounds. Only a person can start a round past it, with `--past-cap`. A restart at the same head, because the target's policy or the merge base moved, does not count against it. A run can lower the cap, never raise it. `next` shows `roundsSoFar`.
- `review dispose` accepts a reported finding from an earlier round, so a follow-up can close a finding that turned out fixed.
- `review link` accepts only an https URL with a host. Findings and their `instances` cannot have empty slots, and an instance's file cannot be blank.
- A file named by `--findings`, `--rationale-file` or `--note-file` that cannot be read is a usage error, exit 2.
- Findings keep `class`, `instances` and `axiom`, so reports can list every place with the same mistake and spot a problem that comes back.
- `review link` records the host's review thread that carries a finding.
- `review dispose --note-file` reads the note from a file or stdin.
- Importing the CLI module no longer runs it, so a bundler can include it.
- The new default changes every policy's effective digest. A review started with 0.1 starts a new round on its next `review start`.
- A 0.1 harness cannot read a review that has a `finding.linked` event. It refuses with `workflow/unknown-event` instead of skipping it.

## 0.1.0

The first release.

- An append-only event log per review, with locking for parallel writers, operation IDs for safe retries, and a copy-only import of v1 ledgers.
- A versioned review policy, `agent-review.json`, read from the target branch. A change cannot weaken it.
- A review workflow bound to a head and a target, with independent verification, `review next` and `inbox`.
- The `agent-review` CLI, with JSON output for agents and text for people.
- Merge eligibility, with a Dependabot patch rule, and a dry run. Nothing merges.
