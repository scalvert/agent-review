// A separate process that records one reviewer run.
//   node run-slot.mjs <root> <repo> <key> <slot> <model> <head>
import { openReview } from '../../src/index.mjs';

// The tests pass every argument.
const [root, repo, key, slot, model, head] =
  /** @type {[string, string, string, string, string, string]} */ (process.argv.slice(2));
try {
  const r = openReview(root, { repo, key }).recordRun({
    slot,
    status: 'ok',
    model,
    head,
    actor: `agent:writer-${slot}`,
    findings: [
      {
        title: `from ${slot}`,
        file: `${slot}.js`,
        line: 1,
        precondition: 'p',
        scenario: 's',
        evidence: 'e',
      },
    ],
  });
  process.stdout.write(JSON.stringify({ changed: r.changed }));
} catch (error) {
  process.stderr.write(JSON.stringify({ code: error.code, message: error.message }));
  // Nothing runs after this, so the process exits with this code.
  process.exitCode = 1;
}
