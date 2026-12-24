// The agent-review bin. The command line itself is run.mjs. The build
// (tsup.config.ts) adds the #!/usr/bin/env node line to dist/cli/main.js.
import { main } from './run.mjs';

process.exitCode = main(process.argv.slice(2));
