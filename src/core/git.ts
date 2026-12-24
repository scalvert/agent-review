// The git interface the core calls. The core never runs programs itself:
// an adapter (src/adapters/git.ts) implements this for a real repository,
// and tests can implement it in memory.

/**
 * Reads commits and files, which is all the trusted policy needs.
 */
export interface GitReader {
  /**
   * The full commit SHA a ref or SHA names.
   * @param revision A branch, tag, SHA or other revision.
   * @returns The commit SHA; throws when it is not a commit.
   */
  resolveCommit(revision: string): string;
  /**
   * A file's bytes at a commit.
   * @param commit The commit SHA.
   * @param path The repository-relative path.
   * @returns The bytes, or null when the file does not exist there.
   */
  readFile(commit: string, path: string): Buffer | null;
}

/**
 * Everything the core asks of git when it starts a review.
 */
export interface GitAdapter extends GitReader {
  /**
   * The best common ancestor of two commits.
   * @param a One commit SHA.
   * @param b The other.
   * @returns The merge base's SHA.
   */
  mergeBase(a: string, b: string): string;
  /**
   * The paths that changed between two commits.
   * @param base The commit before.
   * @param head The commit after.
   * @returns Repository-relative paths.
   */
  changedPaths(base: string, head: string): string[];
}
