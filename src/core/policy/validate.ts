// Strict validation of a version 1 policy. Unknown keys, wrong types and
// out-of-range values are all errors, each with the path to the bad value.
// Validation never fills in defaults; resolve() does that afterwards.
import { checkGlob } from "../glob.ts";
import { CATEGORIES, DEPTHS, VERIFIER_INDEPENDENCE } from "./defaults.ts";

const NAME = /^[a-z][a-z0-9-]*$/;
const FINDING_FIELDS = ["file", "line", "precondition", "scenario", "evidence"];
const DECISION_FIELDS = ["rationale"];

// One problem with a policy: the path to the bad value, and what is wrong.
export interface PolicyIssue {
  path: string;
  message: string;
}

export type ObjectSpec = { kind: "object"; fields: Record<string, Spec>; required: string[] };
export type Spec =
  | ObjectSpec
  | { kind: "login" | "prob" | "bool" | "name" | "glob" | "string" }
  | { kind: "enum"; values: readonly unknown[]; nullable: boolean }
  | { kind: "int"; min: number; max: number }
  | { kind: "list"; item: Spec; unique: boolean }
  | { kind: "literal"; value: unknown; why: string | undefined };

const t = {
  object: (fields: Record<string, Spec>, { required = [] }: { required?: string[] } = {}): ObjectSpec => ({ kind: "object", fields, required }),
  login: (): Spec => ({ kind: "login" }),
  enumOf: (values: readonly unknown[], { nullable = false } = {}): Spec => ({ kind: "enum", values, nullable }),
  int: (min: number, max: number): Spec => ({ kind: "int", min, max }),
  prob: (): Spec => ({ kind: "prob" }),
  bool: (): Spec => ({ kind: "bool" }),
  list: (item: Spec, { unique = true } = {}): Spec => ({ kind: "list", item, unique }),
  name: (): Spec => ({ kind: "name" }),
  glob: (): Spec => ({ kind: "glob" }),
  literal: (value: unknown, why?: string): Spec => ({ kind: "literal", value, why }),
};

export const V1: ObjectSpec = t.object({
  // For editors; the harness ignores its value.
  $schema: { kind: "string" },
  version: t.literal(1),
  review: t.object({
    defaultDepth: t.enumOf(DEPTHS, { nullable: true }),
    minDepth: t.enumOf(DEPTHS),
    deepPaths: t.list(t.glob()),
    requiredLenses: t.list(t.name()),
    minReviewers: t.int(1, 20),
    maxRounds: t.int(1, 20),
  }),
  independence: t.object({
    minFamilies: t.int(1, 5),
    verifier: t.enumOf(VERIFIER_INDEPENDENCE),
    secondVerifierForBlockers: t.bool(),
  }),
  evidence: t.object({
    finding: t.list(t.enumOf(FINDING_FIELDS)),
    decision: t.list(t.enumOf(DECISION_FIELDS)),
  }),
  thresholds: t.object({
    report: t.prob(),
    classify: t.prob(),
  }),
  escalation: t.object({
    paths: t.list(t.glob()),
    categories: t.list(t.enumOf(CATEGORIES)),
  }),
  actions: t.object({
    post: t.bool(),
    merge: t.object({
      // Lets the harness decide merge eligibility. Nothing merges unless a
      // merge executor is also configured, and none ships with the harness.
      enabled: t.bool(),
      // Reported findings at these severities block a merge until disposed.
      disqualifying: t.list(t.enumOf(["blocker", "should-fix", "nit"])),
      rules: t.list(
        t.object(
          {
            name: t.name(),
            // The change must be classified as one of these.
            categories: t.list(t.enumOf(CATEGORIES)),
            // The pull request's author must be one of these accounts.
            authors: t.list(t.login()),
            // Every commit must carry a signature the host verified.
            requireVerifiedCommits: t.bool(),
            // Every changed path must match one of these.
            paths: t.list(t.glob()),
            // "patch": every dependency change must be a semver patch bump.
            dependencies: t.enumOf(["patch"], { nullable: true }),
            minApprovals: t.int(0, 10),
          },
          { required: ["name", "categories", "authors", "paths"] },
        ),
        { unique: false },
      ),
    }),
  }),
});

const show = (v: unknown) => JSON.stringify(v);
const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

