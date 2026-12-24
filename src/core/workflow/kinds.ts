// The judgments models make about findings, and the labels each may take.
// The harness validates the label; it does not make the judgment.
export const DECISION_KINDS = {
  'finding-verification': ['confirmed', 'refuted', 'unclear'],
  'finding-severity': ['blocker', 'should-fix', 'nit'],
  'finding-triage': ['agent-fixable', 'needs-judgment'],
  'finding-origin': ['introduced', 'missed', 'pre-existing'],
} as const satisfies Record<string, readonly string[]>;

/**
 * A kind of decision about a finding, such as finding-severity.
 */
export type DecisionKind = keyof typeof DECISION_KINDS;
/**
 * A finding's severity: blocker, should-fix or nit.
 */
export type Severity = (typeof DECISION_KINDS)['finding-severity'][number];

// What became of a reported finding. fixed and accepted mean it was real;
// wrong and intended mean it was not a problem; not-worth-it means real but
// not worth acting on.
export const DISPOSITIONS = ['fixed', 'accepted', 'wrong', 'intended', 'not-worth-it'] as const;
/**
 * What became of a reported finding.
 */
export type Disposition = (typeof DISPOSITIONS)[number];

export const RUN_STATUSES = ['ok', 'failed', 'skipped'] as const;
/**
 * How a reviewer run ended.
 */
export type RunStatus = (typeof RUN_STATUSES)[number];
// executed: the harness ran the model itself and saw its output.
// attested: a caller says it ran the model. The harness cannot check that.
export const RUNNER_KINDS = ['executed', 'attested'] as const;
/**
 * Whether the harness ran a model itself or a caller says it did.
 */
export type RunnerKind = (typeof RUNNER_KINDS)[number];

// provider/model, or gateway/provider/model and deeper: a model reached
// through a gateway often carries the route in its ID. Every segment is
// nonempty, so "opus", "a//b" and "a/b/" are refused.
export const MODEL = /^[\w.-]+(\/[\w.:@-]+)+$/;

/**
 * The family a model belongs to, when the caller does not say: the provider
 * segment of its ID, which is the first segment of provider/model and the
 * second of gateway/provider/model.
 * @param model The model ID.
 * @returns The family, in lowercase.
 */
export const defaultFamily = (model: unknown): string => {
  const parts = String(model).split('/');
  return ((parts.length > 2 ? parts[1] : parts[0]) ?? '').toLowerCase();
};
