import { must, OPEN_ALERTS_VARIABLE, type Runner } from "./service.ts";

/**
 * The factory's report to the owner: one pinned issue titled "Factory status",
 * rewritten after every full pass, and an alert, as a macOS notification and a
 * comment on that issue, for what needs the owner. The functions that decide
 * what to write and what to send take GitHub as an injected object, so the
 * tests can check them without `gh`.
 */

/** The title of the issue the factory keeps its status in. */
export const STATUS_TITLE = "Factory status";

/** The label the factory gives work it could not finish. */
const NEEDS_HUMAN = "needs-human";

/** Something the owner needs to act on. */
export interface Alert {
  /** Names the alert, such as the commit it is about. An alert is sent once per key. */
  key: string;
  /** What happened and what the owner should do, in one or two sentences. */
  message: string;
}

/** Something the pass left waiting. */
export interface Waiting {
  /** What waits, such as `#12` or `Dependabot #40`. */
  item: string;
  /** What it waits on, such as `#10, #11` or `its stacked pull request`. */
  on: string;
}

/** An issue the pass split into smaller ones. */
export interface Split {
  /** The issue the pass closed. */
  issue: number;
  /** The issues it filed in its place, in dependency order. */
  pieces: number[];
}

/** What one pass of the factory did, from which the console summary and the status issue are written. */
export interface PassOutcome {
  /** When the pass finished. */
  finishedAt: Date;
  /** The issues and pull requests whose work merged. */
  merged: number[];
  /** The issues split into smaller ones. */
  split: Split[];
  /** What waits, and on what. */
  waiting: Waiting[];
  /** The issues and pull requests labeled `needs-human`. */
  needsHuman: number[];
  /** The alerts the pass raised for the owner. */
  alerts: Alert[];
}

const numbers = (list: number[]) => list.map((number) => `#${number}`).join(", ");
const splitText = (split: Split) => `#${split.issue} into ${numbers(split.pieces)}`;
const waitingText = (waiting: Waiting) => `${waiting.item} waits on ${waiting.on}`;

/**
 * The summary the factory prints at the end of a pass.
 * @param outcome What the pass did.
 * @returns The summary's lines, joined by newlines.
 */
export function passSummary(outcome: PassOutcome): string {
  const line = (items: string[]) => (items.length ? items.join("; ") : "none");
  return [
    `Pass finished at ${outcome.finishedAt.toISOString()}.`,
    `  Merged: ${outcome.merged.length ? numbers(outcome.merged) : "none"}`,
    `  Split: ${line(outcome.split.map(splitText))}`,
    `  Waiting: ${line(outcome.waiting.map(waitingText))}`,
    `  Needs a person (labeled ${NEEDS_HUMAN}; see each one's last comment): ${outcome.needsHuman.length ? numbers(outcome.needsHuman) : "none"}`,
    `  Alerts: ${line(outcome.alerts.map((alert) => alert.message))}`,
  ].join("\n");
}

/**
 * The body of the status issue after a pass.
 * @param outcome What the pass did.
 * @returns The body, in Markdown.
 */
export function statusBody(outcome: PassOutcome): string {
  const section = (heading: string, items: string[], note?: string) =>
    [`### ${heading}`, "", ...(note ? [note, ""] : []), ...(items.length ? items.map((item) => `- ${item}`) : ["None."]), ""];
  return [
    "The factory rewrites this issue after each full pass. Alerts for the owner arrive as comments on it.",
    "",
    `**Last pass finished:** ${outcome.finishedAt.toISOString()}`,
    "",
    ...section("Merged", outcome.merged.map((number) => `#${number}`)),
    ...section("Split", outcome.split.map(splitText)),
    ...section("Waiting", outcome.waiting.map(waitingText)),
    ...section("Needs a person", outcome.needsHuman.map((number) => `#${number}`), `Labeled \`${NEEDS_HUMAN}\`. Each one's last comment says why.`),
    ...section("Open alerts", outcome.alerts.map((alert) => alert.message)),
  ].join("\n").trimEnd() + "\n";
}

/**
 * The issues the factory may work on: all but the status issue, which the
 * factory opens as the owner and so would otherwise look eligible.
 * @param issues The open issues.
 * @returns The issues without the status issue, in the same order.
 */
export function issuesToWork<T extends { title: string }>(issues: T[]): T[] {
  return issues.filter((issue) => issue.title !== STATUS_TITLE);
}

/**
 * The hidden line that ends an alert's comment and names its key, so a later
 * pass can tell the alert was sent.
 * @param key The alert's key.
 * @returns An HTML comment.
 */
export function alertMarker(key: string): string {
  return `<!-- factory-alert: ${key} -->`;
}

/**
 * The comment an alert posts on the status issue.
 * @param alert The alert.
 * @param owner The login of the repository's owner, whom the comment mentions.
 * @returns The comment's body.
 */
export function alertComment(alert: Alert, owner: string): string {
  return `@${owner} ${alert.message}\n\n${alertMarker(alert.key)}`;
}

