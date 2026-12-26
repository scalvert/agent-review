// Strict validation of a version 1 policy. Unknown keys, wrong types and
// out-of-range values are all errors, each with the path to the bad value.
// Validation never fills in defaults; resolve() does that afterwards.
import { checkGlob } from '../glob.ts';
import { CATEGORIES, DEPTHS, HOST_KINDS, VERIFIER_INDEPENDENCE } from './defaults.ts';
import type { PolicyProblem } from './load.ts';

const NAME = /^[a-z][a-z0-9-]*$/;
const FINDING_FIELDS = ['file', 'line', 'precondition', 'scenario', 'evidence'];
const DECISION_FIELDS = ['rationale'];

/**
 * A section of settings: each field's spec, and the fields it must have.
 */
export interface ObjectSpec {
  kind: 'object';
  fields: Record<string, Spec>;
  required: string[];
}

/**
 * What one setting must be.
 */
export type Spec =
  | ObjectSpec
  | { kind: 'login' }
  | { kind: 'enum'; values: readonly unknown[]; nullable: boolean }
  | { kind: 'int'; min: number; max: number }
  | { kind: 'prob' }
  | { kind: 'bool' }
  | { kind: 'list'; item: Spec; unique: boolean }
  | { kind: 'name' }
  | { kind: 'glob' }
  | { kind: 'string' }
  | { kind: 'command' }
  | { kind: 'url' }
  | { kind: 'literal'; value: unknown; why: string | undefined };

/**
 * Each setting's kind, nested by section.
 */
export interface SettingKinds {
  [key: string]: string | SettingKinds;
}

const t = {
  object: (fields: Record<string, Spec>, { required = [] }: { required?: string[] } = {}) =>
    ({
      kind: 'object',
      fields,
      required,
    }) satisfies Spec,
  login: () => ({ kind: 'login' }) satisfies Spec,
  enumOf: (values: readonly unknown[], { nullable = false } = {}) =>
    ({ kind: 'enum', values, nullable }) satisfies Spec,
  int: (min: number, max: number) => ({ kind: 'int', min, max }) satisfies Spec,
  prob: () => ({ kind: 'prob' }) satisfies Spec,
  bool: () => ({ kind: 'bool' }) satisfies Spec,
  list: (item: Spec, { unique = true } = {}) => ({ kind: 'list', item, unique }) satisfies Spec,
  name: () => ({ kind: 'name' }) satisfies Spec,
  glob: () => ({ kind: 'glob' }) satisfies Spec,
  literal: (value: unknown, why?: string) => ({ kind: 'literal', value, why }) satisfies Spec,
  command: () => ({ kind: 'command' }) satisfies Spec,
  url: () => ({ kind: 'url' }) satisfies Spec,
};

// The sections of a version 1 policy, built bottom up.
const REVIEW = t.object({
  defaultDepth: t.enumOf(DEPTHS, { nullable: true }),
  minDepth: t.enumOf(DEPTHS),
  deepPaths: t.list(t.glob()),
  requiredLenses: t.list(t.name()),
  minReviewers: t.int(1, 20),
  maxRounds: t.int(1, 20),
});

const INDEPENDENCE = t.object({
  minFamilies: t.int(1, 5),
  verifier: t.enumOf(VERIFIER_INDEPENDENCE),
  secondVerifierForBlockers: t.bool(),
});

const EVIDENCE = t.object({
  finding: t.list(t.enumOf(FINDING_FIELDS)),
  decision: t.list(t.enumOf(DECISION_FIELDS)),
});

const THRESHOLDS = t.object({
  report: t.prob(),
  classify: t.prob(),
});

const ESCALATION = t.object({
  paths: t.list(t.glob()),
  categories: t.list(t.enumOf(CATEGORIES)),
});

const MERGE_RULE = t.object(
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
    dependencies: t.enumOf(['patch'], { nullable: true }),
    minApprovals: t.int(0, 10),
  },
  { required: ['name', 'categories', 'authors', 'paths'] }
);

