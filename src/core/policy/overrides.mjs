// Per-run overrides, such as command-line flags, on top of the trusted
// policy. An override may make a review stricter, never weaker. A weakening
// override is an error that names each setting, not something quietly
// ignored.
import { digestOf } from '../digest.mjs';
import { DEPTHS, VERIFIER_INDEPENDENCE } from './defaults.mjs';
import { INVALID, PolicyError, WEAKENING } from './load.mjs';
import { validateV1 } from './validate.mjs';

const rank = (order) => (v) => order.indexOf(v);

// How each setting may change. "any" settings are defaults, not limits.
const RULES = {
  'review.defaultDepth': { kind: 'any' },
  'review.minDepth': { kind: 'atLeast', rank: rank(DEPTHS) },
  'review.deepPaths': { kind: 'addOnly' },
  'review.requiredLenses': { kind: 'addOnly' },
  'review.minReviewers': { kind: 'atLeast', rank: (n) => n },
  // A run may lower the cap, never raise it: going past it is a person's call.
  'review.maxRounds': { kind: 'atMost', rank: (n) => n },
  'independence.minFamilies': { kind: 'atLeast', rank: (n) => n },
  'independence.verifier': { kind: 'atLeast', rank: rank(VERIFIER_INDEPENDENCE) },
  'independence.secondVerifierForBlockers': { kind: 'atLeast', rank: (b) => (b ? 1 : 0) },
  'evidence.finding': { kind: 'addOnly' },
  'evidence.decision': { kind: 'addOnly' },
  // Reporting more findings is stricter, so the report bar may only drop.
  'thresholds.report': { kind: 'atMost', rank: (n) => n },
  // Sending more classifications to a person is stricter.
  'thresholds.classify': { kind: 'atLeast', rank: (n) => n },
  'escalation.paths': { kind: 'addOnly' },
  'escalation.categories': { kind: 'addOnly' },
  'actions.post': { kind: 'atMost', rank: (b) => (b ? 1 : 0) },
  'actions.merge.enabled': { kind: 'atMost', rank: (b) => (b ? 1 : 0) },
  'actions.merge.disqualifying': { kind: 'addOnly' },
  // actions.merge.rules has no entry: rules come only from the trusted policy.
};

/**
 * Every setting in a nested settings object, by dotted path. A list is one
 * setting, not a section.
 * @param {any} object The settings.
 * @param {string} [prefix] The path of the section they sit in.
 * @returns {[string, any][]} Each setting's dotted path and value.
 */
function leaves(object, prefix = '') {
  return Object.entries(object).flatMap(([k, v]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? leaves(v, path) : [[path, v]];
  });
}

/**
 * Reads a setting by dotted path.
 * @param {any} object The policy.
 * @param {string} path A dotted path, such as review.minDepth.
 * @returns {any} The value, or undefined when a section on the way is missing.
 */
function get(object, path) {
  let at = object;
  for (const k of path.split('.')) at = at?.[k];
  return at;
}

/**
 * Writes a setting by dotted path, creating sections on the way.
 * @param {any} object The policy, changed in place.
 * @param {string} path A dotted path, such as review.minDepth.
 * @param {any} value The new value.
 */
function set(object, path, value) {
  const keys = path.split('.');
  const sections = keys.slice(0, -1);
  let at = object;
  for (const k of sections) at = at[k] ??= {};
  at[/** @type {string} */ (keys.at(-1))] = value;
}

/**
 * Applies per-run overrides on top of the trusted policy, refusing any that
 * would weaken it.
 * @param {any} resolved The resolved trusted policy.
 * @param {any} overrides Settings in the policy file's shape.
 * @param {{ source?: string }} [options] What the overrides came from, for messages and provenance.
 * @returns {any} The resolved policy with the overrides applied and listed.
 */
export function applyOverrides(resolved, overrides, { source = 'flags' } = {}) {
  if (!overrides || Object.keys(overrides).length === 0) return { ...resolved, overrides: [] };
  if ('version' in overrides)
    throw new PolicyError(INVALID, `${source}: overrides cannot set version`);
  const errors = validateV1(overrides).map((problem) => ({
    ...problem,
    path: problem.path === '(root)' ? source : problem.path,
  }));
  if (errors.length > 0) throw new PolicyError(INVALID, `${source}: invalid overrides`, errors);

  const policy = structuredClone(resolved.policy);
  const applied = [];
  const weakening = [];
  for (const [path, value] of leaves(overrides)) {
    const rule = RULES[path];
    const before = get(policy, path);
    if (!rule) {
      weakening.push({ path, message: 'cannot be overridden' });
      continue;
    }
    let after = value;
    if (rule.kind === 'addOnly') after = [...before, ...value.filter((v) => !before.includes(v))];
    else if (
      (rule.kind === 'atLeast' && rule.rank(value) < rule.rank(before)) ||
      (rule.kind === 'atMost' && rule.rank(value) > rule.rank(before))
    ) {
      weakening.push({
        path,
        message: `cannot go from ${JSON.stringify(before)} to ${JSON.stringify(value)}: an override may only make the review stricter`,
      });
      continue;
    }
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      set(policy, path, after);
      applied.push({ path, from: before, to: after, source });
    }
  }
  if (weakening.length > 0)
    throw new PolicyError(
      WEAKENING,
      `${source}: these overrides would weaken the trusted policy, so none were applied`,
      weakening
    );
  return { ...resolved, policy, effectiveDigest: digestOf(policy), overrides: applied };
}
