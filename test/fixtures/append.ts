// A separate writer process for the concurrency tests.
//   node append.ts <root> <repo> <key> <n> [timeoutMs]
import { writeSync } from 'node:fs';
import { openLog } from '../../src/core/store/event-log.ts';

// The tests pass every argument but the last.
const [root, repository, key, n, timeoutMs] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string?,
];
// With AGENT_REVIEW_TEST_BARRIER set, the writer reports that it is ready on
// file descriptor 3 and appends only when its standard input says go, so a
// test can make many writers append at the same moment.
if (process.env.AGENT_REVIEW_TEST_BARRIER) {
  writeSync(3, 'ready');
  await new Promise((go) => process.stdin.once('data', go));
  process.stdin.destroy();
}

const log = openLog(
  root,
  { repo: repository, key },
  { lock: timeoutMs ? { timeoutMs: Number(timeoutMs) } : undefined }
);
try {
  const r = log.append([
    { type: 'test.wrote', actor: `agent:writer-${n}`, data: { n: Number(n) } },
  ]);
  process.stdout.write(JSON.stringify(r));
} catch (error) {
  // A StoreError: it carries a code and a message.
  const { code, message } = error as { code?: unknown; message?: unknown };
  process.stderr.write(JSON.stringify({ code, message }));
  // Nothing runs after this, so the process exits with this code.
  process.exitCode = 1;
}
