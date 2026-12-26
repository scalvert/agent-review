// Recorded GitHub responses, replayed through fakes of gh, so no test
// reaches a real code host.
import { readFileSync } from 'node:fs';
import type { GitHubApi } from '../src/adapters/github.ts';
import type { HostRunner } from '../src/adapters/host.ts';

/**
 * Reads a recording from test/fixtures/github.
 * @param name The file's name.
 * @returns Its parsed JSON.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded host JSON
function fixture(name: string): any {
  return JSON.parse(
    readFileSync(new URL(`fixtures/github/${name}`, import.meta.url), 'utf8')
  ) as unknown;
}

/**
 * Recorded GraphQL responses, by situation. Each test takes a fresh copy.
 * @returns The recordings.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded host JSON
export const graphqlRecordings = (): Record<string, any> => fixture('graphql.json');

/**
 * Recorded REST responses, by API path. Each test takes a fresh copy.
 * @returns The recordings.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- recorded host JSON
export const restRecordings = (): Record<string, any> => fixture('rest.json');

/**
 * One GraphQL request the adapter sent through gh.
 */
export interface GhCall {
  operation: string;
  query: string;
  variables: Record<string, unknown>;
}

/**
 * A fake gh that answers GraphQL requests from recordings, by operation
 * name, in order. An Error in the script is thrown, as gh does when it fails.
 * @param script The responses for each operation, in the order they are asked for.
 * @returns The runner and the requests it received.
 */
export function recordedGh(script: Record<string, unknown[]>): {
  gh: HostRunner;
  calls: GhCall[];
} {
  const queues = new Map(Object.entries(script).map(([name, list]) => [name, [...list]]));
  const calls: GhCall[] = [];
  const gh: HostRunner = (cliArguments, input) => {
    if (cliArguments.join(' ') !== 'api graphql --input -')
      throw new Error(`unexpected gh ${cliArguments.join(' ')}`);
    const request = JSON.parse(input ?? '') as {
      query: string;
      variables: Record<string, unknown>;
    };
    const operation = /^\s*(?:query|mutation)\s+(\w+)/.exec(request.query)?.[1] ?? '';
    calls.push({ operation, query: request.query, variables: request.variables });
    const next = queues.get(operation)?.shift();
    if (next === undefined) throw new Error(`no recorded response for ${operation}`);
    if (next instanceof Error) throw next;
    return typeof next === 'string' ? next : JSON.stringify(next);
  };
  return { gh, calls };
}

/**
 * A fake REST reader that answers from recordings by path, ignoring page
 * parameters. A path without a recording fails with status 404.
 * @param responses The responses, by path.
 * @returns The reader.
 */
export function recordedApi(responses: Record<string, unknown>): GitHubApi {
  return (endpoint: string) => {
    const key = endpoint.replace(/[?&]per_page=100&page=\d+$/, '');
    if (!Object.hasOwn(responses, key))
      throw Object.assign(new Error(`gh api ${endpoint}: HTTP 404`), { status: 404 });
    const response = responses[key];
    if (response instanceof Error) throw response;
    return structuredClone(response);
  };
}
