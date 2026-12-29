// Content digests over a canonical JSON form, so the same value always has
// the same digest regardless of key order.
import { createHash } from 'node:crypto';

// Code unit order, the same order Array#sort gives strings by default.
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The canonical JSON form of a value: object keys sorted, undefined
 * properties left out. Undefined values and numbers that are not finite have
 * no JSON form and throw.
 * @param value The value to serialize.
 * @returns Its canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new TypeError('canonicalJson: numbers must be finite');
    if (value === undefined) throw new TypeError('canonicalJson: undefined has no JSON form');
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${(value as unknown[]).map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .toSorted(byCodeUnit);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

/**
 * The SHA-256 digest of some bytes or text, prefixed with "sha256:".
 * @param data The bytes or text.
 * @returns The digest.
 */
export const sha256 = (data: string | NodeJS.ArrayBufferView): string =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

/**
 * The digest of a value's canonical JSON form.
 * @param value The value.
 * @returns The digest.
 */
export const digestOf = (value: unknown): string => sha256(canonicalJson(value));
