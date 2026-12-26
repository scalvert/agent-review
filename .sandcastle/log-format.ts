/**
 * Turns the factory's raw output and Sandcastle's run logs into something a
 * person can follow: phases as headers, each tool call collapsed to one dim
 * line, and the agent's own notes in plain text with space around them.
 *
 * Sandcastle writes a tool call as `Name(args)` in one write, so a heredoc or
 * a commit message keeps all its lines, and the agent's text as raw chunks.
 * Nothing in the file marks where a tool call ends, so the formatter counts
 * parentheses and ends the call on the line that balances them.
 */

/** A style name that `node:util` `styleText` accepts, or several of them. */
export type StyleFormat = string | string[];

/** Applies a style to text; `styleText` in use, a tag in tests. */
export type Style = (format: StyleFormat, text: string) => string;

export interface LogFormatterOptions {
  style: Style;
  /** Columns available; tool calls are cut to fit. */
  width: number;
  /** The time to show beside each new block, or undefined to show none. */
  now?: (() => Date | undefined) | undefined;
}

export interface LogFormatter {
  /** Formats one line of input and returns the lines to print, perhaps none. */
  format(line: string): string[];
  /** Prints what is still held, such as a tool call the input ended inside. */
  end(): string[];
}

const GUTTER = 9;
const MAX_CALL_LINES = 500;

const PHASE = [
  /^Setting up sandbox( done \(.+\))?$/,
  /^Expanding shell expressions( done \(.+\))?$/,
  /^Capturing session( done \(.+\))?$/,
  /^Collecting commits( done \(.+\))?$/,
  /^Agent (started|stopped)$/,
  /^Agent signaled completion/,
  /^Run complete:/,
  /^Context window:/,
  /^Sandcastle Run$/,
];

/** Output of npm, git and Vitest that the factory passes through: kept, but dim. */
const NOISE = [
  /^> /,
  /^\s*[✓↓]/,
  /^ RUN /,
  /^\s+(Test Files|Tests|Start at|Duration) /,
  /^(ESM|DTS|CLI) /,
  /^npm (warn|notice)/,
  /^added \d+ packages/,
  /^(Enumerating|Counting|Delta compression|Compressing|Writing|Total \d+)/,
  /^remote:/,
  /^To https?:/,
  /^\s+[0-9a-f]{7,}\.\.[0-9a-f]{7,} /,
  /^ \* \[new branch\]/,
  /^branch '.+' set up to track/,
  /^Checking formatting/,
  /^All matched files use Prettier/,
  /^Preparing worktree/,
  /^Reusing worktree/,
  /^Run succeeded but worktree has uncommitted changes/,
  /^\s+To (review|clean up):/,
  /^\s+tail -f /,
];

/**
 * Creates a formatter that keeps the state a log needs across lines: whether a
 * tool call is still open, and what kind of block printed last.
 * @param options How to style, how wide to print, and the clock for the gutter.
 * @returns A formatter to push lines through.
 */