/**
 * The alerts still to send: those whose key no comment on the status issue
 * names, each key once.
 * @param alerts The alerts raised.
 * @param sentKeys The keys that the status issue's comments name.
 * @returns The alerts to send, in the order raised.
 */
export function pendingAlerts(alerts: Alert[], sentKeys: string[]): Alert[] {
  const seen = new Set(sentKeys);
  return alerts.filter((alert) => {
    if (seen.has(alert.key)) return false;
    seen.add(alert.key);
    return true;
  });
}

/**
 * The alerts the supervisor holds open, read from the environment variable it
 * sets for the factory's pass, so the pass lists them on the status issue.
 * @param value The variable's value, or undefined when the supervisor set none.
 * @returns The open alerts, or none when the variable is unset.
 * @throws When the value is not a JSON list of alerts, each with a string key and message.
 */
export function openAlertsFrom(value: string | undefined): Alert[] {
  if (value === undefined || value === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${OPEN_ALERTS_VARIABLE} is not JSON: ${(error as Error).message}`);
  }
  const isAlert = (entry: unknown): entry is Alert =>
    typeof entry === "object" && entry !== null && typeof (entry as Alert).key === "string" && typeof (entry as Alert).message === "string";
  if (!Array.isArray(parsed) || !parsed.every(isAlert)) {
    throw new Error(`${OPEN_ALERTS_VARIABLE} is not a list of alerts, each with a key and a message: ${value}`);
  }
  return parsed.map(({ key, message }) => ({ key, message }));
}

/** The status issue as GitHub reports it. */
export interface StatusIssue {
  number: number;
  pinned: boolean;
}

/** What the status issue needs from GitHub. Each method throws when GitHub refuses. */
export interface StatusTracker {
  /** The owner's open status issue, or undefined when there is none. */
  find: () => StatusIssue | undefined;
  /** Opens the status issue and returns its number. */
  create: (body: string) => number;
  /** Replaces the issue's body. */
  edit: (issue: number, body: string) => void;
  /** Pins the issue. */
  pin: (issue: number) => void;
  /** The alert keys that the owner's comments on the issue name, from every page. */
  alertKeys: (issue: number) => string[];
  /** Posts a comment on the issue. */
  comment: (issue: number, body: string) => void;
}

/** What sending alerts needs. */
export interface AlertOptions {
  /** GitHub, for the status issue. */
  tracker: StatusTracker;
  /** Shows the owner a notification, and throws when it cannot. */
  notify: (alert: Alert) => void;
  /** The login of the repository's owner. */
  owner: string;
  /** Writes a line to the factory's log. */
  log: (message: string) => void;
}

const PLACEHOLDER_BODY = "The factory writes its state here after its next full pass.";

/**
 * Sends each alert that the status issue's comments do not name yet: first a
 * notification, then a comment on the status issue, opening the issue if
 * there is none. A failure is logged, and the alert stays pending, so the
 * next pass that raises it sends it again.
 * @param alerts The alerts raised.
 * @param options GitHub, the notifier, the owner and the log.
 */
export function sendAlerts(alerts: Alert[], options: AlertOptions): void {
  if (alerts.length === 0) return;
  try {
    const issue = options.tracker.find()?.number ?? options.tracker.create(PLACEHOLDER_BODY);
    sendTo(issue, alerts, options);
  } catch (error) {
    options.log(`Could not read the status issue to send ${alerts.length} alert(s); the next pass tries again: ${(error as Error).message}`);
  }
}

function sendTo(issue: number, alerts: Alert[], options: AlertOptions): void {
  for (const alert of pendingAlerts(alerts, options.tracker.alertKeys(issue))) {
    // The comment is the only record that an alert went out, so it follows a
    // notification that succeeded. A factory that stops between the two shows
    // the notification again on its next pass; posting first would instead
    // lose the notification for good whenever osascript fails.
    try {
      options.notify(alert);
    } catch (error) {
      options.log(`Could not show the notification for alert ${alert.key}, so it posted no comment either; the next pass sends both: ${(error as Error).message}`);
      continue;
    }
    try {
      options.tracker.comment(issue, alertComment(alert, options.owner));
      options.log(`Alerted the owner on #${issue}: ${alert.message}`);
    } catch (error) {
      options.log(`Showed the notification for alert ${alert.key} but could not comment on #${issue}; the next pass sends both: ${(error as Error).message}`);
    }
  }
}

/** What reporting a pass needs beyond {@link AlertOptions}. */
export interface ReportOptions extends AlertOptions {
  /** The issues a run was limited to, or none for a full pass. */
  namedIssues: number[];
}

/**
 * Writes a full pass to the status issue: finds it or opens it, rewrites its
 * body, pins it when GitHub reports it unpinned, and sends the pass's alerts.
 * A run limited to named issues sees only part of the queue, so it leaves the
 * issue alone. Failures are logged, not thrown, because the pass's work is
 * done and the next pass writes the issue again.
 * @param outcome What the pass did.
 * @param options GitHub, the notifier, the owner, the log and the named issues.
 */
