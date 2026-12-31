// A separate process that records one reviewer run.
//   node run-slot.ts <root> <repo> <key> <slot> <model> <head>
import { openReview } from '../../src/index.ts';

// The tests pass every argument.
const [root, repository, key, slot, model, head] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
try {
  const r = openReview(root, { repo: repository, key }).recordRun({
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
  // A StoreError or WorkflowError: both carry a code and a message.
  const { code, message } = error as { code?: unknown; message?: unknown };
  process.stderr.write(JSON.stringify({ code, message }));
  // Nothing runs after this, so the process exits with this code.
  process.exitCode = 1;
}
