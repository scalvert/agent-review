// Where review state lives. The core takes an explicit state root; callers
// decide it. defaultStateRoot() is the portable default, with no personal or
// tool-specific locations.
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { StoreError, INVALID } from './errors.mjs';

/**
 * The portable default state root: AGENT_REVIEWS_STATE_DIR, else
 * agent-reviews under the XDG state directory.
 * @param {Record<string, string | undefined>} [environment] The environment to read.
 * @param {string} [home] The home directory.
 * @returns {string} The state root.
 */
export function defaultStateRoot(environment = process.env, home = homedir()) {
  if (environment.AGENT_REVIEWS_STATE_DIR) return environment.AGENT_REVIEWS_STATE_DIR;
  return path.join(
    environment.XDG_STATE_HOME || path.join(home, '.local', 'state'),
    'agent-reviews'
  );
}

/**
 * Percent-encodes everything except letters, digits, ".", "-" and "_", so
 * distinct keys such as "a/b" and "a_b" never share a path. The same encoding
 * as the v1 ledgers, so a v1 file and its v2 directory have the same name.
 * @param {unknown} key A review key: a pull request number or a branch name.
 * @returns {string} The file name for it.
 */
export function keyFile(key) {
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

export const decodeKeyFile = (name) => decodeURIComponent(name);

/**
 * Checks a review reference.
 * @param {{ repo?: unknown, key?: unknown }} [reference] The review's repository, as owner/name, and its key.
 * @returns {{ repo: string, key: string }} The reference, with the key as a string.
 */
export function checkReference({ repo, key } = {}) {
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
 * @param {string} root The state root.
 * @param {{ repo?: unknown, key?: unknown }} reference The review.
 * @returns {{ dir: string, log: string, snapshot: string, lock: string, work: string }} The
 * review's directory, and its log, snapshot, lock and work directory within it.
 */
export function reviewPaths(root, reference) {
  const { repo, key } = checkReference(reference);
  // checkReference has matched repo against owner/name, so there are two parts.
  const [owner, name] = /** @type {[string, string]} */ (repo.split('/', 2));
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
 * @param {string} parent The directory to list.
 * @returns {string[]} Its subdirectories' names.
 */
const subdirectories = (parent) =>
  readdirSync(parent, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

/**
 * Every v2 review under a state root.
 * @param {string} root The state root.
 * @returns {{ repo: string, key: string }[]} Each review's repository and key.
 */
export function listReviews(root) {
  const v2 = path.join(root, 'v2');
  if (!existsSync(v2)) return [];
  return subdirectories(v2).flatMap((owner) =>
    subdirectories(path.join(v2, owner)).flatMap((name) =>
      subdirectories(path.join(v2, owner, name))
        .filter((k) => existsSync(path.join(v2, owner, name, k, 'events.jsonl')))
        .map((k) => ({ repo: `${owner}/${name}`, key: decodeKeyFile(k) }))
    )
  );
}

/**
 * Where a v1 ledger for the same review would be, under a v1 state root.
 * @param {string} v1Root The v1 state root.
 * @param {{ repo?: unknown, key?: unknown }} reference The review.
 * @returns {string} The v1 ledger's path.
 */
export function legacyV1Path(v1Root, reference) {
  const { repo, key } = checkReference(reference);
  return path.join(v1Root, 'reviews', repo, `${keyFile(key)}.json`);
}
