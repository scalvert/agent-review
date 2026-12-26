// A separate writer process for the concurrency tests.
//   node append.ts <root> <repo> <key> <n> [timeoutMs]
import { openLog } from '../../src/core/store/event-log.ts';

// The tests pass every argument but the last.
const [root, repo, key, n, timeoutMs] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string?,
];
const log = openLog(
  root,
  { repo, key },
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
