// The built-in policy. A repository without a policy file gets this. It
// permits no external actions.
import type { Severity } from '../workflow/kinds.ts';

export const POLICY_FILE = 'ptal.json';
// The policy file's name before the rename to ptal. It is still read when
// ptal.json is absent, with a warning; `ptal migrate` renames it.
export const LEGACY_POLICY_FILE = 'agent-review.json';
export const SUPPORTED_VERSIONS = [1] as const;
export const DEPTHS = ['quick', 'standard', 'deep'] as const;
export const VERIFIER_INDEPENDENCE = ['model', 'family'] as const;
// The code hosts a policy may name in host.kind.
export const HOST_KINDS = ['github', 'gitlab'] as const;
export const CATEGORIES = [
  'docs',
  'tests',
  'deps-patch',
  'deps-other',
  'feature',
  'refactor',
  'policy',
  'security-sensitive',
] as const;

/**
 * A review depth: quick, standard or deep.
 */
export type Depth = (typeof DEPTHS)[number];
/**
 * How far a verifier must be from a finding's author: another model, or another family.
 */
export type VerifierIndependence = (typeof VERIFIER_INDEPENDENCE)[number];
/**
 * What kind of change a pull request is, such as deps-patch or feature.
 */
export type Category = (typeof CATEGORIES)[number];

/**
 * The review section of a policy.
 */
export interface ReviewSettings {
  defaultDepth: Depth | null;
  minDepth: Depth;
  deepPaths: string[];
  requiredLenses: string[];
  minReviewers: number;
  maxRounds: number;
}

/**
 * The independence section of a policy.
 */
export interface IndependenceSettings {
  minFamilies: number;
  verifier: VerifierIndependence;
  secondVerifierForBlockers: boolean;
}

/**
 * The evidence section: the fields findings and decisions must carry.
 */
export interface EvidenceSettings {
  finding: string[];
  decision: string[];
}

/**
 * The thresholds section: model probabilities, not calibrated measurements.
 */
export interface ThresholdSettings {
  report: number;
  classify: number;
}

/**
 * The escalation section: what goes to a person.
 */
export interface EscalationSettings {
  paths: string[];
  categories: Category[];
}

/**
 * One merge rule. The optional conditions have defaults when left out.
 */
export interface MergeRule {
  name: string;
  categories: Category[];
  authors: string[];
  requireVerifiedCommits?: boolean;
  paths: string[];
  dependencies?: 'patch' | null;
  minApprovals?: number;
}

/**
 * Merge eligibility settings.
 */
export interface MergeSettings {
  enabled: boolean;
  disqualifying: Severity[];
  rules: MergeRule[];
}

/**
 * The actions section: what the harness may do outside itself.
 */
export interface ActionSettings {
  post: boolean;
  merge: MergeSettings;
}

/**
 * A code host a policy may name: github or gitlab.
 */
export type HostKindSetting = (typeof HOST_KINDS)[number];

/**
 * The host section: which code host the repository is on, the command that
 * reaches it, and the address of a self-hosted instance.
 */
export interface HostSettings {
  kind: HostKindSetting;
  cli?: string;
  url?: string;
}

/**
 * A resolved version 1 policy: every setting present, except host, which is
 * present only when the file sets it. host has no default, because the host
 * is otherwise read from the remote, and leaving it out keeps the digest of
 * every policy that does not set it as it was.
 */
export interface Policy {
  version: 1;
  review: ReviewSettings;
  independence: IndependenceSettings;
  evidence: EvidenceSettings;
  thresholds: ThresholdSettings;
  escalation: EscalationSettings;
  actions: ActionSettings;
  host?: HostSettings;
}

export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze({
  version: 1,
  review: {
    // The depth when nobody chooses one. A default, not a floor.
    defaultDepth: null,
    // The lowest depth any review may run at.
    minDepth: 'quick',
    // A changed path that matches one of these makes the review deep.
    deepPaths: [],
    // Lenses every review runs, whatever the depth.
    requiredLenses: ['correctness'],
    minReviewers: 1,
    // Review rounds per change, counting v1 rounds. Later rounds mostly find
    // older problems, not new ones. Only a person can start one past this.
    maxRounds: 3,
  },
  independence: {
    // Distinct model families across the panel.
    minFamilies: 2,
    // A verifier must differ from the finding's author by this much.
    verifier: 'family',
    secondVerifierForBlockers: false,
  },
  evidence: {
    finding: ['file', 'line', 'precondition', 'scenario', 'evidence'],
    decision: ['rationale'],
  },
  thresholds: {
    // Report a finding when its verification probability is at least this.
    // These are model probabilities, not calibrated measurements.
    report: 0.7,
    // Below this classification probability, a person decides.
    classify: 0.8,
  },
  escalation: {
    // A change to any of these paths goes to a person.
    paths: [POLICY_FILE, LEGACY_POLICY_FILE],
    // A change classified as any of these goes to a person.
    categories: ['policy', 'security-sensitive'],
  },
  actions: {
    // Posting comments or reviews to the repository host.
    post: false,
    merge: { enabled: false, disqualifying: ['blocker', 'should-fix'], rules: [] },
  },
} satisfies Policy);
