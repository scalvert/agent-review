import { run } from '@ai-hero/sandcastle';
import { seatbelt } from '@ai-hero/sandcastle/sandboxes/seatbelt';
import { REVIEW_AGENTS } from './agents.js';

/**
 * Sends one trivial prompt to each review agent and prints its reply.
 *
 *   npm run review:smoke
 *
 * Checks that both agents start, log in and answer, read-only, in the sandbox.
 * It calls the models, so it is not part of `npm test`. Exits 1 if either agent
 * fails, gives no reply or commits anything.
 */
const PROMPT = 'Reply with the single word READY and nothing else. Do not run any tools.';

let isFailed = false;
for (const agent of REVIEW_AGENTS) {
  const label = `${agent.name} (${agent.model}, family ${agent.family})`;
  const replies: string[] = [];
  try {
    const result = await run({
      name: `review-smoke-${agent.name}`,
      agent: agent.provider(),
      sandbox: seatbelt(),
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
      console.error(`${label}: committed during a read-only run.`);
      isFailed = true;
      continue;
    }
    const reply = replies.join('').trim();
    if (reply) {
      console.log(`${label}: ${reply}`);
    } else {
      console.error(`${label}: no reply. Run log: ${result.logFilePath ?? 'none'}`);
      isFailed = true;
    }
  } catch (error) {
    console.error(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    isFailed = true;
  }
}

if (isFailed) process.exitCode = 1;
