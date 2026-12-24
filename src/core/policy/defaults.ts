// The built-in policy. A repository without a policy file gets this. It
// permits no external actions.
export const POLICY_FILE = "agent-review.json";
export const SUPPORTED_VERSIONS: readonly number[] = [1];
export type Depth = "quick" | "standard" | "deep";
export const DEPTHS: readonly Depth[] = ["quick", "standard", "deep"];
export type VerifierIndependence = "model" | "family";
export const VERIFIER_INDEPENDENCE: readonly VerifierIndependence[] = ["model", "family"];
export type Category = "docs" | "tests" | "deps-patch" | "deps-other" | "feature" | "refactor" | "policy" | "security-sensitive";
export const CATEGORIES: readonly Category[] = ["docs", "tests", "deps-patch", "deps-other", "feature", "refactor", "policy", "security-sensitive"];
export type Severity = "blocker" | "should-fix" | "nit";

// A merge rule. The optional settings have defaults in eligibility.
export interface MergeRule {
  name: string;
  categories: Category[];
  authors: string[];
  requireVerifiedCommits?: boolean;
  paths: string[];
  dependencies?: "patch" | null;
  minApprovals?: number;
}

// A version 1 policy with every setting filled in.
export interface Policy {
  version: number;
  review: {
    defaultDepth: Depth | null;
    minDepth: Depth;
    deepPaths: string[];
    requiredLenses: string[];
    minReviewers: number;
    maxRounds: number;
  };
  independence: {
    minFamilies: number;
    verifier: VerifierIndependence;
    secondVerifierForBlockers: boolean;
  };
  evidence: {
    finding: string[];
    decision: string[];
  };
  thresholds: {
    report: number;
    classify: number;
  };
  escalation: {
    paths: string[];
    categories: Category[];
  };
  actions: {
    post: boolean;
    merge: { enabled: boolean; disqualifying: Severity[]; rules: MergeRule[] };
  };
}

export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze<Policy>({
  version: 1,
  review: {
    // The depth when nobody chooses one. A default, not a floor.
    defaultDepth: null,
    // The lowest depth any review may run at.
    minDepth: "quick",
    // A changed path that matches one of these makes the review deep.
    deepPaths: [],
    // Lenses every review runs, whatever the depth.
    requiredLenses: ["correctness"],
    minReviewers: 1,
    // Review rounds per change, counting v1 rounds. Later rounds mostly find
    // older problems, not new ones. Only a person can start one past this.
    maxRounds: 3,
  },
  independence: {
    // Distinct model families across the panel.
    minFamilies: 2,
    // A verifier must differ from the finding's author by this much.
    verifier: "family",
    secondVerifierForBlockers: false,
  },
  evidence: {
    finding: ["file", "line", "precondition", "scenario", "evidence"],
    decision: ["rationale"],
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
    paths: [POLICY_FILE],
    // A change classified as any of these goes to a person.
    categories: ["policy", "security-sensitive"],
  },
  actions: {
    // Posting comments or reviews to the repository host.
    post: false,
    merge: { enabled: false, disqualifying: ["blocker", "should-fix"], rules: [] },
  },
});
