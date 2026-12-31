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
import { LEGACY_POLICY_FILE, POLICY_FILE } from './defaults.ts';
import {
  PolicyError,
  defaultPolicy,
  parsePolicy,
  type PolicyProblem,
  type PolicyWarning,
  type ResolvedPolicy,
} from './load.ts';

export const POLICY_CHANGE = 'policy-change';
// Warnings when the policy file has its name from before the rename to ptal.
export const LEGACY_FILE = 'policy/legacy-file';
export const LEGACY_IGNORED = 'policy/legacy-ignored';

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
 * @param options.path The policy file's path. Left out, ptal.json, else the
 * legacy agent-review.json, each read at the target and at the head.
 * @param options.warn Told of each warning about the legacy policy file.
 * @returns The trusted policy, the target and head commits, the proposed
 * policy when the change alters it, and any escalations.
 */
export function trustedPolicy({
  git,
  targetRef,
  head,
  path: fixedPath,
  warn,
}: {
  git: GitReader;
  targetRef: string;
  head: string;
  path?: string | undefined;
  warn?: ((warning: PolicyWarning) => void) | undefined;
}): TrustedPolicy {
  const tip = git.resolveCommit(targetRef);
  const headCommit = git.resolveCommit(head);
  const atTip = policyFileAt(git, tip, fixedPath);
  const { path, bytes: tipBytes } = atTip;
  const trusted: ResolvedPolicy = tipBytes
    ? parsePolicy(tipBytes, { kind: 'repo', path, ref: targetRef, commit: tip })
    : {
        ...defaultPolicy(),
        source: { kind: 'default', path, ref: targetRef, commit: tip, digest: null },
      };
  if (atTip.legacy === 'read')
    trusted.warnings.push({
      code: LEGACY_FILE,
      message: `read ${LEGACY_POLICY_FILE} at ${targetRef}, as there is no ${POLICY_FILE}; run ptal migrate to rename it`,
    });
  else if (atTip.legacy === 'ignored')
    trusted.warnings.push({
      code: LEGACY_IGNORED,
      message: `${LEGACY_POLICY_FILE} at ${targetRef} is ignored, as ${POLICY_FILE} is there too; delete ${LEGACY_POLICY_FILE}`,
    });
  for (const w of trusted.warnings)
    if (w.code === LEGACY_FILE || w.code === LEGACY_IGNORED) warn?.(w);

  // The head's policy file is found the same way, so a change that renames
  // agent-review.json to ptal.json is seen as a change to the policy.
  const atHead = policyFileAt(git, headCommit, fixedPath);
  const headBytes = atHead.bytes;
  const same =
    (tipBytes === null && headBytes === null) ||
    (tipBytes !== null && headBytes !== null && atHead.path === path && tipBytes.equals(headBytes));
  let proposed: ProposedPolicy | null = null;
  const escalations: PolicyEscalation[] = [];
  if (!same) {
    const headPath = headBytes ? atHead.path : path;
    let isValid = true;
    let errors: PolicyProblem[] = [];
    if (headBytes) {
      try {
        parsePolicy(headBytes, { kind: 'repo', path: headPath, ref: head, commit: headCommit });
      } catch (error) {
        isValid = false;
        errors =
          error instanceof PolicyError && error.errors.length > 0
            ? error.errors
            : [{ path: '(file)', message: error instanceof Error ? error.message : String(error) }];
      }
    }
    proposed = {
      path: headPath,
      commit: headCommit,
      digest: headBytes ? sha256(headBytes) : null,
      deleted: headBytes === null,
      valid: isValid,
      errors,
    };
    let message: string;
    if (headBytes === null)
      message = `this change deletes ${path}; a person must review it, and the policy at ${targetRef} still applies`;
    else if (tipBytes === null || headPath === path) {
      message = `this change edits ${headPath}; a person must review it, and the policy at ${targetRef} still applies until it merges`;
    } else {
      message = `this change moves the policy from ${path} to ${headPath}; a person must review it, and the policy at ${targetRef} still applies until it merges`;
    }
    escalations.push({ code: POLICY_CHANGE, path: headPath, message });
  }
  return {
    trusted,
    target: { ref: targetRef, commit: tip },
    head: headCommit,
    proposed,
    escalations,
  };
}

/**
 * The policy file at a commit: ptal.json, else agent-review.json, else none.
 * @param git The git interface.
 * @param commit The commit.
 * @param fixedPath A path the caller chose; then only that path is read.
 * @returns The path that applies, its bytes (null when there is no file), and
 * whether the legacy file was read in its place or ignored beside it.
 */
export function policyFileAt(
  git: GitReader,
  commit: string,
  fixedPath?: string
): { path: string; bytes: Buffer | null; legacy: 'read' | 'ignored' | null } {
  if (fixedPath) return { path: fixedPath, bytes: git.readFile(commit, fixedPath), legacy: null };
  const current = git.readFile(commit, POLICY_FILE);
  const legacy = git.readFile(commit, LEGACY_POLICY_FILE);
  if (current) return { path: POLICY_FILE, bytes: current, legacy: legacy ? 'ignored' : null };
  if (legacy) return { path: LEGACY_POLICY_FILE, bytes: legacy, legacy: 'read' };
  return { path: POLICY_FILE, bytes: null, legacy: null };
}
