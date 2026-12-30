import { execFileSync } from 'node:child_process';
import { reviewAgents } from './agents.js';
import { runInSeatbelt } from '../../.sandcastle/logins.ts';

/**
 * Has each review agent run one command in the sandbox and report its output.
 *
 *   npm run review:smoke
 *
 * Checks that both agents start, log in and can run a command in the sandbox,
 * which a review needs to read the change with `git`. It calls the models, so
 * it is not part of `npm test`. Exits 1 if either agent fails, does not reply
 * with the commit, or commits anything.
 */
const PROMPT =
  'Run the shell command `git rev-parse HEAD` and reply with its output, the commit hash, and nothing else. Change no files.';

const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
let isFailed = false;
for (const agent of reviewAgents()) {
  const label = `${agent.name} (${agent.model}, family ${agent.family})`;
  const replies: string[] = [];
  try {
    const result = await runInSeatbelt({
      name: `review-smoke-${agent.name}`,
      agent: agent.provider(),
      prompt: PROMPT,
      maxIterations: 1,
      logging: {
        type: 'file',
        path: `.sandcastle/logs/review-smoke-${agent.name}.log`,
        onAgentStreamEvent: (event) => {
          if (event.type === 'text') replies.push(event.message);
        },
      },
    });
    if (result.commits.length > 0) {
      console.error(`${label}: committed during the smoke test.`);
      isFailed = true;
      continue;
    }
    const reply = replies.join('').trim();
    if (reply.includes(head)) {
      console.log(`${label}: ran git and replied ${head}`);
    } else {
      console.error(
        `${label}: expected the commit ${head}, got ${JSON.stringify(reply)}. Run log: ${result.logFilePath ?? 'none'}`
      );
      isFailed = true;
    }
  } catch (error) {
    console.error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    isFailed = true;
  }
}

if (isFailed) process.exitCode = 1;
