# Design

## Context

The factory today is `.sandcastle/` in ptal plus `scripts/review/agents.ts`. The parts that are about ptal are few: `reviewers.ts` lists ptal's paths that get a second reviewer (`schema/`, `src/cli/`, `test/__snapshots__/`, `.sandcastle/`), `scripts/review/agents.ts` imports `defaultFamily` from ptal's source, and the prompts and `craft.md` describe ptal. The checks it runs (`typecheck`, `lint`, `format:check`, `test`) are npm scripts it looks up by name, so they already work for any npm repository.

The owner chose these points: the project is `scalvert/factory`, public and not on npm; one service serves many repositories; a repository registers with `factory add <checkout>`; a repository's settings go in a config file; reviews go through ptal; the factory depends on ptal from npm, so the move waits for a ptal release; and the move happens in one step, not in phases.

## Goals / Non-Goals

**Goals:**

- The factory knows nothing about any one repository; each repository says what it needs in its own `.sandcastle/`.
- ptal knows nothing about the factory. The factory is one client of ptal's CLI among others.
- The factory runs where the owner's environment applies, as it does since ptal#89: clones sit in the same directory tree as the checkout they come from, and the service starts through `mise exec`.
- Moving the work loses no history and leaves no issue half done.

**Non-Goals:**

- Hosts other than the owner's Mac, or more than one issue at a time.
- Publishing the factory or making it configurable for other people.

## Decisions

### The factory runs from its own checkout and serves a list of repositories

`factory install` loads one LaunchAgent that runs the supervisor from a clone of `scalvert/factory` that only the service uses, with the same rollback to the last good version the service has now. `factory add <checkout>` reads the checkout's `origin`, clones it for the factory beside the checkout, and records the pair in an untracked file in the factory's own state directory. `factory remove <name>` takes a repository off the list and leaves its clone. Each pass takes the oldest eligible issue across all repositories, so one busy repository can delay another but never runs agents beside it.

The alternative, one service per repository, is what exists now. It is simpler but lets two repositories run agents at once, and the Mac's load average reached about 34 while several agents ran.

### A repository's clone is hidden beside its checkout

Proposed, for the owner to confirm: a served repository's clone goes in `.factory/<repo>` in the checkout's parent directory, for example `~/workspace/personal/.factory/ptal`. The directory sits in the same tree, so the owner's identity and mise settings apply, and the names belong to the factory, not to the repository. The version files the supervisor keeps (`good`, `bad`, `trial`) are about the factory's own code, so they live with the factory's runtime clone, not with the served repositories.

### A repository declares only what differs from the defaults

`.sandcastle/factory.json` is optional. With no file, the factory runs the npm scripts it finds, uses `needs-human` and `needs-taste` for its labels, and gives every pull request one reviewer from a model family other than the implementer's. The file can name other check commands and the paths whose changes get a second reviewer. The prompts and `craft.md` stay in `.sandcastle/`, where the factory reads them today. A JSON schema in the factory repository validates the file, and the factory refuses to serve a repository whose file does not validate, with the reason.

A code hook (`factory.config.ts`) was rejected because the factory would run the repository's code on the host, outside the sandbox.

### Reviews go through ptal

For each pull request, the factory runs `ptal review start` for the head, then follows `ptal review next`. When the next step is an agent's, the factory runs that agent in a read-only Sandcastle sandbox and records the result with the matching ptal command. ptal enforces the order, the independent verification across model families, and the policy from the target branch. The factory merges only when `ptal eligibility check` answers `eligible`. A `blocked` answer goes back to the implementer as feedback, as review findings do now. When `review next` waits on a person, or eligibility answers `escalate`, the factory labels the issue `needs-taste`, alerts the owner, and moves on.

Each served repository needs a `ptal.json` policy. `factory add` refuses a repository without one and says how to create it.

The alternative was to move today's Codex and Claude reviewers into the factory as they are. The owner chose ptal, because reviewing changes is what ptal is for and the factory should use it.

### The move waits for a ptal release and happens in one step

The factory depends on ptal through a version range from npm, so nothing moves until the owner releases ptal. Then, in one change on each side:

1. `scalvert/factory` is created with the factory's code and history, the ptal review step, `factory add`, and tests.
2. The owner uninstalls ptal's service, installs the factory's, and adds ptal and the factory itself.
3. A ptal pull request removes the factory code and adds `.sandcastle/factory.json`, and the new factory reviews and merges it.

The history moves with `git filter-repo` on a copy of ptal, keeping only `.sandcastle/`, `scripts/review/` and the factory tests, so `git log` in the new repository shows how each file came to be. ptal's own history is not rewritten.

## Risks / Trade-offs

- [Waiting for a ptal release stalls the move] → The factory keeps running from ptal until then, and its issues keep landing there. Changes made to `.sandcastle/` in the meantime move with the history.
- [A broken ptal review step stops every repository at once] → The service's rollback covers a factory version that fails its first pass. A review that ptal refuses ends as `needs-human` on that pull request with ptal's reason, and the queue moves on.
- [ptal escalates more often than today's reviewers block] → Every escalation is an alert. If they become noise, the fix is in the repository's `ptal.json`, not in the factory.
- [The factory reviews ptal with ptal] → A ptal change could break its own review. The factory pins a ptal version range and moves only when the owner releases a new one, so a broken main in ptal never reviews anything.
- [The public repository could leak private details] → The list of served repositories lives in the untracked state file, and the repository holds no repository names, paths or credentials.

## Open Questions

- Is `.factory/<repo>` beside the checkout the right place and name for the served clones?
- Should castlewatch's event logging come with the factory by default, so `castlewatch` shows every run exactly?
- Does the factory serve itself from the first day, or only after it has run ptal's issues for a while?
