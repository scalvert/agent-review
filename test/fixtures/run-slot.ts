// A separate process that records one reviewer run.
//   node run-slot.ts <root> <repo> <key> <slot> <model> <head>
import { openReview } from "../../src/index.ts";

// The tests pass every argument.
const [root, repo, key, slot, model, head] = process.argv.slice(2) as [string, string, string, string, string, string];
try {
  const r = openReview(root, { repo, key }).recordRun({
    slot,
    status: "ok",
    model,
    head,
    actor: `agent:writer-${slot}`,
    findings: [{ title: `from ${slot}`, file: `${slot}.js`, line: 1, precondition: "p", scenario: "s", evidence: "e" }],
  });
  process.stdout.write(JSON.stringify({ changed: r.changed }));
} catch (e) {
  // Whatever was thrown goes back to the parent test, which checks the code.
  const err = e as { code?: unknown; message?: unknown };
  process.stderr.write(JSON.stringify({ code: err.code, message: err.message }));
  process.exit(1);
}
