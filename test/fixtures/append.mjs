// A separate writer process for the concurrency tests.
//   node append.mjs <root> <repo> <key> <n> [timeoutMs]
import { openLog } from '../../src/index.mjs';

// The tests pass every argument but the last.
const [root, repo, key, n, timeoutMs] = /** @type {[string, string, string, string, string?]} */ (
  process.argv.slice(2)
);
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
  process.stderr.write(JSON.stringify({ code: error.code, message: error.message }));
  // Nothing runs after this, so the process exits with this code.
  process.exitCode = 1;
}
