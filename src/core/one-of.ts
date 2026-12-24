// Whether a value is one of a fixed list of values, such as a depth or a
// disposition a caller passed in. Narrows the value to the list's type.
export const isOneOf = <T>(values: readonly T[], value: unknown): value is T => (values as readonly unknown[]).includes(value);
