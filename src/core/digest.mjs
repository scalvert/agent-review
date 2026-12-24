// Content digests over a canonical JSON form, so the same value always has
// the same digest regardless of key order.
import { createHash } from 'node:crypto';

// Code unit order, the same order Array#sort gives strings by default.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The canonical JSON form of a value: object keys sorted, undefined
 * properties left out. Undefined values and numbers that are not finite have
 * no JSON form and throw.
 * @param {any} value The value to serialize.
 * @returns {string} Its canonical JSON text.
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new TypeError('canonicalJson: numbers must be finite');
    if (value === undefined) throw new TypeError('canonicalJson: undefined has no JSON form');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .toSorted(byCodeUnit);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export const sha256 = (data) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

export const digestOf = (value) => sha256(canonicalJson(value));
