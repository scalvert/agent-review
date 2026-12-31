// The public entry point.
export const VERSION = '0.4.0';

export { canonicalJson, digestOf, sha256 } from './core/digest.ts';
export type { GitAdapter, GitReader } from './core/git.ts';
export { StoreError, BUSY, CONFLICT, CORRUPT, INVALID, OP_ID_REUSED } from './core/store/errors.ts';
export type { StoreErrorCode } from './core/store/errors.ts';
export {
  withLock,
  acquire,
  release,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_STALE_MS,
} from './core/store/lock.ts';
export type { LockOptions } from './core/store/lock.ts';
export { writeFileAtomic } from './core/store/atomic.ts';
export {
  defaultStateRoot,
  keyFile,
  decodeKeyFile,
  listReviews,
  reviewPaths,
  legacyV1Path,
} from './core/store/paths.ts';
export type { ReviewPaths, ReviewId, ReviewReference } from './core/store/paths.ts';
export { openLog, EVENT_SCHEMA, SNAPSHOT_SCHEMA } from './core/store/event-log.ts';
export type {
  AppendOptions,
  AppendResult,
  Dropped,
  EventInput,
  EventLog,
  EventOp,
  LogOptions,
  LogRead,
  LoggedEvent,
  Reducer,
} from './core/store/event-log.ts';
export { importLegacyV1, LEGACY_V1_SCHEMA, LEGACY_IMPORTED } from './core/store/legacy-v1.ts';
export type {
  LegacyImportResult,
  LegacyImportedData,
  LegacyLedger,
} from './core/store/legacy-v1.ts';
export {
  workdir,
  releaseWorkdir,
  readLeases,
  pruneLeases,
  scanWorkdir,
  LEASE_SCHEMA,
  DEFAULT_LEASE_MS,
  MAX_LEASE_MS,
} from './core/store/workdir.ts';
export type {
  Lease,
  LeaseRecord,
  LeaseStatus,
  Workdir,
  WorkdirOptions,
  WorkdirScan,
} from './core/store/workdir.ts';

export { checkGlob, globToRegExp, matchPaths } from './core/glob.ts';
export type { PathMatch } from './core/glob.ts';
export {
  DEFAULT_POLICY,
  POLICY_FILE,
  LEGACY_POLICY_FILE,
  SUPPORTED_VERSIONS,
  DEPTHS,
  CATEGORIES,
  HOST_KINDS,
} from './core/policy/defaults.ts';
export type {
  ActionSettings,
  Category,
  Depth,
  EscalationSettings,
  EvidenceSettings,
  HostKindSetting,
  HostSettings,
  IndependenceSettings,
  MergeRule,
  MergeSettings,
  Policy,
  ReviewSettings,
  ThresholdSettings,
  VerifierIndependence,
} from './core/policy/defaults.ts';
export { validateV1, validateHostSettings, v1Keys } from './core/policy/validate.ts';
export type { SettingKinds } from './core/policy/validate.ts';
export {
  PolicyError,
  parsePolicy,
  defaultPolicy,
  NOT_JSON,
  NO_VERSION,
  UNSUPPORTED_VERSION,
  INVALID as POLICY_INVALID,
  WEAKENING,
} from './core/policy/load.ts';
export type {
  PolicyErrorCode,
  PolicyProblem,
  PolicySource,
  PolicySourceInput,
  PolicyWarning,
  ResolvedPolicy,
} from './core/policy/load.ts';
export { applyOverrides } from './core/policy/overrides.ts';
export type { AppliedOverride, OverriddenPolicy } from './core/policy/overrides.ts';
export { resolveDepth } from './core/policy/depth.ts';
export type { DepthChoice, DepthOptions, DepthRaise } from './core/policy/depth.ts';
export {
  trustedPolicy,
  policyFileAt,
  POLICY_CHANGE,
  LEGACY_FILE,
  LEGACY_IGNORED,
} from './core/policy/trust.ts';
export type {
  PolicyEscalation,
  ProposedPolicy,
  BranchTip,
  TrustedPolicy,
} from './core/policy/trust.ts';