function check(spec: Spec, value: unknown, path: string, errors: PolicyIssue[]): void {
  const at = path || "(root)";
  switch (spec.kind) {
    case "object": {
      if (kindOf(value) !== "object") {
        errors.push({ path: at, message: `must be an object, got ${kindOf(value)}` });
        return;
      }
      const object = value as Record<string, unknown>;
      for (const key of Object.keys(object)) {
        const sub = path ? `${path}.${key}` : key;
        const field = spec.fields[key];
        if (!field || !(key in spec.fields)) errors.push({ path: sub, message: `is not a known setting; known: ${Object.keys(spec.fields).join(", ")}` });
        else check(field, object[key], sub, errors);
      }
      for (const key of spec.required ?? []) {
        const v = object[key];
        if (!(key in object)) errors.push({ path: path ? `${path}.${key}` : key, message: "is required" });
        else if (Array.isArray(v) && v.length === 0) errors.push({ path: path ? `${path}.${key}` : key, message: "must not be empty" });
      }
      return;
    }
    case "enum":
      if (value === null && spec.nullable) return;
      if (!spec.values.includes(value)) errors.push({ path: at, message: `must be one of ${spec.values.join(", ")}${spec.nullable ? " or null" : ""}, got ${show(value)}` });
      return;
    case "int":
      if (typeof value !== "number" || !Number.isInteger(value) || value < spec.min || value > spec.max) errors.push({ path: at, message: `must be a whole number from ${spec.min} to ${spec.max}, got ${show(value)}` });
      return;
    case "prob":
      if (typeof value !== "number" || !(value >= 0 && value <= 1)) errors.push({ path: at, message: `must be a number from 0 to 1, got ${show(value)}` });
      return;
    case "string":
      if (typeof value !== "string") errors.push({ path: at, message: `must be a string, got ${kindOf(value)}` });
      return;
    case "bool":
      if (typeof value !== "boolean") errors.push({ path: at, message: `must be true or false, got ${show(value)}` });
      return;
    case "login":
      if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/.test(value)) errors.push({ path: at, message: `must be an account name such as "dependabot[bot]", got ${show(value)}` });
      return;
    case "name":
      if (typeof value !== "string" || !NAME.test(value)) errors.push({ path: at, message: `must be a lowercase name such as "security", got ${show(value)}` });
      return;
    case "glob": {
      const why = checkGlob(value);
      if (why) errors.push({ path: at, message: `${why}, got ${show(value)}` });
      return;
    }
    case "literal":
      if (value !== spec.value) errors.push({ path: at, message: spec.why ? `${spec.why}; it must be ${show(spec.value)}` : `must be ${show(spec.value)}, got ${show(value)}` });
      return;
    case "list": {
      if (!Array.isArray(value)) {
        errors.push({ path: at, message: `must be a list, got ${kindOf(value)}` });
        return;
      }
      value.forEach((item, i) => check(spec.item, item, `${at}[${i}]`, errors));
      if (spec.unique) {
        const seen = new Set();
        value.forEach((item, i) => {
          const k = show(item);
          if (seen.has(k)) errors.push({ path: `${at}[${i}]`, message: `repeats ${k}` });
          seen.add(k);
        });
      }
      return;
    }
  }
}

// A setting by name, from a value that may not be an object at all.
const field = (v: unknown, key: string): unknown => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined);

export function validateV1(value: unknown): PolicyIssue[] {
  const errors: PolicyIssue[] = [];
  check(V1, value, "", errors);
  // Merge eligibility with no rule would have nothing to match.
  const merge = field(field(value, "actions"), "merge");
  const rules = field(merge, "rules");
  if (field(merge, "enabled") === true && !(Array.isArray(rules) && rules.length)) {
    errors.push({ path: "actions.merge.rules", message: "is required when actions.merge.enabled is true" });
  }
  const names = (Array.isArray(rules) ? rules : []).map((r) => field(r, "name"));
  names.forEach((n, i) => {
    if (n && names.indexOf(n) !== i) errors.push({ path: `actions.merge.rules[${i}].name`, message: `repeats ${show(n)}` });
  });
  return errors;
}

// The setting names, by section, for docs and for the JSON Schema test.
export type KeyTree = { [key: string]: string | KeyTree };

export function v1Keys(spec: ObjectSpec = V1): KeyTree {
  return Object.fromEntries(Object.entries(spec.fields).map(([k, s]) => [k, s.kind === "object" ? v1Keys(s) : s.kind]));
}
