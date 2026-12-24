// The judgments models make about findings, and the labels each may take.
// The harness validates the label; it does not make the judgment.
export type DecisionKind = "finding-verification" | "finding-severity" | "finding-triage" | "finding-origin";
export const DECISION_KINDS: Readonly<Record<DecisionKind, readonly string[]>> = {
  "finding-verification": ["confirmed", "refuted", "unclear"],
  "finding-severity": ["blocker", "should-fix", "nit"],
  "finding-triage": ["agent-fixable", "needs-judgment"],
  "finding-origin": ["introduced", "missed", "pre-existing"],
};

// What became of a reported finding. fixed and accepted mean it was real;
// wrong and intended mean it was not a problem; not-worth-it means real but
// not worth acting on.
export type Disposition = "fixed" | "accepted" | "wrong" | "intended" | "not-worth-it";
export const DISPOSITIONS: readonly Disposition[] = ["fixed", "accepted", "wrong", "intended", "not-worth-it"];

export type RunStatus = "ok" | "failed" | "skipped";
export const RUN_STATUSES: readonly RunStatus[] = ["ok", "failed", "skipped"];
// executed: the harness ran the model itself and saw its output.
// attested: a caller says it ran the model. The harness cannot check that.
export type RunnerKind = "executed" | "attested";
export const RUNNER_KINDS: readonly RunnerKind[] = ["executed", "attested"];

// provider/model, or gateway/provider/model and deeper: a model reached
// through a gateway often carries the route in its ID. Every segment is
// nonempty, so "opus", "a//b" and "a/b/" are refused.
export const MODEL = /^[\w.-]+(\/[\w.:@-]+)+$/;

// The family a model belongs to, when the caller does not say: the provider
// segment of its ID, which is the first segment of provider/model and the
// second of gateway/provider/model.
export const defaultFamily = (model: string): string => {
  const parts = String(model).split("/");
  return ((parts.length > 2 ? parts[1] : parts[0]) ?? "").toLowerCase();
};
