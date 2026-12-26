// Recorded GitLab responses, replayed through a fake glab, so no test
// reaches a real code host.
import { readFileSync } from 'node:fs';
import type { HostRunner } from '../src/adapters/host.ts';

/**
 * Reads a recording from test/fixtures/gitlab.
 * @param name The file's name.
 * @returns Its parsed JSON.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded host JSON
function fixture(name: string): any {
  return JSON.parse(
    readFileSync(new URL(`fixtures/gitlab/${name}`, import.meta.url), 'utf8')
  ) as unknown;
}

/**
 * Recorded REST responses, by "METHOD path". Each test takes a fresh copy.
 * @returns The recordings.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded host JSON
export const gitlabRecordings = (): Record<string, any> => fixture('rest.json');

/**
 * The discussions a submitted review opens: its body and two line comments.
 * @returns The recorded discussions.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded host JSON
export const discussionsAfterReview = (): any[] => fixture('discussions-after-review.json');

export const MR = 'projects/acme%2Fwidgets/merge_requests/9';

/**
 * The recordings after a review is published: the discussions it opened
 * follow the ones there before.
 * @returns The recordings.
 */
export function afterReview(): Record<string, unknown> {
  const rest = gitlabRecordings();
  rest[`GET ${MR}/discussions`] = [...rest[`GET ${MR}/discussions`], ...discussionsAfterReview()];
  return rest;
}

/**
 * Whether a request publishes something others can see. A draft note is
 * private to its author until the one bulk publish posts the whole review,
 * so creating or deleting one is not a write to the change.
 * @param call The request.
 * @param call.method Its HTTP method.
 * @param call.path Its API path.
 * @returns Whether it is a write.
 */
export const isPublished = ({ method, path }: { method: string; path: string }): boolean =>
  method !== 'GET' && !/\/draft_notes(\/\d+)?$/.test(path);

/**
 * One request the adapter sent through glab.
 */
export interface GlabCall {
  method: string;
  path: string;
  hostname: string | null;
  body: unknown;
}

/**
 * A fake glab that answers `glab api` requests from recordings keyed by
 * "METHOD path". A path's page parameters are ignored unless a recording
 * names that page. A request without a recording fails with HTTP 404, as
 * glab does; an Error recorded for it is thrown.
 * @param responses The responses, by "METHOD path".
 * @returns The runner and the requests it received.
 */
export function recordedGlab(responses: Record<string, unknown>): {
  glab: HostRunner;
  calls: GlabCall[];
} {
  const calls: GlabCall[] = [];
  const glab: HostRunner = (cliArguments, input) => {
    const flag = (name: string): string | null => {
      const index = cliArguments.indexOf(name);
      return index === -1 ? null : (cliArguments[index + 1] ?? null);
    };
    const method = flag('--method');
    const path = cliArguments.at(-1) ?? '';
    if (!method || cliArguments[0] !== 'api')
      throw new Error(`unexpected glab ${cliArguments.join(' ')}`);
    if ((input === undefined) !== (flag('--input') === null))
      throw new Error('a body goes on standard input with --input -');
    calls.push({
      method,
      path,
      hostname: flag('--hostname'),
      body: input === undefined ? undefined : (JSON.parse(input) as unknown),
    });
    const exact = `${method} ${path}`;
    const key = Object.hasOwn(responses, exact)
      ? exact
      : `${method} ${path.replace(/[?&]per_page=100&page=\d+$/, '')}`;
    if (!Object.hasOwn(responses, key))
      throw Object.assign(new Error(`glab: 404 Not Found (HTTP 404)`), { status: 404 });
    const response = responses[key];
    if (response instanceof Error) throw response;
    return response === null ? '' : JSON.stringify(response);
  };
  return { glab, calls };
}
