// Per-run overrides, such as command-line flags, on top of the trusted
// policy. An override may make a review stricter, never weaker. A weakening
// override is an error that names each setting, not something quietly
// ignored.
import { digestOf } from "../digest.ts";
import { DEPTHS, VERIFIER_INDEPENDENCE } from "./defaults.ts";
import { INVALID, PolicyError, WEAKENING } from "./load.ts";
import type { AppliedOverride, ResolvedPolicy } from "./load.ts";
import { validateV1 } from "./validate.ts";
import type { PolicyIssue } from "./validate.ts";

// Overrides are validated before any rule reads them, so a rank sees a
// value of the setting's type.
type Rank = (v: unknown) => number;
type Rule = { kind: "any" | "addOnly" } | { kind: "atLeast" | "atMost"; rank: Rank };

const rank = (order: readonly unknown[]): Rank => (v) => order.indexOf(v);
const number: Rank = (n) => n as number;
const bool: Rank = (b) => (b ? 1 : 0);

// How each setting may change. "any" settings are defaults, not limits.
const RULES: Record<string, Rule> = {
  "review.defaultDepth": { kind: "any" },
  "review.minDepth": { kind: "atLeast", rank: rank(DEPTHS) },
  "review.deepPaths": { kind: "addOnly" },
  "review.requiredLenses": { kind: "addOnly" },
  "review.minReviewers": { kind: "atLeast", rank: number },
  // A run may lower the cap, never raise it: going past it is a person's call.
  "review.maxRounds": { kind: "atMost", rank: number },
  "independence.minFamilies": { kind: "atLeast", rank: number },
  "independence.verifier": { kind: "atLeast", rank: rank(VERIFIER_INDEPENDENCE) },
  "independence.secondVerifierForBlockers": { kind: "atLeast", rank: bool },
  "evidence.finding": { kind: "addOnly" },
  "evidence.decision": { kind: "addOnly" },
  // Reporting more findings is stricter, so the report bar may only drop.
  "thresholds.report": { kind: "atMost", rank: number },
  // Sending more classifications to a person is stricter.
  "thresholds.classify": { kind: "atLeast", rank: number },
  "escalation.paths": { kind: "addOnly" },
  "escalation.categories": { kind: "addOnly" },
  "actions.post": { kind: "atMost", rank: bool },
  "actions.merge.enabled": { kind: "atMost", rank: bool },
  "actions.merge.disqualifying": { kind: "addOnly" },
  // actions.merge.rules has no entry: rules come only from the trusted policy.
};

type Tree = Record<string, unknown>;

function leaves(obj: Tree, prefix = ""): [string, unknown][] {
  return Object.entries(obj).flatMap(([k, v]): [string, unknown][] => {
    const path = prefix ? `${prefix}.${k}` : k;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? leaves(v as Tree, path) : [[path, v]];
  });
}

const get = (obj: Tree, path: string): unknown => path.split(".").reduce<unknown>((o, k) => (o as Tree | undefined)?.[k], obj);
function set(obj: Tree, path: string, value: unknown): void {
  const keys = path.split(".");
  const last = keys.pop() as string;
  keys.reduce((o, k) => (o[k] ??= {}) as Tree, obj)[last] = value;
}

export type Overridden = ResolvedPolicy & { overrides: AppliedOverride[] };

export function applyOverrides(resolved: ResolvedPolicy, overrides: Tree | null | undefined, { source = "flags" } = {}): Overridden {
  if (!overrides || Object.keys(overrides).length === 0) return { ...resolved, overrides: [] };
  if ("version" in overrides) throw new PolicyError(INVALID, `${source}: overrides cannot set version`);
  const errors = validateV1(overrides).map((e) => ({ ...e, path: e.path === "(root)" ? source : e.path }));
  if (errors.length) throw new PolicyError(INVALID, `${source}: invalid overrides`, errors);

  const policy = structuredClone(resolved.policy);
  const tree = policy as unknown as Tree;
  const applied: AppliedOverride[] = [];
  const weakening: PolicyIssue[] = [];
  for (const [path, value] of leaves(overrides)) {
    const rule = RULES[path];
    const before = get(tree, path);
    if (!rule) {
      weakening.push({ path, message: "cannot be overridden" });
      continue;
    }
    let after = value;
    if (rule.kind === "addOnly") {
      // Every addOnly setting is a list, in the policy and in the override.
      const was = before as unknown[];
      after = [...was, ...(value as unknown[]).filter((v) => !was.includes(v))];
    } else if (rule.kind === "atLeast" && rule.rank(value) < rule.rank(before)) {
      weakening.push({ path, message: `cannot go from ${JSON.stringify(before)} to ${JSON.stringify(value)}: an override may only make the review stricter` });
      continue;
    } else if (rule.kind === "atMost" && rule.rank(value) > rule.rank(before)) {
      weakening.push({ path, message: `cannot go from ${JSON.stringify(before)} to ${JSON.stringify(value)}: an override may only make the review stricter` });
      continue;
    }
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      set(tree, path, after);
      applied.push({ path, from: before, to: after, source });
    }
  }
  if (weakening.length) throw new PolicyError(WEAKENING, `${source}: these overrides would weaken the trusted policy, so none were applied`, weakening);
  return { ...resolved, policy, effectiveDigest: digestOf(policy), overrides: applied };
}
