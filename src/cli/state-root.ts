// The command line's state root. First match wins:
//
//   1. $PTAL_STATE_DIR
//   2. $AGENT_REVIEWS_STATE_DIR, the name before the rename to ptal, with a
//      warning
//   3. $SCALVERT_STATE_DIR, the v1 tools' older name, with a warning
//   4. $XDG_STATE_HOME/ptal, else ~/.local/state/ptal
//
// With 4, when the ptal directory holds no reviews and has never been copied
// into, and an older directory does hold reviews, the older directory is
// copied into it once: agent-reviews under the same state directory, else
// ~/.local/state/scalvert, which holds v1 ledgers from before the earlier
// rename. The copy goes to a temporary sibling, which is renamed into place
// with a migrated-from.json marker inside it, so a failure leaves no new
// directory and the next run tries again. The older directory is only read:
// no file in it is changed, moved or deleted. An explicit directory, from
// 1 to 3 or from --state, turns the copy off.
//
// The library's defaultStateRoot() has only 1, 2 and 4, and never copies;
// this is the command line's compatibility layer.
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// The marker the copy leaves in the new directory.
export const MIGRATION_MARKER = 'migrated-from.json';
export const MIGRATION_SCHEMA = 'ptal.migration/v1';

/**
 * Where the command line's state is, and what to copy there first.
 */
export interface StateRootChoice {
  root: string;
  // One per older environment variable that was used in place of the new one.
  warnings: string[];
  // An older directory to copy into root before the command runs, or null.
  copyFrom: string | null;
}

/**
 * Whether a state directory holds reviews of either version.
 * @param root The directory.
 * @returns True when it has reviews/ or v2/.
 */
const hasReviews = (root: string): boolean =>
  existsSync(path.join(root, 'reviews')) || existsSync(path.join(root, 'v2'));

/**
 * Chooses the state root, without touching the disk beyond reading it.
 * @param environment The environment variables.
 * @param home The home directory.
 * @returns The root, the warnings for older variable names, and the directory
 * to copy from, if any.
 */
export function chooseStateRoot(
  environment: Record<string, string | undefined> = process.env,
  home: string = homedir()
): StateRootChoice {
  if (environment.PTAL_STATE_DIR)
    return { root: environment.PTAL_STATE_DIR, warnings: [], copyFrom: null };
  for (const old of ['AGENT_REVIEWS_STATE_DIR', 'SCALVERT_STATE_DIR']) {
    const value = environment[old];
    if (value)
      return {
        root: value,
        warnings: [`${old} is an old name: set PTAL_STATE_DIR instead`],
        copyFrom: null,
      };
  }
  const stateHome = environment.XDG_STATE_HOME || path.join(home, '.local', 'state');
  const root = path.join(stateHome, 'ptal');
  if (hasReviews(root) || existsSync(path.join(root, MIGRATION_MARKER)))
    return { root, warnings: [], copyFrom: null };
  const older = [
    path.join(stateHome, 'agent-reviews'),
    path.join(home, '.local', 'state', 'scalvert'),
  ].find((directory) => hasReviews(directory));
  return { root, warnings: [], copyFrom: older ?? null };
}

/**
 * Copies an older state directory into a new one, once. The copy is made in
 * a temporary sibling and renamed into place, with the marker already in it,
 * so the new directory either holds the whole copy and the marker or does
 * not exist. The older directory is only read.
 * @param from The older directory.
 * @param to The new directory. It must not exist, or be empty.
 * @param options Stand-ins for tests.
 * @param options.copy Copies a directory's contents into an existing directory.
 * @param options.now The time to record.
 */
export function copyLegacyState(
  from: string,
  to: string,
  {
    copy = (source: string, destination: string) => {
      // Copy entry by entry: from Node 24, cpSync with errorOnExist refuses a
      // destination directory that already exists, even an empty one, and the
      // temporary directory always exists. Each entry's target does not.
      for (const entry of readdirSync(source)) {
        cpSync(path.join(source, entry), path.join(destination, entry), {
          recursive: true,
          preserveTimestamps: true,
          errorOnExist: true,
          force: false,
        });
      }
    },
    now = () => new Date(),
  }: {
    copy?: ((source: string, destination: string) => void) | undefined;
    now?: (() => Date) | undefined;
  } = {}
): void {
  if (existsSync(to) && readdirSync(to).length > 0)
    throw new Error(
      `cannot copy the reviews in ${from} to ${to}: ${to} already holds other files. Move it aside, or set PTAL_STATE_DIR`
    );
  const parent = path.dirname(to);
  mkdirSync(parent, { recursive: true });
  const temporary = mkdtempSync(path.join(parent, `.${path.basename(to)}.copy-`));
  try {
    copy(from, temporary);
    writeFileSync(
      path.join(temporary, MIGRATION_MARKER),
      `${JSON.stringify({ schema: MIGRATION_SCHEMA, from, copiedAt: now().toISOString() }, null, 2)}\n`
    );
    if (existsSync(to)) rmdirSync(to);
    renameSync(temporary, to);
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    const why = error instanceof Error ? error.message : String(error);
    throw new Error(
      `could not copy the reviews in ${from} to ${to}: ${why}. Nothing was copied, and the next run tries again`,
      { cause: error }
    );
  }
}

/**
 * The state root the command line uses, after any one-time copy.
 * @param environment The environment variables.
 * @param home The home directory.
 * @param warn Told of each warning: an older variable name, or the copy.
 * @returns The state root.
 */
export function cliStateRoot(
  environment: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  warn: (message: string) => void = () => {}
): string {
  const choice = chooseStateRoot(environment, home);
  for (const w of choice.warnings) warn(w);
  if (choice.copyFrom) {
    copyLegacyState(choice.copyFrom, choice.root);
    warn(
      `copied the reviews in ${choice.copyFrom} to ${choice.root}, once; the old directory is unchanged. Remove any older agent-review install, as it still writes there`
    );
  }
  return choice.root;
}
