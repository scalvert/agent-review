// A refused workflow step. reasons lists every unmet requirement, each with
// a code, so a caller can act on all of them at once.

// A step whose requirements are not met yet.
export const REFUSED = 'workflow/refused';
// The caller reviewed a different revision than the review is bound to.
export const STALE = 'workflow/stale';
// Input that is malformed.
export const INVALID = 'workflow/invalid';
// A step this actor may not take, such as an agent accepting a gap.
export const FORBIDDEN = 'workflow/forbidden';
// The log has an event this version of the harness does not know.
export const UNKNOWN_EVENT = 'workflow/unknown-event';

/**
 * The code a WorkflowError carries.
 */
export type WorkflowErrorCode =
  typeof REFUSED | typeof STALE | typeof INVALID | typeof FORBIDDEN | typeof UNKNOWN_EVENT;

/**
 * One unmet requirement: a code, a message for a person, and any facts that
 * go with it, such as the slot or candidate it is about.
 */
export interface Reason {
  code: string;
  message: string;
  [detail: string]: unknown;
}

export class WorkflowError extends Error {
  declare code: WorkflowErrorCode;
  declare reasons: Reason[];

  /**
   * A refused workflow step.
   * @param code Why it was refused, as one of the workflow's codes.
   * @param message What was refused, for a person.
   * @param reasons Every unmet requirement.
   */
  constructor(code: WorkflowErrorCode, message: string, reasons: Reason[] = []) {
    super(
      reasons.length > 0
        ? `${message}\n${reasons.map((r) => `  - ${r.message}`).join('\n')}`
        : message
    );
    this.name = 'WorkflowError';
    this.code = code;
    this.reasons = reasons;
  }
}
