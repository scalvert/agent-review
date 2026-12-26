import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { styleText } from "node:util";
import { createLogFormatter, type LogFormatter, type StyleFormat } from "./log-format.ts";

/**
 * Shows the factory's logs in a form a person can follow.
 *
 *   npm run factory:watch                  the newest run log, switching to each new one
 *   npm run factory:watch -- <file>        one file, then what is added to it
 *   <command> | npm run factory:watch      whatever arrives on standard input
 *
 * Run logs are under `.sandcastle/logs/`. The factory service writes its own
 * output to `~/Library/Logs/ptal-factory.log`; pass that path to follow it.
 * Colors follow the terminal: `NO_COLOR` or a pipe turns them off.
 */
const LOGS = ".sandcastle/logs";
const POLL_MS = 300;
const NEWEST_MS = 2000;

const style = (format: StyleFormat, text: string) =>
  styleText(format as Parameters<typeof styleText>[0], text, { stream: process.stdout });
const width = () => process.stdout.columns || 100;

/** Prints formatted lines, adding the time beside new blocks once the history is shown. */
function makeFormatter(): { formatter: LogFormatter; live: () => void } {
  let isLive = false;
  const formatter = createLogFormatter({
    style,
    width: width(),
    now: () => (isLive ? new Date() : undefined),
  });
  return { formatter, live: () => (isLive = true) };
}

/**
 * Follows a file from the start: prints what it holds, then what is added.
 * @param file The file to follow.
 * @param formatter The formatter to print through.
 * @returns A function that reads what was added since the last call.
 */
function follow(file: string, formatter: LogFormatter): () => void {
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(64 * 1024);
  let offset = 0;
  let rest = "";
  return () => {
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    // A file that shrank was replaced or truncated; start it over.
    if (size < offset) offset = 0;
    if (size === offset) return;
    const descriptor = openSync(file, "r");
    try {
      while (offset < size) {
        const read = readSync(descriptor, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (read === 0) break;
        offset += read;
        rest += decoder.write(buffer.subarray(0, read));
      }
    } finally {
      closeSync(descriptor);
    }
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) print(formatter.format(line));
  };
}

function print(lines: string[]) {
  if (lines.length > 0) process.stdout.write(lines.join("\n") + "\n");
}

/**
 * The most recently changed run log.
 * @returns Its path, or undefined when there is none.
 */
function newestLog(): string | undefined {
  if (!existsSync(LOGS)) return undefined;
  let newest: { path: string; mtime: number } | undefined;
  for (const name of readdirSync(LOGS)) {
    if (!name.endsWith(".log")) continue;
    const path = join(LOGS, name);
    const mtime = statSync(path).mtimeMs;
    if (!newest || mtime > newest.mtime) newest = { path, mtime };
  }
  return newest?.path;
}

/**
 * Whether standard input is a pipe or a file. A terminal, or nothing at all as
 * under an agent, means follow the newest log instead.
 * @returns True when there is input to format.
 */
function isPiped(): boolean {
  const input = fstatSync(0);
  return input.isFIFO() || input.isFile();
}

const banner = (path: string) => style(["bold", "blue"], `\n▶ Following ${path}`);

// A reader that closes the pipe early, such as `head`, ends the watch quietly.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const argument = process.argv[2];

if (argument === "--help" || argument === "-h") {
  console.log("Usage: npm run factory:watch [-- <file>]\n       <command> | npm run factory:watch");
} else if (argument === undefined && isPiped()) {
  // Formatting a pipe: no clock, since the lines may be old.
  const formatter = createLogFormatter({ style, width: width() });
  const decoder = new StringDecoder("utf8");
  let rest = "";
  process.stdin.on("data", (chunk: Buffer) => {
    const lines = (rest + decoder.write(chunk)).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) print(formatter.format(line));
  });
  process.stdin.on("end", () => {
    if (rest) print(formatter.format(rest));
    print(formatter.end());
  });
} else if (argument !== undefined) {
  if (!existsSync(argument)) {
    console.error(`${argument} does not exist.`);
    process.exit(1);
  }
  const { formatter, live } = makeFormatter();
  const read = follow(argument, formatter);
  read();
  live();
  setInterval(read, POLL_MS);
} else {
  // One reader per file, so going back to a log (the implementer fixing what
  // the review found, say) continues it instead of printing it again.
  const readers = new Map<string, () => void>();
  let current: { path: string; read: () => void } | undefined;
  const check = () => {
    const path = newestLog();
    if (!path || path === current?.path) return;
    current?.read();
    console.log(banner(path));
    let read = readers.get(path);
    if (!read) {
      const { formatter, live } = makeFormatter();
      read = follow(path, formatter);
      read();
      live();
      readers.set(path, read);
    } else {
      read();
    }
    current = { path, read };
  };
  check();
  if (!current) console.log(style("dim", `No run logs in ${LOGS} yet; waiting for one.`));
  setInterval(() => current?.read(), POLL_MS);
  setInterval(check, NEWEST_MS);
}
