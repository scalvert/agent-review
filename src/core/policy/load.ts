// Parse, validate and resolve a policy file. Fails closed: a file that is
// not JSON, has no version, has an unsupported version, or has any invalid
// setting is an error, never a fallback to defaults.
import { canonicalJson, digestOf, sha256 } from '../digest.ts';
import { isOneOf } from '../one-of.ts';
import { DEFAULT_POLICY, POLICY_FILE, SUPPORTED_VERSIONS, type Policy } from './defaults.ts';
import { validateV1 } from './validate.ts';

export const NOT_JSON = 'policy/not-json';
export const NO_VERSION = 'policy/no-version';
export const UNSUPPORTED_VERSION = 'policy/unsupported-version';
export const INVALID = 'policy/invalid';
export const WEAKENING = 'policy/weakening';

/**
 * The code a PolicyError carries.
 */
export type PolicyErrorCode =
  | typeof NOT_JSON
  | typeof NO_VERSION
  | typeof UNSUPPORTED_VERSION
  | typeof INVALID
  | typeof WEAKENING;

/**
 * One problem with a policy or overrides, with the path to the bad value.
 */
export interface PolicyProblem {
  path: string;
  message: string;
}

/**
 * Something about a policy file a person should fix, though it was read.
 */
export interface PolicyWarning {
  code: string;
  message: string;
}

/**
 * Where a policy came from: "default" when there is no file, "repo" for a
 * file read from git, "file" for bytes given directly. digest is the file's
 * own digest, null when there is no file.
 */
export interface PolicySource {
  kind: string;
  path: string | null;
  ref: string | null;
  commit: string | null;
  digest: string | null;
}

/**
 * Where policy bytes came from, as a caller describes it to parsePolicy.
 */
export interface PolicySourceInput {
  kind?: string | undefined;
  path?: string | undefined;
  ref?: string | null | undefined;
  commit?: string | null | undefined;
}

/**
 * A resolved policy: every setting, filled in from the defaults, with the
 * settings the file declared, where it came from, the digest of the resolved
 * settings, and any warnings.
 */
export interface ResolvedPolicy {
  policy: Policy;
  declared: Record<string, unknown> | null;
  version: 1;
  source: PolicySource;
  effectiveDigest: string;
  warnings: PolicyWarning[];
}

export class PolicyError extends Error {
  declare code: PolicyErrorCode;
  declare errors: PolicyProblem[];

  /**
   * A policy that cannot be used.
   * @param code Why, as one of the policy codes.
   * @param message What was wrong, for a person.
   * @param errors Each problem, with the path to the bad value.
   */
  constructor(code: PolicyErrorCode, message: string, errors: PolicyProblem[] = []) {
    super(
      errors.length > 0
        ? `${message}\n${errors.map((problem) => `  ${problem.path}: ${problem.message}`).join('\n')}`
        : message
    );
    this.name = 'PolicyError';
    this.code = code;
    this.errors = errors;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Settings fill in from the defaults section by section. A list in the file
 * replaces the default list.
 * @param base The defaults.
 * @param over The settings from the file.
 * @returns A new object; neither input is changed.
 */
function merge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return structuredClone(over);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over))
    out[k] = isObject(v) && isObject(base[k]) ? merge(base[k], v) : structuredClone(v);
  return out;
}

/**
 * Reads the unversioned file from before the harness:
 * { review: { depth, deepPaths } }.
 * @param raw The parsed file.
 * @returns The same settings as version 1, or null when the file is not
 * in that shape.
 */
function versionZero(raw: unknown): Record<string, unknown> | null {
  if (!isObject(raw) || Object.keys(raw).some((k) => k !== 'review') || !isObject(raw.review ?? {}))
    return null;
  const review = (raw.review ?? {}) as Record<string, unknown>;
  if (Object.keys(review).some((k) => k !== 'depth' && k !== 'deepPaths')) return null;
  const mapped: { version: number; review: Record<string, unknown> } = { version: 1, review: {} };
  if ('depth' in review) mapped.review.defaultDepth = review.depth;
  if ('deepPaths' in review) mapped.review.deepPaths = review.deepPaths;
  return mapped;
}

/**
 * The policy a repository without a policy file gets.
 * @returns The resolved default policy, with its provenance.
 */
export function defaultPolicy(): ResolvedPolicy {
  const policy: Policy = structuredClone(DEFAULT_POLICY);
  return {
    policy,
    declared: null,
    version: 1,
    source: { kind: 'default', path: null, ref: null, commit: null, digest: null },
    effectiveDigest: digestOf(policy),
    warnings: [],
  };
}

// Where policy bytes come from when the caller does not say.
const FILE_SOURCE: PolicySourceInput = Object.freeze({ kind: 'file', path: POLICY_FILE });

/**
 * Parses, validates and resolves a policy file.
 * @param bytes The file's contents.
 * @param source Where the bytes came
 * from, recorded as provenance. For a file read from git: { kind: "repo", path, ref, commit }.
 * @returns The resolved policy, the declared settings, provenance and warnings.
 */
export function parsePolicy(
  bytes: Buffer | string,
  source: PolicySourceInput = FILE_SOURCE
): ResolvedPolicy {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes);
  const where = [
    source.path ?? POLICY_FILE,
    source.commit ? `at ${source.commit.slice(0, 12)}` : null,
  ]
    .filter(Boolean)
    .join(' ');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    throw new PolicyError(NOT_JSON, `${where}: not valid JSON (${why})`);
  }
  const warnings: PolicyWarning[] = [];
  let declared: Record<string, unknown> | null;
  if (!isObject(raw) || !('version' in raw)) {
    declared = versionZero(raw);
    if (!declared)
      throw new PolicyError(
        NO_VERSION,
        `${where}: "version" is required; this harness supports version ${SUPPORTED_VERSIONS.join(', ')}`
      );
    warnings.push({
      code: 'policy/version-0',
      message: `${where} has no "version". It was read as version 1: add "version": 1, and rename review.depth to review.defaultDepth.`,
    });
  } else if (isOneOf(SUPPORTED_VERSIONS, raw.version)) {
    declared = raw;
  } else {
    throw new PolicyError(
      UNSUPPORTED_VERSION,
      `${where}: version ${JSON.stringify(raw.version)} is not supported; this harness supports version ${SUPPORTED_VERSIONS.join(', ')}`
    );
  }
  const errors = validateV1(declared);
  if (errors.length > 0) throw new PolicyError(INVALID, `${where}: invalid policy`, errors);
  // $schema is for editors. Leaving it out of the resolved policy keeps the
  // effective digest the same when only the schema URL changes.
  const settings = { ...declared };
  delete settings.$schema;
  // The settings are valid, so filling them in from the defaults gives a
  // whole policy.
  const policy = merge(DEFAULT_POLICY, settings) as Policy;
  return {
    policy,
    declared,
    version: 1,
    source: {
      kind: source.kind ?? 'file',
      path: source.path ?? POLICY_FILE,
      ref: source.ref ?? null,
      commit: source.commit ?? null,
      digest: sha256(Buffer.from(text, 'utf8')),
    },
    effectiveDigest: digestOf(policy),
    warnings,
  };
}

/**
 * A policy's canonical JSON text.
 * @param policy The policy.
 * @returns Its canonical JSON.
 */
export const policyJson = (policy: unknown): string => canonicalJson(policy);
