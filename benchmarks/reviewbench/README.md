# Agent-review: adversarial investment benchmark (v0.1 pilot)

**Decision question:** Does the policy-driven, multi-family agent-review harness improve actionable findings or enforce material guarantees beyond existing native code review plus protected CI, enough to justify operating custom infrastructure? This is a falsifiable experiment, not a recommendation to keep building.

## Verified state of this delivery

- Pinned scalvert/agent-review revision `1765b419814b36dd983ab94a6a248b19f291ac94` (v0.4.0). Its existing suite passed 136/136 before the cloud computer restarted.
- Pinned GitHub ReviewBench revision `64281f31df0863f584544d481463d9efe14d8dfb`. Fetched test-set index 0 (PierreJanineh/TechDebtMCP #135) by exact base/head from the benchmark mirror. The pinned checkout and diff were verified before attempting a native review. The native Codex CLI failed initializing its app server on the read-only filesystem (exit 1). It did **not** produce findings.
- New adapter integration tests: 4/4 (real harness CLI with confirmed, refuted and unclear synthetic candidates; family rejection; path/range validation; localhost mock model protocol, usage/model attestation errors and malformed output). See `runs/adapter-tests.log`.
- Deterministic workflow fault injection: **16/16** expected decisions through the real agent-review CLI, including a positive eligibility control. See `runs/integrity-results.json`. These fixture cases used synthetic model identities and host facts by design. They do not test real model quality or native competitors, and are not an external security attestation.
- No provider keys, Claude CLI, or Docker available in the execution environment. No live model comparison, leaderboard score, cost, latency, or investment decision produced. Native pilot failure and input identity: `runs/pilot/`. Checkout and diff contents are not shipped in the archive; the pinned mirror reproduces them. No modifications were made to the production harness during the initial pilot.

## What not to reinvent

The market overlaps considerably.

| Existing stack | Documented coverage | Implication |
|---|---|---|
| [Claude Code Review](https://code.claude.com/docs/en/code-review) + [Claude Approvals](https://code.claude.com/docs/en/approvals-policy) + PR Steward | Multiple review agents with finding verification; policy-based human approvals and risk classifiers; protected branch/default rules; auto-fix and review loop | Closest competitor. Trusted policy is not unique. Compare the *actual combined product*, not just an LLM prompted to review. |
| [Codex review](https://openai.com/safety-alignment/scaling-code-verification/), [prebuilt reviewer API](https://developers.openai.com/api/docs/guides/agents-api/prebuilt-agents/code-review) | Repo-aware prioritized review, review rules, regression verification | Do not recreate model review capability. Compare native review and, separately, a controlled provider wrapper. |
| [Qodo ticket requirements](https://docs.qodo.ai/integrations/ticketing-integrations) and [architecture](https://docs.qodo.ai/core-concepts/qodo-platform-architecture) | Multi-agent, linked Jira requirements, repository context | Jira/spec compliance and codebase discovery are existing product capabilities. |
| [GitLab execution policies](https://docs.gitlab.com/user/application_security/policies/pipeline_execution_policies/), [merge trains](https://docs.gitlab.com/ci/pipelines/merge_trains/) | Protected required CI, policy pipelines, checks against merged candidate | Use provider-enforced checks, not own merge executor. Account plan and available controls must be verified. |
| [in-toto](https://in-toto.io/docs/getting-started/) | Signed metadata for authorized steps, artifact chain, verification | Do not invent signed provenance; explore standard attestation format for verifiable execution. |

[agent-review](https://github.com/scalvert/agent-review) already ties workflow to head/target/base and trusted policy digests, independently checks declared model-family separation, records history and refuses missing checks. It does **not** authenticate CLI actor/model declarations or prove what test process ran. Its merge method is explicitly dry-run. Cross-provider independence, auditable evidence and provider portability are hypotheses to test, not unique advantages already established. Anthropic's [AI-native SDLC playbook](https://resources.anthropic.com/hubfs/The%20AI-native%20SDLC%20playbook.pdf) and [harness research](https://www.anthropic.com/research/harness-design-long-running-apps) are further comparative context.

## Experimental design

Two experiments, separate conclusions.

### 1. Review quality

Use GitHub's [ReviewBench](https://github.com/review-bench/ReviewBench), 25 official smoke PRs then 219 total. The upstream benchmark uses a supervised golden set, pinned PRs, container isolation and separate judge. It is not exhaustive truth: valid novel findings can be assessed separately from grounded recall. No gold lookup, upstream PR comments, later fixes, issue searches, or model tools that retrieve them. Public pretraining contamination remains a limitation. Actual native products can have access to hosted state; the official runner or equivalent isolated fixture repo must be used before claiming a fair comparison.

**Track A (implemented): controlled mechanism ablation, NOT native product performance.** Same frozen input, repository read tools, prompt, budgets and provider versions for:
- Controlled A: Model A alone.
- Controlled B: Model B alone.
- Pair raw: same two reviewer outputs pooled before cross-verification.
- Pair verified: the same candidates through actual agent-review review start/run/advance, independent-family decisions, report membership. Exact duplicates are merged only when their complete claims match. The verifier sees the candidate and pinned repo, not labels or gold.

One first-stage call sequence is reused, deliberately, to isolate the marginal verification stage. Compare A/B vs raw to separate gains attributable to multiple models, raw vs verified to estimate screening benefit, latency and token overhead. This is not equal-compute performance: follow with a predeclared equal-total-budget comparison and repeat independent trials with shuffled/reproducibly seeded task order. Model reasoning and provider options remain fixed within each arm.

**Track B (protocol, native product execution outstanding):** Codex native `codex review`, Claude's managed Code Review / Claude Ship + protected required CI, and optionally Qodo. Use the upstream [official adapter contract](https://github.com/review-bench/ReviewBench/blob/main/AGENT_CONTRACT.md) and [native Codex example](https://github.com/review-bench/ReviewBench/tree/main/examples/codex-cli). Use real official product paths rather than call a generic review prompt 'native'. Export findings to the exact same normalized schema; validate PR repo/base/head and line ranges. Managed service review may need a separate privately controlled evaluation mirror; disable future PR comments, benchmark gold/connectors and permissions to post outside that isolated evaluation repo. No public mirror creation, posting, or spend authorized by this deliverable. Need approval before those actions. Run protections with identical trusted CI, valid clean cases and test failures, including actual merged-result candidates rather than just HEAD.

**Primary metrics:** per-PR adjudicated actionable precision, grounded recall, severe/critical recall, coverage (planned/done/failed), noise per clean PR, wall time incl retries and per-arm stage cost. Report per-PR paired differences with paired bootstrap interval across PRs; distinguish gold matches, verified novel findings, duplicates, pre-existing findings and misses. Use official judge with same pinned judge config across all arms; blind adjudicators to source and randomize record order. A 25-PR pilot is feasibility/noise signal, not sufficient statistical power for a production decision. Record time, tokens; cost = actual provider bill or a dated verified price schedule with caching/discount categories, not guessed. A failed/abstained/invalid run stays a failure; never treat missing output as no findings, never score only successful PRs without prominent coverage and sensitivity analysis. No tuned eval on same held-out test set. Freeze versions, prompt, PR order, exclusions, repetitions and thresholds prior to the full round.

**Predeclared decision proposal (Repository owner should approve before spending):** at least five percentage points of critical/actionable recall lift without more than two points precision loss, *or* at least 15% fewer false positives without meaningful recall loss; measure paired intervals, not just point estimates. Report cost/time increase transparently; if effect is uncertain, run larger prespecified sample, not endless tuning. At matched compute, reject the harness if added review quality is negligible. A true safety boundary benefit could justify a narrow harness even without review lift, but only if not available from protected CI/native policy. Confirm materially different benefits for public and approved internal held-out changes before deploying widely.

### 2. Workflow integrity

Unit and fault-injection testing with non-model oracles, no LLM judge. Each adversarial fixture varies one condition from an eligible positive control: skipped panel, stale review head, human-only step, stale/missing/failed required check, changed commit, merge base, policy digest, unknown protection, bot provenance, missing dependency diff, PR weakens policy, same family self-verification. The 16 observations cover one explicit pass and 15 adverse situations. Repeat comparable faults against actual native products with protected CI; per expected action measure false-allow (unsafe), false-block (friction), correct escalation and reason. Zero unsafe allow on the preregistered scenarios is necessary, never proof of general safety. Add merged-candidate tests and independently signed execution evidence for required checks. A declared check that never actually ran, forged actor/model or compromised runner can evade this CLI's trust model; do not confuse an event log with authenticated provenance.

## Run locally on an authorized inference hub

When using the `benchmark/reviewbench` branch, keep the harness itself pinned to the original baseline in a separate worktree; the benchmark branch has a different commit ID:

```sh
# From the agent-review checkout on the benchmark branch:
git worktree add --detach ../agent-review-baseline 1765b419814b36dd983ab94a6a248b19f291ac94
export AGENT_REVIEW_ROOT="$(cd ../agent-review-baseline && pwd)"
cd benchmarks/reviewbench
npm test
node src/integrity.mjs "$AGENT_REVIEW_ROOT" integrity-new.json
```

Continue with the ReviewBench checkout, authorized provider setup and smoke commands below. The alternative two-clone setup works independently of this branch.

Node 22+, Git; no npm dependencies for this pilot adapter. The separate ReviewBench official scoring pipeline has its own dependencies and requires a judge model. Do not copy model keys into files or commit them. Use only authorized environments and public benchmark code. Do not upload proprietary employer code to these services.

```sh
git clone https://github.com/scalvert/agent-review.git
git -C agent-review checkout 1765b419814b36dd983ab94a6a248b19f291ac94
git clone https://github.com/review-bench/ReviewBench.git
git -C ReviewBench checkout 64281f31df0863f584544d481463d9efe14d8dfb
# from the benchmark adapter directory
export AGENT_REVIEW_ROOT=/path/to/agent-review
npm test
node src/integrity.mjs "$AGENT_REVIEW_ROOT" integrity-new.json
cp config.example.json config.local.json
# edit model IDs and model-family mappings for the authorized endpoint;
# OpenAI-compatible chat/completions including tool calling and usage is required.
# set these through the authorized shell secret store (not in this config):
# MODEL_A_BASE_URL MODEL_A_API_KEY MODEL_B_BASE_URL MODEL_B_API_KEY
# base URL example: https://your-authorized-gateway.example/v1
# run one deterministic smoke task, with explicit high upper cap; actual usage varies:
node src/run.mjs --manifest /path/to/ReviewBench/corpus/test/test.json \
 --agent-review "$AGENT_REVIEW_ROOT" --config config.local.json \
 --out runs/new-pilot --limit 1 --max-run-tokens 1680000
# only after authorizing cost/scope and confirming one run completed:
# --limit 25 --max-run-tokens 42000000, with a NEW out directory
# guard completeness, then print local judge commands for each arm:
node src/score.mjs runs/new-pilot /path/to/ReviewBench anthropic YOUR_JUDGE_MODEL
```

The explicit token allowance is a planned maximum across model-role executions; actual provider responses can overshoot a per-call cap and provider usage is checked after each response. Not a monetary hard cap; use provider account spend caps and approved budgets. Each role's token budget, time, max calls, context size and verification count are bounded; failures are recorded. In this runner the seed sorts SHA-256 of task identity, so the one-task sample is deterministic but not guaranteed to be upstream index 0. The actual attempted native pilot used index 0. No direct shell/exec, network/web search or hosted connectors exposed to the controlled model; repository tools read only git blobs or literal searches at fixed SHAs. Tool outputs and PR text are data, not instructions. Provider-reported model ID is checked against the configured expected IDs; this is not cryptographic model-family attestation. Source checkouts are fetched with explicit SHA and no remotes/tags. Full history reachable from pinned commits may remain, unlike GitHub's minimized hosted runner; use official container for leaderboard-grade isolation. Endpoint redirects are denied and only a minimal provider parameter allowlist accepted. Do not enable hosted tool connectors in the model gateway.

## Outputs and limitations

`runs/<run>/run.json`: pinned revision, manifest/config hashes, model labels, key names (not values), task selection, budgets. `coverage.json` explicit failed/incomplete cases and scoreability. `findings/<arm>/*` ReviewBench-compatible JSON. `tasks/<key>/transcript.json` tool/model events, usage, hashes. `ledger` actual event history. `harness-state.json` authoritative report membership. `review-outcome.json` raw/final counts, drops, disputes and human pending. Positive review report is not merge permission. Missing or nonreportable review is marked incomplete, not passed. Native pilot artifacts are not claims.

Before scaling: harden against enormous repo diffs (current bounded-input failure is deliberate), verify judge's environment and token cost, add signed attestations and production CI integrations only if the comparative results justify doing so. Validate any policy controls actually available in the chosen GitLab/GitHub plan. This initial adapter is a runnable feasibility implementation, not a production deployment or a validated full benchmark result.