export function reportPass(outcome: PassOutcome, options: ReportOptions): void {
  if (options.namedIssues.length > 0) return;
  const { tracker, log } = options;
  const body = statusBody(outcome);
  let issue: StatusIssue;
  try {
    const found = tracker.find();
    if (found) {
      tracker.edit(found.number, body);
      issue = found;
    } else {
      issue = { number: tracker.create(body), pinned: false };
      log(`Opened the status issue #${issue.number}.`);
    }
  } catch (error) {
    log(`Could not write the status issue; the next pass tries again: ${(error as Error).message}`);
    return;
  }
  if (!issue.pinned) {
    try {
      tracker.pin(issue.number);
    } catch (error) {
      log(`GitHub did not pin the status issue #${issue.number}; the next pass tries again: ${(error as Error).message}`);
    }
  }
  if (outcome.alerts.length === 0) return;
  try {
    sendTo(issue.number, outcome.alerts, options);
  } catch (error) {
    log(`Could not read the comments on #${issue.number} to send the pass's alerts; the next pass tries again: ${(error as Error).message}`);
  }
}

/** How many comments the tracker asks GitHub for at a time, the most GitHub returns. */
const COMMENTS_PER_PAGE = 100;

/**
 * The status tracker over `gh`, run in the repository's checkout. It reads
 * every page of open issues and comments, and counts only the owner's, so no
 * one else can stand in for the status issue or mark an alert as sent.
 * @param runner Runs `gh`.
 * @param owner The login of the repository's owner, whose account the factory uses.
 * @returns The tracker.
 */
export function ghTracker(runner: Runner, owner: string): StatusTracker {
  const gh = (ghArguments: string[], action: string) => must(runner("gh", ghArguments), action);
  // `--paginate` with `--jq` prints one line per item from every page, and `@json` keeps a multi-line body on one line.
  const records = <T>(endpoint: string, fields: string, action: string) =>
    gh(["api", "--paginate", endpoint, "--jq", `.[] | {${fields}, author: .user.login} | @json`], action)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T & { author: string })
      .filter((record) => record.author === owner);
  return {
    find: () => {
      // The issues endpoint lists pull requests too, and only an issue can be the status issue.
      const issues = records<{ number: number; title: string; pull_request: unknown }>(
        "repos/{owner}/{repo}/issues?state=open&per_page=100",
        "number, title, pull_request",
        "Listing the open issues",
      ).filter((issue) => issue.title === STATUS_TITLE && !issue.pull_request);
      const oldest = issues.sort((a, b) => a.number - b.number)[0];
      if (!oldest) return undefined;
      const pinned = gh(["issue", "view", String(oldest.number), "--json", "isPinned", "--jq", ".isPinned"], `Reading whether #${oldest.number} is pinned`);
      return { number: oldest.number, pinned: pinned === "true" };
    },
    create: (body) => {
      const url = gh(["issue", "create", "--title", STATUS_TITLE, "--body", body], "Opening the status issue");
      const number = Number(/(\d+)\s*$/.exec(url)?.[1]);
      if (!Number.isInteger(number)) throw new Error(`Opening the status issue printed no issue URL: ${url}`);
      return number;
    },
    edit: (issue, body) => {
      gh(["issue", "edit", String(issue), "--body", body], `Rewriting the status issue #${issue}`);
    },
    pin: (issue) => {
      gh(["issue", "pin", String(issue)], `Pinning the status issue #${issue}`);
    },
    alertKeys: (issue) => {
      // Alerts add comments for as long as the factory runs, and one page of
      // long bodies can outgrow the runner's output buffer, which would fail
      // every later read and stop every alert. So the tracker asks for one
      // page at a time and has jq print only the page's size and its keys.
      const program = `{count: length, keys: [.[] | select(.user.login == ${JSON.stringify(owner)}) | (.body // "") | match(${JSON.stringify(alertMarker("(.+?)"))}; "g") | .captures[0].string]}`;
      const keys: string[] = [];
      for (let page = 1; ; page++) {
        const read = gh(
          ["api", `repos/{owner}/{repo}/issues/${issue}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`, "--jq", program],
          `Reading page ${page} of the comments on #${issue}`,
        );
        const result = JSON.parse(read) as { count: number; keys: string[] };
        keys.push(...result.keys);
        if (result.count < COMMENTS_PER_PAGE) return keys;
      }
    },
    comment: (issue, body) => {
      gh(["issue", "comment", String(issue), "--body", body], `Commenting on the status issue #${issue}`);
    },
  };
}

/**
 * Shows alerts as macOS notifications through `osascript`.
 * @param runner Runs `osascript`.
 * @param title The notification's title, such as `ptal factory`.
 * @returns A notifier that throws, with osascript's exit status and output, when the notification fails.
 */
export function macNotifier(runner: Runner, title: string): (alert: Alert) => void {
  return (alert) => {
    must(
      runner("osascript", [
        "-e", "on run argv",
        "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
        "-e", "end run",
        alert.message,
        title,
      ]),
      "Showing the notification with osascript",
    );
  };
}
