// Every store failure has a code, so callers and tests can tell them apart
// without matching message text.
export const BUSY = 'store/busy';
export const CONFLICT = 'store/conflict';
export const OP_ID_REUSED = 'store/op-id-reused';
export const CORRUPT = 'store/corrupt';
export const INVALID = 'store/invalid';

/**
 * The code a StoreError carries.
 */
export type StoreErrorCode =
  typeof BUSY | typeof CONFLICT | typeof OP_ID_REUSED | typeof CORRUPT | typeof INVALID;

export class StoreError extends Error {
  declare code: StoreErrorCode;
  declare details: Record<string, unknown>;

  /**
   * A store failure.
   * @param code What went wrong, as one of the store's codes.
   * @param message What went wrong, for a person.
   * @param details Facts about the failure, such as the path or line.
   */
  constructor(code: StoreErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
    this.details = details;
  }
}

/**
 * The code an error carries, such as a StoreError's code or a Node system
 * error's ENOENT.
 * @param error Anything a catch caught.
 * @returns Its code, or undefined when it has none.
 */
export function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
}