export function createLogFormatter(options: LogFormatterOptions): LogFormatter {
  const { style, width } = options;
  let call: { name: string; lines: string[]; depth: number } | undefined;
  let last: "none" | "text" | "call" | "phase" | "blank" = "none";
  let inSummary = false;

  const gutter = (first: boolean): string => {
    if (!options.now) return "";
    const time = first ? options.now() : undefined;
    if (!time) return " ".repeat(GUTTER);
    return style("dim", time.toTimeString().slice(0, 8)) + " ";
  };

  /** Starts a block of a new kind with one blank line, so kinds stand apart. */
  const block = (kind: typeof last, lines: string[]): string[] => {
    const out = kind !== last && last !== "none" && last !== "blank" && kind !== "phase" ? [""] : [];
    lines.forEach((line, index) => out.push(gutter(index === 0 && kind !== last) + line));
    last = kind;
    return out;
  };

  const inline = (text: string): string =>
    text
      .replace(/\*\*([^*]+)\*\*/g, (_, bold: string) => style("bold", bold))
      .replace(/`([^`]+)`/g, (_, code: string) => style("cyan", code));

  const fit = (text: string, room: number): string =>
    text.length > room ? `${text.slice(0, Math.max(room - 1, 1))}…` : text;

  const closeCall = (): string[] => {
    if (!call) return [];
    const { name, lines } = call;
    call = undefined;
    const body = lines.join("\n");
    const first = lines[0]?.trim() ?? "";
    const room = width - (options.now ? GUTTER : 0) - name.length - 4;
    let summary = style("yellow", `${name} `) + style("dim", fit(first, room));
    const extra = lines.length - 1;
    if (extra > 0) summary += style("dim", ` (+${extra} line${extra === 1 ? "" : "s"})`);
    const out = [summary];
    const message = /git commit\b[^\n]*?-m\s+["']([^"'\n]+)/.exec(body);
    if (message?.[1]) out.push(`  ${style("green", "commit")} ${message[1]}`);
    return block("call", out);
  };

  /** Adds a line to the open tool call and closes it once its parentheses balance. */
  const extendCall = (line: string): string[] => {
    if (!call) return [];
    call.lines.push(line);
    call.depth += depthOf(line);
    if (call.depth <= 0) {
      const lines = call.lines;
      const lastLine = lines.at(-1) ?? "";
      lines[lines.length - 1] = lastLine.replace(/\)\s*$/, "");
      return closeCall();
    }
    if (call.lines.length >= MAX_CALL_LINES) return closeCall();
    return [];
  };

  const factoryLine = (line: string): string[] | undefined => {
    let match = /^=== #(\d+) (.+) ===$/.exec(line);
    if (match) {
      last = "none";
      return ["", style(["bold", "inverse"], ` #${match[1]} ${match[2]} `), ""];
    }
    if (/^Opened pull request: |^Pushed to the open pull request: /.test(line)) {
      return block("phase", [style("green", `↑ ${line}`)]);
    }
    if (/^Merged #\d+/.test(line)) return block("phase", [style(["green", "bold"], `✔ ${line}`)]);
    if (/^Pull request #\d+: approved/.test(line)) return block("phase", [style("green", `✔ ${line}`)]);
    if (/^Pull request #\d+: /.test(line)) return block("phase", [style("yellow", `● ${line}`)]);
    if (/^(Checks failed|CI failed|The pass failed)/.test(line)) {
      return block("phase", [style("red", `✘ ${line}`)]);
    }
    if (/^#\d+: /.test(line) || /needs-human/.test(line)) {
      return block("phase", [style("red", `✘ ${line}`)]);
    }
    if (/^Deleted issue-\d+:|^Moved #\d+/.test(line)) return block("phase", [style("dim", `· ${line}`)]);
    match = /^\[([^\]]+)\] Started on branch (.+)$/.exec(line);
    if (match) return block("phase", [style("cyan", `▸ ${match[1]}`) + style("dim", ` on ${match[2]}`)]);
    if (/^Pass finished at /.test(line)) {
      last = "none";
      return ["", style("bold", line)];
    }
    if (/^ {2}(Merged|Waiting|Needs a person)/.test(line)) return [`  ${line.trim()}`];
    if (/^Next pass in /.test(line)) return [style("dim", line), ""];
    return undefined;
  };

  const push = (raw: string): string[] => {
    const line = raw.replace(/\r$/, "");
    if (call) return extendCall(line);

    if (line.trim() === "") {
      if (last === "blank" || last === "none") return [];
      last = "blank";
      return [""];
    }

    let match = /^--- Run started: (.+) ---$/.exec(line);
    if (match) {
      const at = new Date(match[1] ?? "");
      const when = Number.isNaN(at.getTime()) ? match[1] : at.toLocaleString();
      last = "none";
      inSummary = true;
      return ["", style(["bold", "magenta"], `━━ Run started ${when} ━━`)];
    }
    if (inSummary && /^ {2}\w[\w ]*: /.test(line)) return block("phase", [style("dim", line)]);
    match = /^Iteration (\d+)\/(\d+)$/.exec(line);
    if (match) {
      inSummary = false;
      return block("phase", [style(["bold", "cyan"], `▸ Iteration ${match[1]} of ${match[2]}`)]);
    }
    if (PHASE.some((pattern) => pattern.test(line))) {
      return block("phase", [style("dim", `· ${line}`)]);
    }
    if (/^ {2}\S.* → ~\d+ tokens$/.test(line) || line === "  npm install") {
      return block("phase", [style("dim", `  ${line.trim()}`)]);
    }

    match = /^<promise>(\w+)<\/promise>$/.exec(line.trim());
    if (match) return block("phase", [style(["green", "bold"], `✔ ${match[1] === "COMPLETE" ? "Complete" : match[1]}`)]);
    match = /^<verdict>(\w+)<\/verdict>$/.exec(line.trim());
    if (match) {
      return block("phase", [
        match[1] === "APPROVE"
          ? style(["green", "bold"], "✔ Approved")
          : style(["red", "bold"], "✘ Changes requested"),
      ]);
    }

    const factory = factoryLine(line);
    if (factory) return factory;

    match = /^([A-Z][A-Za-z]*)\((.*)$/.exec(line);
    if (match) {
      call = { name: match[1] ?? "Tool", lines: [], depth: 1 };
      return extendCall(match[2] ?? "");
    }

    if (NOISE.some((pattern) => pattern.test(line))) return block("phase", [style("dim", line)]);

    // The agent's messages arrive as chunks with no line break between them,
    // so one message's last sentence runs into the next one's first.
    const sentences = line.split(/(?<=[a-z0-9)`][.!?:])(?=[A-Z][a-z])/);
    return block(
      "text",
      sentences.map((sentence) => {
        const bullet = /^(\s*)[-*] (.*)$/.exec(sentence);
        return bullet ? `${bullet[1]}  • ${inline(bullet[2] ?? "")}` : inline(sentence);
      }),
    );
  };

  return {
    format: push,
    end: () => (call ? closeCall() : []),
  };
}

/**
 * How much a line changes the count of open parentheses.
 * @param line One line of a tool call's arguments.
 * @returns Opening parentheses minus closing ones.
 */
function depthOf(line: string): number {
  let depth = 0;
  for (const character of line) {
    if (character === "(") depth++;
    else if (character === ")") depth--;
  }
  return depth;
}
