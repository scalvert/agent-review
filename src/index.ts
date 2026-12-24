// The public entry point.
export const VERSION = "0.4.0";

export { canonicalJson, digestOf, sha256 } from "./core/digest.ts";
export { StoreError, BUSY, CONFLICT, CORRUPT, INVALID, OP_ID_REUSED } from "./core/store/errors.ts";
export { withLock, acquire, release, DEFAULT_TIMEOUT_MS, DEFAULT_STALE_MS } from "./core/store/lock.ts";
export { writeFileAtomic } from "./core/store/atomic.ts";
export { defaultStateRoot, keyFile, decodeKeyFile, listReviews, reviewPaths, legacyV1Path } from "./core/store/paths.ts";
export { openLog, EVENT_SCHEMA, SNAPSHOT_SCHEMA } from "./core/store/event-log.ts";
export { importLegacyV1, LEGACY_V1_SCHEMA, LEGACY_IMPORTED } from "./core/store/legacy-v1.ts";
export { workdir, releaseWorkdir, readLeases, pruneLeases, scanWorkdir, LEASE_SCHEMA, DEFAULT_LEASE_MS, MAX_LEASE_MS } from "./core/store/workdir.ts";

export { checkGlob, globToRegExp, matchPaths } from "./core/glob.ts";
export { DEFAULT_POLICY, POLICY_FILE, SUPPORTED_VERSIONS, DEPTHS, CATEGORIES } from "./core/policy/defaults.ts";
export { validateV1, v1Keys } from "./core/policy/validate.ts";
export { PolicyError, parsePolicy, defaultPolicy, NOT_JSON, NO_VERSION, UNSUPPORTED_VERSION, INVALID as POLICY_INVALID, WEAKENING } from "./core/policy/load.ts";
export { applyOverrides } from "./core/policy/overrides.ts";
export { resolveDepth } from "./core/policy/depth.ts";
export { trustedPolicy, POLICY_CHANGE } from "./core/policy/trust.ts";

export { DECISION_KINDS, DISPOSITIONS, RUN_STATUSES, RUNNER_KINDS, defaultFamily } from "./core/workflow/kinds.ts";
export { WorkflowError, REFUSED, STALE, INVALID as WORKFLOW_INVALID, FORBIDDEN, UNKNOWN_EVENT } from "./core/workflow/errors.ts";
export { REDUCER_VERSION, initialState, reduce } from "./core/workflow/reducer.ts";
export { openReview, activeRound } from "./core/workflow/review.ts";
export { next, inbox } from "./core/workflow/next.ts";
export { assessWorkdir, planGc, applyGc, DEFAULT_IDLE_DAYS, CLOSED_GRACE_DAYS, WORKDIR_STATUSES } from "./core/workflow/workdirs.ts";
export { SECTIONS, placement, numberReport, publicReport, publicState } from "./core/workflow/numbers.ts";

export { versionChange } from "./core/decide/semver.ts";
export { evaluateEligibility, ELIGIBLE, BLOCKED, ESCALATE } from "./core/decide/eligibility.ts";
export { prepareMerge, dryRunExecutor } from "./core/decide/merge.ts";
export { localFacts } from "./core/decide/local-facts.ts";

export type { ReviewPaths, ReviewRef } from "./core/store/paths.ts";
export type { AppendOptions, AppendResult, Dropped, EventInput, EventLog, LogRead, LoggedEvent, Reducer } from "./core/store/event-log.ts";
export type { LockOptions } from "./core/store/lock.ts";
export type { Lease, LeaseStatus } from "./core/store/workdir.ts";
export type { LegacyImportResult } from "./core/store/legacy-v1.ts";
export type { Category, Depth, MergeRule, Policy, Severity, VerifierIndependence } from "./core/policy/defaults.ts";
export type { PolicyIssue } from "./core/policy/validate.ts";
export type { AppliedOverride, PolicySource, PolicyWarning, ResolvedPolicy } from "./core/policy/load.ts";
export type { DepthRaise, DepthResolution } from "./core/policy/depth.ts";
export type { PolicyGit, TrustedPolicy } from "./core/policy/trust.ts";
export type { DecisionKind, Disposition, RunStatus, RunnerKind } from "./core/workflow/kinds.ts";
export type { Reason } from "./core/workflow/errors.ts";
export type { Binding, Classification, Decision, Escalation, Finding, Gap, Report, ReviewState, Round, RoundStatus, Run, Slot } from "./core/workflow/reducer.ts";
export type { Caller, FindingInput, ModelInput, MutateResult, Review, ReviewGit, ReviewOptions } from "./core/workflow/review.ts";
export type { Action, HumanItem, Next, NextStatus } from "./core/workflow/next.ts";
export type { CheckRepo, GcItem, GcPlan, GcResult, HostState, WorkdirItem, WorkdirStatus } from "./core/workflow/workdirs.ts";
export type { FindingNumber, PublicReport, PublicState, Section } from "./core/workflow/numbers.ts";
export type { VersionChange } from "./core/decide/semver.ts";
export type { DependencyChange, Eligibility, EligibilityReason, Facts, Outcome, Provenance } from "./core/decide/eligibility.ts";
export type { MergeExecutor, MergeTarget } from "./core/decide/merge.ts";
