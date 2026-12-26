// A type guard for the fixed lists of names the core checks input against,
// such as DEPTHS or CATEGORIES.

/**
 * Whether a value is one of a fixed list of values.
 * @param list The allowed values.
 * @param value The value to check.
 * @returns True when the list includes the value.
 */
export function isOneOf<T>(list: readonly T[], value: unknown): value is T {
  return (list as readonly unknown[]).includes(value);
}
