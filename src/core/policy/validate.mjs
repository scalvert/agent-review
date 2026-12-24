// Strict validation of a version 1 policy. Unknown keys, wrong types and
// out-of-range values are all errors, each with the path to the bad value.
// Validation never fills in defaults; resolve() does that afterwards.
import { checkGlob } from '../glob.mjs';
import { CATEGORIES, DEPTHS, VERIFIER_INDEPENDENCE } from './defaults.mjs';

const NAME = /^[a-z][a-z0-9-]*$/;
const FINDING_FIELDS = ['file', 'line', 'precondition', 'scenario', 'evidence'];
const DECISION_FIELDS = ['rationale'];

const t = {
  object: (fields, /** @type {{ required?: string[] }} */ { required = [] } = {}) => ({
    kind: 'object',
    fields,
    required,
  }),
  login: () => ({ kind: 'login' }),
  enumOf: (values, { nullable = false } = {}) => ({ kind: 'enum', values, nullable }),
  int: (min, max) => ({ kind: 'int', min, max }),
  prob: () => ({ kind: 'prob' }),
  bool: () => ({ kind: 'bool' }),
  list: (item, { unique = true } = {}) => ({ kind: 'list', item, unique }),
  name: () => ({ kind: 'name' }),
  glob: () => ({ kind: 'glob' }),
  literal: (value, why) => ({ kind: 'literal', value, why }),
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

export const V1 = t.object({
  // For editors; the harness ignores its value.
  $schema: { kind: 'string' },
  version: t.literal(1),
  review: REVIEW,
  independence: INDEPENDENCE,
  evidence: EVIDENCE,
  thresholds: THRESHOLDS,
  escalation: ESCALATION,
  actions: ACTIONS,
});

const show = (v) => JSON.stringify(v);
const kindOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * Checks a value against a spec, adding an error for each problem.
 * @param {any} spec What the value must be, from the t helpers.
 * @param {any} value The value to check.
 * @param {string} path Where the value is, as a dotted path; empty at the root.
 * @param {{ path: string, message: string }[]} errors Problems found so far; changed in place.
 */
function check(spec, value, path, errors) {
  const at = path || '(root)';
  switch (spec.kind) {
    case 'object': {
      if (kindOf(value) !== 'object') {
        errors.push({ path: at, message: `must be an object, got ${kindOf(value)}` });
        return;
      }
      for (const [key, item] of Object.entries(value)) {
        const sub = path ? `${path}.${key}` : key;
        // Own keys only: a key such as "constructor" is not a setting.
        if (Object.hasOwn(spec.fields, key)) check(spec.fields[key], item, sub, errors);
        else
          errors.push({
            path: sub,
            message: `is not a known setting; known: ${Object.keys(spec.fields).join(', ')}`,
          });
      }
      const required = spec.required ?? [];
      for (const key of required) {
        if (!Object.hasOwn(value, key))
          errors.push({ path: path ? `${path}.${key}` : key, message: 'is required' });
        else if (Array.isArray(value[key]) && value[key].length === 0)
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
      if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max)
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
      for (const [index, item] of value.entries())
        check(spec.item, item, `${at}[${index}]`, errors);
      if (spec.unique) {
        const seen = new Set();
        for (const [index, item] of value.entries()) {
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
 * @param {any} value The parsed settings.
 * @returns {{ path: string, message: string }[]} Every problem, each with the
 * path to the bad value; empty when the settings are valid.
 */
export function validateV1(value) {
  const errors = [];
  check(V1, value, '', errors);
  // Merge eligibility with no rule would have nothing to match.
  const merge = value?.actions?.merge;
  if (merge?.enabled === true && !(Array.isArray(merge.rules) && merge.rules.length > 0)) {
    errors.push({
      path: 'actions.merge.rules',
      message: 'is required when actions.merge.enabled is true',
    });
  }
  const names = (merge?.rules ?? []).map((r) => r?.name);
  for (const [index, n] of names.entries()) {
    if (n && names.indexOf(n) !== index)
      errors.push({ path: `actions.merge.rules[${index}].name`, message: `repeats ${show(n)}` });
  }
  return errors;
}

/**
 * The setting names, by section, for docs and for the JSON Schema test.
 * @param {any} [spec] The spec to list; the whole version 1 policy by default.
 * @returns {any} Each setting's kind, nested by section.
 */
export function v1Keys(spec = V1) {
  return Object.fromEntries(
    Object.entries(spec.fields).map(([k, s]) => [k, s.kind === 'object' ? v1Keys(s) : s.kind])
  );
}
