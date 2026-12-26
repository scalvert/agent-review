# Review policy

A repository sets its review rules in `ptal.json` at its root. The harness reads it from the target branch, validates it strictly, and records which version of it governed each review.

```json
{
  "$schema": "https://raw.githubusercontent.com/scalvert/ptal/main/schema/policy-v1.schema.json",
  "version": 1,
  "review": {
    "minDepth": "standard",
    "deepPaths": ["src/auth/**", ".github/workflows/**"],
    "minReviewers": 2
  },
  "independence": { "minFamilies": 2, "verifier": "family", "secondVerifierForBlockers": true },
  "escalation": {
    "paths": ["ptal.json", "package.json"],
    "categories": ["policy", "security-sensitive"]
  }
}
```

## Which policy applies

The trusted policy is the file at the target branch's tip when the review starts. It is never the head's copy, and never the merge base's copy. This means:

- A change cannot weaken its own review. Editing or deleting `ptal.json` in a pull request has no effect on that pull request's review.
- A change that touches the policy file always goes to a person, whatever `escalation.paths` says. A policy cannot remove its own protection.
- A policy tightened on the target after a change branched still applies to that change.
- With no file, the built-in defaults apply. They permit no external actions.

### Migrating from agent-review.json

Before the rename to `ptal`, the policy file was `agent-review.json`. When a ref has no `ptal.json`, the harness reads `agent-review.json` there and prints a warning that suggests `ptal migrate`. When it has both, `ptal.json` is trusted and a warning says `agent-review.json` is ignored. A change that moves the policy from one name to the other goes to a person, like any change to it.

`ptal migrate` runs `git mv agent-review.json ptal.json` at the top of the repository and leaves the rename staged for you to review and commit. It refuses with a reason when `ptal.json` already exists, when `agent-review.json` is missing, untracked or deleted, or outside a git repository. The built-in `escalation.paths` lists both names.

Each review records the policy's source: the ref, the commit, the path, the SHA-256 of the file's bytes (`source.digest`), and a digest of the resolved policy (`effectiveDigest`). A later stage invalidates a review when either digest changes.

## Failing closed

These are all errors. None of them falls back to the defaults.

| Problem                                                              | Error code                                     |
| -------------------------------------------------------------------- | ---------------------------------------------- |
| The file is not JSON                                                 | `policy/not-json`                              |
| No `"version"`                                                       | `policy/no-version`                            |
| A version this harness does not support, including `"1"` as a string | `policy/unsupported-version`                   |
| An unknown setting, a wrong type or a value out of range             | `policy/invalid`, with one entry per bad value |
| An override that would weaken the policy                             | `policy/weakening`, with one entry per setting |

One exception keeps old repositories working. A file with no version that has only `review.depth` and `review.deepPaths`, the format from before the harness, is read as version 1, with a warning that says how to update it.

## Settings

Every setting is optional, except `version`. The JSON Schema in `schema/policy-v1.schema.json` lists them for editors. `$schema` is allowed for editors and is not part of the resolved policy, so changing the URL does not change the policy's digest. The URL resolves once this repository is public.

| Setting                                  | Default                              | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `review.defaultDepth`                    | `null`                               | The depth when nobody chooses one: `quick`, `standard` or `deep`. A default, not a floor.                                                                                                                                                                                                                                                                                                                                           |
| `review.minDepth`                        | `quick`                              | The lowest depth any review may run at.                                                                                                                                                                                                                                                                                                                                                                                             |
| `review.deepPaths`                       | `[]`                                 | A changed path that matches one of these globs makes the review deep.                                                                                                                                                                                                                                                                                                                                                               |
| `review.requiredLenses`                  | `["correctness"]`                    | Lenses every review runs.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `review.minReviewers`                    | `1`                                  | Reviewer runs the panel needs.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `review.maxRounds`                       | `3`                                  | Review rounds per change, counting imported v1 rounds once per head: a v1 retry at a head it had already reviewed is not a round, and a v1 round with no recorded head counts on its own. Later rounds mostly find older problems, not new ones. Only a person can start a round on new code past this, with `--past-cap`. A restart at the same head, because the target's policy or the merge base moved, is not held by the cap. |
| `independence.minFamilies`               | `2`                                  | Distinct model families across the panel.                                                                                                                                                                                                                                                                                                                                                                                           |
| `independence.verifier`                  | `family`                             | A verifier must differ from the finding's author by `model` or by `family`.                                                                                                                                                                                                                                                                                                                                                         |
| `independence.secondVerifierForBlockers` | `false`                              | Whether each blocker needs a second, independent verifier.                                                                                                                                                                                                                                                                                                                                                                          |
| `evidence.finding`                       | all five                             | The finding fields that must be present: `file`, `line`, `precondition`, `scenario` and `evidence`.                                                                                                                                                                                                                                                                                                                                 |
| `evidence.decision`                      | `["rationale"]`                      | The fields every decision must have.                                                                                                                                                                                                                                                                                                                                                                                                |
| `thresholds.report`                      | `0.7`                                | Report a finding at or above this verification probability.                                                                                                                                                                                                                                                                                                                                                                         |
| `thresholds.classify`                    | `0.8`                                | Below this classification probability, a person decides.                                                                                                                                                                                                                                                                                                                                                                            |
| `escalation.paths`                       | `["ptal.json", "agent-review.json"]` | A change to any of these globs goes to a person.                                                                                                                                                                                                                                                                                                                                                                                    |
| `escalation.categories`                  | `["policy", "security-sensitive"]`   | A change classified as any of these goes to a person.                                                                                                                                                                                                                                                                                                                                                                               |
| `actions.post`                           | `false`                              | Whether the harness may post comments or reviews.                                                                                                                                                                                                                                                                                                                                                                                   |
| `actions.merge.enabled`                  | `false`                              | Lets the harness decide merge eligibility. It needs at least one rule. Nothing merges: the harness ships only a dry-run executor.                                                                                                                                                                                                                                                                                                   |
| `actions.merge.disqualifying`            | `["blocker", "should-fix"]`          | Severities of reported findings that block a merge until they are disposed of as `wrong`, `intended` or `not-worth-it`.                                                                                                                                                                                                                                                                                                             |
| `actions.merge.rules`                    | `[]`                                 | When a change may merge automatically. See [eligibility](eligibility.md).                                                                                                                                                                                                                                                                                                                                                           |

