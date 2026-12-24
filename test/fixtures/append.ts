// A separate writer process for the concurrency tests.
//   node append.ts <root> <repo> <key> <n> [timeoutMs]
import { openLog } from "../../src/index.ts";

// The tests pass every argument but the last.
const [root, repo, key, n, timeoutMs] = process.argv.slice(2) as [string, string, string, string, string?];
const log = openLog(root, { repo, key }, { lock: timeoutMs ? { timeoutMs: Number(timeoutMs) } : undefined });
try {
  const r = log.append([{ type: "test.wrote", actor: `agent:writer-${n}`, data: { n: Number(n) } }]);
  process.stdout.write(JSON.stringify(r));
} catch (e) {
  // Whatever was thrown goes back to the parent test, which checks the code.
  const err = e as { code?: unknown; message?: unknown };
  process.stderr.write(JSON.stringify({ code: err.code, message: err.message }));
  process.exit(1);
}
