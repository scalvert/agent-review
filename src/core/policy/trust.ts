// Which policy governs a review, and whether the change under review tries
// to alter it.
//
// The trusted policy is the file at the target branch's current tip, not at
// the merge base and never at the head. A policy tightened after the change
// branched still applies, and a change cannot weaken its own review by
// editing or deleting the file. An invalid policy at the tip is an error: the
// review does not fall back to defaults.
//
// A change that touches the policy file always goes to a person, whatever
// escalation.paths says, so a policy cannot drop its own protection.
//
// git is an interface (GitReader, in ../git.ts), so the core never runs
// programs itself:
//   resolveCommit(ref) -> full commit SHA
//   readFile(commit, path) -> Buffer, or null when the file does not exist
import { sha256 } from '../digest.ts';
import type { GitReader } from '../git.ts';
import { POLICY_FILE } from './defaults.ts';
import {
  PolicyError,
  defaultPolicy,
  parsePolicy,
  type PolicyProblem,
  type ResolvedPolicy,
} from './load.ts';

export const POLICY_CHANGE = 'policy-change';

/**
 * A branch and the commit it was at.
 */
export interface BranchTip {
  ref: string;
  commit: string;
}

/**
 * The policy file as the change under review would leave it.
 */
export interface ProposedPolicy {
  path: string;
  commit: string;
  digest: string | null;
  deleted: boolean;
  valid: boolean;
  errors: PolicyProblem[];
}

/**
 * Something that goes to a person, with the path it is about.
 */
export interface PolicyEscalation {
  code: string;
  path: string;
  message: string;
}

/**
 * The trusted policy for a change, and what the change does to it.
 */
export interface TrustedPolicy {
  trusted: ResolvedPolicy;
  target: BranchTip;
  head: string;
  proposed: ProposedPolicy | null;
  escalations: PolicyEscalation[];
}

/**
 * Finds the trusted policy for a change, and escalates when the change edits
 * or deletes the policy file.
 * @param options The git
 * interface, the target branch, the head under review and the policy file's path.
 * @param options.git The git interface.
 * @param options.targetRef The target branch.
 * @param options.head The head under review.
 * @param options.path The policy file's path.
 * @returns The trusted policy, the target and head commits, the proposed
 * policy when the change alters it, and any escalations.
 */
export function trustedPolicy({
  git,
  targetRef,
  head,
  path = POLICY_FILE,
}: {
  git: GitReader;
  targetRef: string;
  head: string;
  path?: string | undefined;
}): TrustedPolicy {
  const tip = git.resolveCommit(targetRef);
  const headCommit = git.resolveCommit(head);
  const tipBytes = git.readFile(tip, path);
  const trusted: ResolvedPolicy = tipBytes
    ? parsePolicy(tipBytes, { kind: 'repo', path, ref: targetRef, commit: tip })
    : {
        ...defaultPolicy(),
        source: { kind: 'default', path, ref: targetRef, commit: tip, digest: null },
      };

  const headBytes = git.readFile(headCommit, path);
  const same =
    (tipBytes === null && headBytes === null) ||
    (tipBytes !== null && headBytes !== null && tipBytes.equals(headBytes));
  let proposed: ProposedPolicy | null = null;
  const escalations: PolicyEscalation[] = [];
  if (!same) {
    let isValid = true;
    let errors: PolicyProblem[] = [];
    if (headBytes) {
      try {
        parsePolicy(headBytes, { kind: 'repo', path, ref: head, commit: headCommit });
      } catch (error) {
        isValid = false;
        errors =
          error instanceof PolicyError && error.errors.length > 0
            ? error.errors
            : [{ path: '(file)', message: error instanceof Error ? error.message : String(error) }];
      }
    }
    proposed = {
      path,
      commit: headCommit,
      digest: headBytes ? sha256(headBytes) : null,
      deleted: headBytes === null,
      valid: isValid,
      errors,
    };
    escalations.push({
      code: POLICY_CHANGE,
      path,
      message:
        headBytes === null
          ? `this change deletes ${path}; a person must review it, and the policy at ${targetRef} still applies`
          : `this change edits ${path}; a person must review it, and the policy at ${targetRef} still applies until it merges`,
    });
  }
  return {
    trusted,
    target: { ref: targetRef, commit: tip },
    head: headCommit,
    proposed,
    escalations,
  };
}