export {
  DECISION_KINDS,
  DISPOSITIONS,
  RUN_STATUSES,
  RUNNER_KINDS,
  defaultFamily,
} from './core/workflow/kinds.ts';
export type {
  DecisionKind,
  Disposition,
  RunStatus,
  RunnerKind,
  Severity,
} from './core/workflow/kinds.ts';
export {
  WorkflowError,
  REFUSED,
  STALE,
  INVALID as WORKFLOW_INVALID,
  FORBIDDEN,
  UNKNOWN_EVENT,
} from './core/workflow/errors.ts';
export type { Reason, WorkflowErrorCode } from './core/workflow/errors.ts';
export { REDUCER_VERSION, initialState, reduce } from './core/workflow/reducer.ts';
export type {
  Binding,
  Classification,
  Coverage,
  CoverageGap,
  DecisionRecord,
  DispositionRecord,
  Escalation,
  Finding,
  FindingAuthor,
  FindingDetails,
  Gap,
  Invalidation,
  LegacyEntry,
  ModelIdentity,
  PanelRequirements,
  Place,
  Report,
  Resolution,
  ReviewEvent,
  ReviewEventInput,
  ReviewPlan,
  ReviewState,
  Round,
  RoundPolicy,
  RoundStatus,
  RunData,
  RunRecord,
  Runner,
  Slot,
  StoredReport,
  Thread,
} from './core/workflow/reducer.ts';
export { openReview, activeRound } from './core/workflow/review.ts';
export type {
  AcceptGapInput,
  Caller,
  ClassifyInput,
  DecideInput,
  DisposeInput,
  FindingInput,
  LinkInput,
  MergeInput,
  ModelInput,
  Mutation,
  RecordRunInput,
  ReportPlan,
  ResolveEscalationInput,
  Review,
  StartInput,
} from './core/workflow/review.ts';
export { next, inbox } from './core/workflow/next.ts';
export type {
  CandidateSummary,
  DecideTask,
  HumanAsk,
  InboxItem,
  Next,
  NextAction,
  NextStatus,
  RunTask,
  VerifierConstraint,
  VerifyTask,
  WaitingOn,
} from './core/workflow/next.ts';
export {
  assessWorkdir,
  planGc,
  applyGc,
  DEFAULT_IDLE_DAYS,
  CLOSED_GRACE_DAYS,
  WORKDIR_STATUSES,
} from './core/workflow/workdirs.ts';
export type {
  AssessOptions,
  GcItem,
  GcPlan,
  GcResult,
  HostState,
  RepositoryCheck,
  RepositoryProblem,
  WorkdirAssessment,
  WorkdirReason,
  WorkdirReview,
  WorkdirStatus,
} from './core/workflow/workdirs.ts';
export {
  SECTIONS,
  placement,
  numberReport,
  publicReport,
  publicState,
} from './core/workflow/numbers.ts';
export type {
  Placement,
  PublicEscalation,
  PublicFinding,
  PublicReport,
  PublicRound,
  PublicState,
  ReportNumber,
  Section,
} from './core/workflow/numbers.ts';

export { versionChange } from './core/decide/semver.ts';
export type { VersionChange } from './core/decide/semver.ts';
export { evaluateEligibility, ELIGIBLE, BLOCKED, ESCALATE } from './core/decide/eligibility.ts';
export type {
  ApprovalsFact,
  BranchProtectionFact,
  CheckRunFact,
  ChecksFact,
  CommitFact,
  DependencyChange,
  Eligibility,
  EligibilityFacts,
  EligibilityProvenance,
  EligibilityReason,
  Outcome,
  RuleMiss,
} from './core/decide/eligibility.ts';
export { prepareMerge, dryRunExecutor } from './core/decide/merge.ts';
export type {
  DryRunResult,
  MergeExecutor,
  MergeTarget,
  PreparedMerge,
} from './core/decide/merge.ts';
export { localFacts } from './core/decide/local-facts.ts';
export type { LocalFacts } from './core/decide/local-facts.ts';