const MERGE = t.object({
  // Lets the harness decide merge eligibility. Nothing merges unless a
  // merge executor is also configured, and none ships with the harness.
  enabled: t.bool(),
  // Reported findings at these severities block a merge until disposed.
  disqualifying: t.list(t.enumOf(['blocker', 'should-fix', 'nit'])),
  rules: t.list(MERGE_RULE, { unique: false }),
});

const ACTIONS = t.object({
  post: t.bool(),
  merge: MERGE,
});

const HOST = t.object(
  {
    // The code host. Any other, such as bitbucket, has no adapter.
    kind: t.enumOf(HOST_KINDS),
    // The command that reaches the host, such as gh or glab.
    cli: t.command(),
    // The web address of a self-hosted instance.
    url: t.url(),
  },
  { required: ['kind'] }
);

export const V1: ObjectSpec = t.object({
  // For editors; the harness ignores its value.
  $schema: { kind: 'string' },
  version: t.literal(1),
  review: REVIEW,
  independence: INDEPENDENCE,
  evidence: EVIDENCE,
  thresholds: THRESHOLDS,
  escalation: ESCALATION,
  actions: ACTIONS,
  host: HOST,
});

const show = (v: unknown): string => JSON.stringify(v);

/**
 * Whether a value is a host's web address: http or https, with no user
 * name or password in it, since a policy is committed.
 * @param value The value to check.
 * @returns True for such an address.
 */
function isHostUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}
const kindOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;

/**
 * Checks a value against a spec, adding an error for each problem.
 * @param spec What the value must be, from the t helpers.
 * @param value The value to check.
 * @param path Where the value is, as a dotted path; empty at the root.
 * @param errors Problems found so far; changed in place.
 */
function check(spec: Spec, value: unknown, path: string, errors: PolicyProblem[]): void {
  const at = path || '(root)';
  switch (spec.kind) {
    case 'object': {
      if (kindOf(value) !== 'object') {
        errors.push({ path: at, message: `must be an object, got ${kindOf(value)}` });
        return;
      }
      // kindOf said it is a plain object.
      const section = value as Record<string, unknown>;
      for (const [key, item] of Object.entries(section)) {
        const sub = path ? `${path}.${key}` : key;
        // Own keys only: a key such as "constructor" is not a setting.
        const field = Object.hasOwn(spec.fields, key) ? spec.fields[key] : undefined;
        if (field) check(field, item, sub, errors);
        else
          errors.push({
            path: sub,
            message: `is not a known setting; known: ${Object.keys(spec.fields).join(', ')}`,
          });
      }
      const required = spec.required ?? [];
      for (const key of required) {
        const v = section[key];
        if (!Object.hasOwn(section, key))
          errors.push({ path: path ? `${path}.${key}` : key, message: 'is required' });
        else if (Array.isArray(v) && v.length === 0)
          errors.push({ path: path ? `${path}.${key}` : key, message: 'must not be empty' });
      }
      return;
    }
    case 'enum': {
      if (value === null && spec.nullable) return;
      if (!spec.values.includes(value))
        errors.push({
          path: at,
          message: `must be one of ${spec.values.join(', ')}${spec.nullable ? ' or null' : ''}, got ${show(value)}`,
        });
      return;
    }
    case 'int': {
      // Every allowed range is small, so a safe integer check loses nothing.
      // Past the first test, value is a number.
      if (
        !Number.isSafeInteger(value) ||
        (value as number) < spec.min ||
        (value as number) > spec.max
      )
        errors.push({
          path: at,
          message: `must be a whole number from ${spec.min} to ${spec.max}, got ${show(value)}`,
        });
      return;
    }
    case 'prob': {
      if (typeof value !== 'number' || !(value >= 0 && value <= 1))
        errors.push({ path: at, message: `must be a number from 0 to 1, got ${show(value)}` });
      return;
    }
    case 'string': {
      if (typeof value !== 'string')
        errors.push({ path: at, message: `must be a string, got ${kindOf(value)}` });
      return;
    }
    case 'command': {
      // The command runs directly, never through a shell: one word.
      if (typeof value !== 'string' || !/^\S+$/.test(value))
        errors.push({
          path: at,
          message: `must be a command with no spaces, such as "glab", got ${show(value)}`,
        });
      return;
    }
    case 'url': {
      if (!isHostUrl(value))
        errors.push({
          path: at,
          message: `must be an http or https address with no credentials, such as "https://gitlab.example.com", got ${show(value)}`,
        });
      return;
    }
    case 'bool': {
      if (typeof value !== 'boolean')
        errors.push({ path: at, message: `must be true or false, got ${show(value)}` });
      return;
    }
    case 'login': {
      if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*(\[bot\])?$/.test(value))
        errors.push({
          path: at,
          message: `must be an account name such as "dependabot[bot]", got ${show(value)}`,
        });
      return;
    }
    case 'name': {
      if (typeof value !== 'string' || !NAME.test(value))
        errors.push({
          path: at,
          message: `must be a lowercase name such as "security", got ${show(value)}`,
        });
      return;
    }
    case 'glob': {
      const why = checkGlob(value);
      if (why) errors.push({ path: at, message: `${why}, got ${show(value)}` });
      return;
    }
    case 'literal': {
      if (value !== spec.value)
        errors.push({
          path: at,
          message: spec.why
            ? `${spec.why}; it must be ${show(spec.value)}`
            : `must be ${show(spec.value)}, got ${show(value)}`,
        });
      return;
    }
    case 'list': {
      if (!Array.isArray(value)) {
        errors.push({ path: at, message: `must be a list, got ${kindOf(value)}` });
        return;
      }
      const items: unknown[] = value;
      for (const [index, item] of items.entries())
        check(spec.item, item, `${at}[${index}]`, errors);
      if (spec.unique) {
        const seen = new Set<string>();
        for (const [index, item] of items.entries()) {
          const k = show(item);
          if (seen.has(k)) errors.push({ path: `${at}[${index}]`, message: `repeats ${k}` });
          seen.add(k);
        }
      }
      return;
    }
  }
}

