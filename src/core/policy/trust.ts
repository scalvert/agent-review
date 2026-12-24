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
// git is an interface, so the core never runs programs itself:
//   resolveCommit(ref) -> full commit SHA
//   readFile(commit, path) -> Buffer, or null when the file does not exist
import { sha256 } from "../digest.ts";
import { POLICY_FILE } from "./defaults.ts";
import { defaultPolicy, parsePolicy, PolicyError } from "./load.ts";
import type { ResolvedPolicy } from "./load.ts";
import type { PolicyIssue } from "./validate.ts";

export const POLICY_CHANGE = "policy-change";

// What the core needs from git to find the trusted policy.
export interface PolicyGit {
  resolveCommit(ref: string): string;
  readFile(commit: string, path: string): Buffer | null;
}

export interface PolicyEscalation {
  code: string;
  path: string;
  message: string;
}

export interface TrustedPolicy {
  trusted: ResolvedPolicy;
  target: { ref: string; commit: string };
  head: string;
  // The change's own version of the policy file, when it differs.
  proposed: { path: string; commit: string; digest: string | null; deleted: boolean; valid: boolean; errors: PolicyIssue[] } | null;
  escalations: PolicyEscalation[];
}

export function trustedPolicy({ git, targetRef, head, path = POLICY_FILE }: { git: PolicyGit; targetRef: string; head: string; path?: string }): TrustedPolicy {
  const tip = git.resolveCommit(targetRef);
  const headCommit = git.resolveCommit(head);
  const tipBytes = git.readFile(tip, path);
  const trusted = tipBytes ? parsePolicy(tipBytes, { kind: "repo", path, ref: targetRef, commit: tip }) : { ...defaultPolicy(), source: { kind: "default", path, ref: targetRef, commit: tip, digest: null } };

  const headBytes = git.readFile(headCommit, path);
  const same = (tipBytes === null && headBytes === null) || (tipBytes !== null && headBytes !== null && tipBytes.equals(headBytes));
  let proposed: TrustedPolicy["proposed"] = null;
  const escalations: PolicyEscalation[] = [];
  if (!same) {
    let valid = true;
    let errors: PolicyIssue[] = [];
    if (headBytes) {
      try {
        parsePolicy(headBytes, { kind: "repo", path, ref: head, commit: headCommit });
      } catch (e) {
        valid = false;
        errors = e instanceof PolicyError && e.errors.length ? e.errors : [{ path: "(file)", message: (e as Error).message }];
      }
    }
    proposed = { path, commit: headCommit, digest: headBytes ? sha256(headBytes) : null, deleted: headBytes === null, valid, errors };
    escalations.push({
      code: POLICY_CHANGE,
      path,
      message: headBytes === null ? `this change deletes ${path}; a person must review it, and the policy at ${targetRef} still applies` : `this change edits ${path}; a person must review it, and the policy at ${targetRef} still applies until it merges`,
    });
  }
  return { trusted, target: { ref: targetRef, commit: tip }, head: headCommit, proposed, escalations };
}
