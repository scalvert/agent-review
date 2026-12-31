// Where review state lives. The core takes an explicit state root; callers
// decide it. defaultStateRoot() is the portable default, with no personal or
// tool-specific locations.
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { StoreError, INVALID } from './errors.ts';

/**
 * A checked review reference: its repository, as owner/name, and its key.
 */
export interface ReviewId {
  repo: string;
  key: string;
}

/**
 * A review reference as a caller gives it, before it is checked. The key may
 * be a pull request number.
 */
export interface ReviewReference {
  repo?: unknown;
  key?: unknown;
}

/**
 * Where a review's files are.
 */
export interface ReviewPaths {
  dir: string;
  log: string;
  snapshot: string;
  lock: string;
  work: string;
}

/**
 * The portable default state root: PTAL_STATE_DIR, else the older
 * AGENT_REVIEWS_STATE_DIR, else ptal under the XDG state directory. It never
 * copies state; the command line copies an older agent-reviews directory on
 * its first run.
 * @param environment The environment to read.
 * @param home The home directory.
 * @returns The state root.
 */
export function defaultStateRoot(
  environment: Record<string, string | undefined> = process.env,
  home: string = homedir()
): string {
  const explicit = environment.PTAL_STATE_DIR || environment.AGENT_REVIEWS_STATE_DIR;
  return (
    explicit || path.join(environment.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'ptal')
  );
}

/**
 * Percent-encodes everything except letters, digits, ".", "-" and "_", so
 * distinct keys such as "a/b" and "a_b" never share a path. The same encoding
 * as the v1 ledgers, so a v1 file and its v2 directory have the same name.
 * @param key A review key: a pull request number or a branch name.
 * @returns The file name for it.
 */
export function keyFile(key: unknown): string {
  return [...String(key)]
    .map((ch) =>
      /[\w.-]/.test(ch)
        ? ch
        : [...Buffer.from(ch)]
            .map((b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`)
            .join('')
    )
    .join('');
}

/**
 * The review key a file name stands for, the reverse of keyFile.
 * @param name The file name.
 * @returns The review key.
 */
export const decodeKeyFile = (name: string): string => decodeURIComponent(name);

/**
 * Checks a review reference.
 * @param reference The review's repository, as owner/name, and its key.
 * @param reference.repo The repository, as owner/name.
 * @param reference.key A pull request number or a branch name.
 * @returns The reference, with the key as a string.
 */
export function checkReference({ repo, key }: ReviewReference = {}): ReviewId {
  if (typeof repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new StoreError(INVALID, `repo must be owner/name, got ${JSON.stringify(repo)}`);
  }
  if (key === undefined || key === null || String(key) === '') {
    throw new StoreError(INVALID, 'key is required: a pull request number or a branch name');
  }
  return { repo, key: String(key) };
}

/**
 * Where a review's files are. v2 state sits under its own directory, so v1
 * tools that scan reviews/ never see it.
 * @param root The state root.
 * @param reference The review.
 * @returns The
 * review's directory, and its log, snapshot, lock and work directory within it.
 */
export function reviewPaths(root: string, reference: ReviewReference): ReviewPaths {
  const { repo, key } = checkReference(reference);
  // checkReference has matched repo against owner/name, so there are two parts.
  const [owner, name] = repo.split('/', 2) as [string, string];
  const directory = path.join(root, 'v2', owner, name, keyFile(key));
  return {
    dir: directory,
    log: path.join(directory, 'events.jsonl'),
    snapshot: path.join(directory, 'snapshot.json'),
    lock: path.join(directory, 'lock'),
    work: path.join(directory, 'work'),
  };
}

/**
 * The names of the directories in a directory.
 * @param parent The directory to list.
 * @returns Its subdirectories' names.
 */
const subdirectories = (parent: string): string[] =>
  readdirSync(parent, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

/**
 * Every v2 review under a state root.
 * @param root The state root.
 * @returns Each review's repository and key.
 */
export function listReviews(root: string): ReviewId[] {
  const v2 = path.join(root, 'v2');
  return existsSync(v2)
    ? subdirectories(v2).flatMap((owner) =>
        subdirectories(path.join(v2, owner)).flatMap((name) =>
          subdirectories(path.join(v2, owner, name))
            .filter((k) => existsSync(path.join(v2, owner, name, k, 'events.jsonl')))
            .map((k) => ({ repo: `${owner}/${name}`, key: decodeKeyFile(k) }))
        )
      )
    : [];
}

/**
 * Where a v1 ledger for the same review would be, under a v1 state root.
 * @param v1Root The v1 state root.
 * @param reference The review.
 * @returns The v1 ledger's path.
 */
export function legacyV1Path(v1Root: string, reference: ReviewReference): string {
  const { repo, key } = checkReference(reference);
  return path.join(v1Root, 'reviews', repo, `${keyFile(key)}.json`);
}