/**
 * Validates a version 1 policy, or overrides in the same shape.
 * @param value The parsed settings.
 * @returns Every problem, each with the
 * path to the bad value; empty when the settings are valid.
 */
export function validateV1(value: unknown): PolicyProblem[] {
  const errors: PolicyProblem[] = [];
  check(V1, value, '', errors);
  // Merge eligibility with no rule would have nothing to match. The settings
  // may be anything here; check() has reported what is wrong with them.
  const merge = (
    value as { actions?: { merge?: { enabled?: unknown; rules?: unknown } } } | null | undefined
  )?.actions?.merge;
  if (merge?.enabled === true && !(Array.isArray(merge.rules) && merge.rules.length > 0)) {
    errors.push({
      path: 'actions.merge.rules',
      message: 'is required when actions.merge.enabled is true',
    });
  }
  const names = ((merge?.rules ?? []) as ({ name?: unknown } | null | undefined)[]).map(
    (r) => r?.name
  );
  for (const [index, n] of names.entries()) {
    if (n && names.indexOf(n) !== index)
      errors.push({ path: `actions.merge.rules[${index}].name`, message: `repeats ${show(n)}` });
  }
  return errors;
}

/**
 * Validates a host section, as a policy's host or a user's configuration
 * holds it.
 * @param value The section.
 * @param path Where it is, for each problem's path.
 * @returns Every problem; empty when the section is valid.
 */
export function validateHostSettings(value: unknown, path = 'host'): PolicyProblem[] {
  const errors: PolicyProblem[] = [];
  check(HOST, value, path, errors);
  return errors;
}

/**
 * The setting names, by section, for docs and for the JSON Schema test.
 * @param spec The spec to list; the whole version 1 policy by default.
 * @returns Each setting's kind, nested by section.
 */
export function v1Keys(spec: ObjectSpec = V1): SettingKinds {
  return Object.fromEntries(
    Object.entries(spec.fields).map(([k, s]) => [k, s.kind === 'object' ? v1Keys(s) : s.kind])
  );
}
