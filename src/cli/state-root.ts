// The command line's state root. It follows the lookup of the v1 review
// tools, so existing ledgers and new reviews share one root (v1 ledgers in
// reviews/, v2 reviews in v2/). First match wins:
//
//   1. $AGENT_REVIEWS_STATE_DIR
//   2. $SCALVERT_STATE_DIR, the v1 tools' older name
//   3. ~/.local/state/scalvert, if it holds v1 reviews and the default root
//      holds no reviews of either version, so ledgers from before the
//      rename stay in use
//   4. $XDG_STATE_HOME/agent-reviews, else ~/.local/state/agent-reviews
//
// The library's defaultStateRoot() has only 1 and 4, with no tool-specific
// locations; this is the command line's compatibility layer.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * The state root the command line uses.
 * @param environment The environment variables.
 * @param home The home directory.
 * @returns The state root.
 */
export function cliStateRoot(
  environment: Record<string, string | undefined> = process.env,
  home: string = homedir()
): string {
  const explicit = environment.AGENT_REVIEWS_STATE_DIR || environment.SCALVERT_STATE_DIR;
  if (explicit) return explicit;
  const current = path.join(
    environment.XDG_STATE_HOME || path.join(home, '.local', 'state'),
    'agent-reviews'
  );
  const legacy = path.join(home, '.local', 'state', 'scalvert');
  const hasReviews = (root: string): boolean =>
    existsSync(path.join(root, 'reviews')) || existsSync(path.join(root, 'v2'));
  if (!hasReviews(current) && existsSync(path.join(legacy, 'reviews'))) return legacy;
  return current;
}
