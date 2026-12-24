#!/usr/bin/env node
// The agent-review bin. The command line itself is run.ts.
import { main } from "./run.ts";

process.exitCode = main(process.argv.slice(2));
