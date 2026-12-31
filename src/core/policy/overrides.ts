// Per-run overrides, such as command-line flags, on top of the trusted
// policy. An override may make a review stricter, never weaker. A weakening
// override is an error that names each setting, not something quietly
// ignored.
import { digestOf } from '../digest.ts';
import { DEPTHS, VERIFIER_INDEPENDENCE } from './defaults.ts';
import {
  INVALID,
  PolicyError,
  WEAKENING,
  type PolicyProblem,
  type ResolvedPolicy,
} from './load.ts';
import { validateV1 } from './validate.ts';

/**
 * One override that changed a setting.
 */
export interface AppliedOverride {
  path: string;
  from: unknown;
  to: unknown;
  source: string;
}

/**
 * A resolved policy with per-run overrides applied, and the list of them.
 */
export interface OverriddenPolicy extends ResolvedPolicy {
  overrides: AppliedOverride[];
}

/**
 * How a setting may change: freely, only up, only down, or only by adding to a list.
 */
type Rule =
  | { kind: 'any' }
  | { kind: 'addOnly' }
  | { kind: 'atLeast' | 'atMost'; rank: (value: unknown) => number };

const rank =
  (order: readonly unknown[]) =>
  (v: unknown): number =>
    order.indexOf(v);
// Numbers rank as themselves. Overrides are validated before they are ranked.
const byNumber = (n: unknown): number => n as number;
const byBoolean = (b: unknown): number => (b ? 1 : 0);

// How each setting may change. "any" settings are defaults, not limits.
const RULES: Record<string, Rule> = {
  'review.defaultDepth': { kind: 'any' },
  'review.minDepth': { kind: 'atLeast', rank: rank(DEPTHS) },
  'review.deepPaths': { kind: 'addOnly' },
  'review.requiredLenses': { kind: 'addOnly' },
  'review.minReviewers': { kind: 'atLeast', rank: byNumber },
  // A run may lower the cap, never raise it: going past it is a person's call.
  'review.maxRounds': { kind: 'atMost', rank: byNumber },
  'independence.minFamilies': { kind: 'atLeast', rank: byNumber },
  'independence.verifier': { kind: 'atLeast', rank: rank(VERIFIER_INDEPENDENCE) },
  'independence.secondVerifierForBlockers': { kind: 'atLeast', rank: byBoolean },
  'evidence.finding': { kind: 'addOnly' },
  'evidence.decision': { kind: 'addOnly' },
  // Reporting more findings is stricter, so the report bar may only drop.
  'thresholds.report': { kind: 'atMost', rank: byNumber },
  // Sending more classifications to a person is stricter.
  'thresholds.classify': { kind: 'atLeast', rank: byNumber },
  'escalation.paths': { kind: 'addOnly' },
  'escalation.categories': { kind: 'addOnly' },
  'actions.post': { kind: 'atMost', rank: byBoolean },
  'actions.merge.enabled': { kind: 'atMost', rank: byBoolean },
  'actions.merge.disqualifying': { kind: 'addOnly' },
  // actions.merge.rules has no entry: rules come only from the trusted policy.
};

/**
 * A nested settings object, read and written by dotted path.
 */
type Settings = Record<string, unknown>;

/**
 * Every setting in a nested settings object, by dotted path. A list is one
 * setting, not a section.
 * @param object The settings.
 * @param prefix The path of the section they sit in.
 * @returns Each setting's dotted path and value.
 */
function leaves(object: Settings, prefix = ''): [string, unknown][] {
  return Object.entries(object).flatMap(([k, v]): [string, unknown][] => {
    const path = prefix ? `${prefix}.${k}` : k;
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? leaves(v as Settings, path)
      : [[path, v]];
  });
}

/**
 * Reads a setting by dotted path.
 * @param object The policy.
 * @param path A dotted path, such as review.minDepth.
 * @returns The value, or undefined when a section on the way is missing.
 */
function get(object: unknown, path: string): unknown {
  let at = object;
  for (const k of path.split('.')) at = (at as Settings | null | undefined)?.[k];
  return at;
}

/**
 * Writes a setting by dotted path, creating sections on the way.
 * @param object The policy, changed in place.
 * @param path A dotted path, such as review.minDepth.
 * @param value The new value.
 */
function set(object: Settings, path: string, value: unknown): void {
  const keys = path.split('.');
  const sections = keys.slice(0, -1);
  let at = object;
  for (const k of sections) at = (at[k] ??= {}) as Settings;
  // split always gives at least one key.
  at[keys.at(-1) as string] = value;
}

/**
 * Applies per-run overrides on top of the trusted policy, refusing any that
 * would weaken it.
 * @param resolved The resolved trusted policy.
 * @param overrides Settings in the policy file's shape.
 * @param options What the overrides came from, for messages and provenance.
 * @param options.source What the overrides came from.
 * @returns The resolved policy with the overrides applied and listed.
 */
export function applyOverrides(
  resolved: ResolvedPolicy,
  overrides: Record<string, unknown> | null | undefined,
  { source = 'flags' }: { source?: string | undefined } = {}
): OverriddenPolicy {
  if (!overrides || Object.keys(overrides).length === 0) return { ...resolved, overrides: [] };
  if ('version' in overrides)
    throw new PolicyError(INVALID, `${source}: overrides cannot set version`);
  const errors = validateV1(overrides).map((problem) => ({
    ...problem,
    path: problem.path === '(root)' ? source : problem.path,
  }));
  if (errors.length > 0) throw new PolicyError(INVALID, `${source}: invalid overrides`, errors);

  const policy = structuredClone(resolved.policy);
  const applied: AppliedOverride[] = [];
  const weakening: PolicyProblem[] = [];
  for (const [path, value] of leaves(overrides)) {
    const rule = RULES[path];
    const before = get(policy, path);
    if (!rule) {
      weakening.push({ path, message: 'cannot be overridden' });
      continue;
    }
    let after = value;
    // An addOnly setting is a list, in the policy and, validated, in the overrides.
    if (rule.kind === 'addOnly') {
      const list = before as unknown[];
      after = [...list, ...(value as unknown[]).filter((v) => !list.includes(v))];
    } else if (
      (rule.kind === 'atLeast' && rule.rank(value) < rule.rank(before)) ||
      (rule.kind === 'atMost' && rule.rank(value) > rule.rank(before))
    ) {
      weakening.push({
        path,
        message: `cannot go from ${JSON.stringify(before)} to ${JSON.stringify(value)}: an override may only make the review stricter`,
      });
      continue;
    }
    if (JSON.stringify(after) === JSON.stringify(before)) {
      continue;
    }

    set(policy as unknown as Settings, path, after);
    applied.push({ path, from: before, to: after, source });
  }
  if (weakening.length > 0)
    throw new PolicyError(
      WEAKENING,
      `${source}: these overrides would weaken the trusted policy, so none were applied`,
      weakening
    );
  return { ...resolved, policy, effectiveDigest: digestOf(policy), overrides: applied };
}