| `host.kind` | none | The code host: `github` or `gitlab`. Any other value, such as `bitbucket`, is refused. Required when `host` is set. |
| `host.cli` | `gh` or `glab` | The command that reaches the host, run directly and never through a shell. |
| `host.url` | none | The web address of a self-hosted instance, such as `https://gitlab.example.com`. It must not carry a user name or password. |

In the file, a list replaces the default list. Model probabilities are not calibrated, so the thresholds are policy settings, not measurements of safety.

Globs are relative to the repository root. `**` matches across folders, and `*` and `?` match within one folder.

## Host

A command that talks to the code host chooses the host from three sources, and a later one wins:

1. The `origin` remote's URL. A remote on `github.com` is GitHub, and one on `gitlab.com` is GitLab. Any other address, such as a self-hosted instance, cannot be told apart, and the command refuses with the `host` setting to add.
2. The user's configuration, `~/.config/ptal/config.json` (or `$XDG_CONFIG_HOME/ptal/config.json`). Its `host` applies to every repository, and its `hosts` map, keyed by `owner/name`, applies to one:

   ```json
   {
     "host": { "kind": "github" },
     "hosts": { "team/app": { "kind": "gitlab", "url": "https://gitlab.example.com" } }
   }
   ```

3. `host` in the trusted policy, which wins over both.

`kind` decides the host. `cli` and `url` come from the last source that sets them for that kind, so a policy that names only `kind` keeps the user's `cli`.

Before it calls the host, the command checks that the CLI is on the path and signed in. If not, it refuses with the CLI's name and the command that signs in, such as `gh auth login` or `glab auth login`. Commands that do not need the host do not check. `host` has no default, and a run cannot override it, so a policy without it has the same digest as before.

## Depth

The first choice that is set wins: the `--depth` flag, `review.defaultDepth`, the user's default, then a suggestion from the diff. Then the floors apply. `minDepth` raises the depth to at least its value. Any changed path that matches `deepPaths` raises it to `deep`. A floor only raises the depth, and the result says which rule raised it.

## Overrides

A run can tighten the policy, for example with command-line flags. It can never loosen it.

| Kind of setting                                                                                                              | An override may                                            |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Lists: `deepPaths`, `requiredLenses`, `evidence.*`, `escalation.*`                                                           | Add entries                                                |
| Floors and counts: `minDepth`, `minReviewers`, `minFamilies`, `verifier`, `secondVerifierForBlockers`, `thresholds.classify` | Raise them                                                 |
| `thresholds.report`                                                                                                          | Lower it, so that more findings are reported               |
| `review.maxRounds`                                                                                                           | Lower it. Going past it is a person's call, not a setting. |
| `actions.post`, `actions.merge.enabled`                                                                                      | Turn them off                                              |
| `actions.merge.disqualifying`                                                                                                | Add severities                                             |
| `actions.merge.rules`                                                                                                        | Nothing. Rules come only from the trusted policy.          |
| `host`                                                                                                                       | Nothing. The host comes only from the trusted policy.      |
| `defaultDepth`                                                                                                               | Set it to any depth                                        |

If any override would weaken the policy, the whole set is refused, and the error names each setting.
