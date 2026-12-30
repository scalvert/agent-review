import { must, type Runner } from "./service.ts";

/**
 * The "Factory status" issue and the factory's alerts. The owner reads the
 * status issue to see what the last full pass did without reading a log, and
 * an alert interrupts the owner with a macOS notification and a comment on
 * that issue. The decisions here take GitHub and the notification as injected
 * objects, so the tests can check them without `gh` or `osascript`.
 */

/** The title of the issue the factory keeps its status in. */
export const STATUS_TITLE = "Factory status";

/**
 * The environment variable through which the supervisor hands its open alerts
 * to the factory pass it starts, so the pass can list them in the status body.
 */
export const ALERTS_VARIABLE = "FACTORY_OPEN_ALERTS";

/** Something the owner must act on: taste, a release, or a broken factory. */
export interface Alert {
  /** Names the alert for good, so it is sent once however many passes raise it. */
  key: string;
  /** What the owner reads in the notification and the comment. */
  message: string;
}

/** What one full pass did, as both its console summary and the status issue show it. */
export interface PassOutcome {
  /** When the pass finished. */
  finishedAt: Date;
  /** The issues and pull requests it merged. */
  merged: number[];
  /** Each issue it split, as `#12 into #13, #14`. */
  split: string[];
  /** Each item left waiting, with what it waits on, as `#12 waits on #11`. */
  waiting: string[];
  /** The issues and pull requests labeled `needs-human`. */
  needsHuman: number[];
  /** The alerts still open when the pass finished. */
  alerts: Alert[];
}

const references = (numbers: number[]) => numbers.map((number) => `#${number}`);

/**
 * The console summary of a pass.
 * @param outcome What the pass did.
 * @param needsHumanLabel The label that marks an item for a person.
 * @returns The summary's lines.
 */
export function passSummary(outcome: PassOutcome, needsHumanLabel: string): string[] {
  const list = (items: string[], separator: string) => (items.length > 0 ? items.join(separator) : "none");
  return [
    `Pass finished at ${outcome.finishedAt.toISOString()}.`,
    `  Merged: ${list(references(outcome.merged), ", ")}`,
    `  Split: ${list(outcome.split, "; ")}`,
    `  Waiting: ${list(outcome.waiting, "; ")}`,
    `  Needs a person (labeled ${needsHumanLabel}; see each one's last comment): ${list(references(outcome.needsHuman), ", ")}`,
    `  Open alerts: ${list(outcome.alerts.map((alert) => alert.message), "; ")}`,
  ];
}

/**
 * The body of the status issue for a pass. The factory rewrites the whole
 * body after every full pass, so it holds only the last pass.
 * @param outcome What the pass did.
 * @param needsHumanLabel The label that marks an item for a person.
 * @returns The body, in Markdown.
 */
export function statusBody(outcome: PassOutcome, needsHumanLabel: string): string {
  const section = (heading: string, items: string[]) => [
    `## ${heading}`,
    "",
    ...(items.length > 0 ? items.map((item) => `- ${item}`) : ["None."]),
    "",
  ];
  return [
    `The factory rewrites this issue after every full pass, so an edit here does not last. The last pass finished at ${outcome.finishedAt.toISOString()}.`,
    "",
    ...section("Open alerts", outcome.alerts.map((alert) => alert.message)),
    ...section("Merged", references(outcome.merged)),
    ...section("Split", outcome.split),
    ...section("Waiting", outcome.waiting),
    ...section(`Needs a person (labeled \`${needsHumanLabel}\`; see each one's last comment)`, references(outcome.needsHuman)),
  ].join("\n").trimEnd() + "\n";
}

/** The status issue as GitHub lists it. */
export interface StatusIssue {
  number: number;
  isPinned: boolean;
}

/** What the status issue and the alerts need from GitHub. Each method throws when GitHub refuses. */
export interface StatusHost {
  /** The open issue titled `title`, if there is one. */
  find: (title: string) => StatusIssue | undefined;
  /** Opens an issue and returns its number. */
  create: (title: string, body: string) => number;
  /** Replaces an issue's body. */
  edit: (issue: number, body: string) => void;
  /** Pins an issue to the repository. */
  pin: (issue: number) => void;
  /** The bodies of every comment on an issue, from all pages. */
  comments: (issue: number) => string[];
  /** Posts a comment on an issue. */
  comment: (issue: number, body: string) => void;
}

const PLACEHOLDER_BODY = "The factory has not finished a full pass since it opened this issue.";

function findOrCreate(host: StatusHost): StatusIssue {
  return host.find(STATUS_TITLE) ?? { number: host.create(STATUS_TITLE, PLACEHOLDER_BODY), isPinned: false };
}

/**
 * Rewrites the status issue's body, opening the issue when none is open, and
 * pins it when GitHub lists it as unpinned. GitHub refuses a pin when the
 * repository already has its most pinned issues, and the status still matters
 * then, so a refused pin is logged and the next pass tries again.
 * @param body The body from {@link statusBody}.
 * @param host GitHub.
 * @param log Writes a line to the factory's log.
 */
export function writeStatus(body: string, host: StatusHost, log: (message: string) => void): void {
  const issue = findOrCreate(host);
  host.edit(issue.number, body);
  if (issue.isPinned) return;
  try {
    host.pin(issue.number);
  } catch (error) {
    log(`GitHub did not pin the status issue #${issue.number}, and the next pass tries again: ${(error as Error).message}`);
  }
}

/** How a pass that has finished reports itself. */
export interface ReportOptions {
  /** True when the run was limited to named issues. */
  limitedToNamedIssues: boolean;
  /** The label that marks an item for a person. */
  needsHumanLabel: string;
  /** GitHub. */
  host: StatusHost;
  /** Writes a line to the factory's log. */
  log: (message: string) => void;
}

/**
 * Prints a pass's summary and, after a full pass, writes it to the status
 * issue. A run limited to named issues sees only part of the queue, so it
 * leaves the status issue as the last full pass wrote it. A status issue that
 * GitHub refuses to write is logged, not thrown, because a pass that fails
 * here would look to the supervisor like a broken factory.
 * @param outcome What the pass did.
 * @param options Whether the run was limited, and GitHub and the log.
 */
export function reportPass(outcome: PassOutcome, options: ReportOptions): void {
  for (const line of passSummary(outcome, options.needsHumanLabel)) options.log(line);
  if (options.limitedToNamedIssues) return;
  try {
    writeStatus(statusBody(outcome, options.needsHumanLabel), options.host, options.log);
  } catch (error) {
    options.log(`The factory could not write the status issue, and the next full pass tries again: ${(error as Error).message}`);
  }
}

const KEY_MARKER = /<!-- factory-alert: (\S+) -->/g;

/**
 * The comment that carries an alert. It ends with a hidden marker naming the
 * alert's key, and the marker on GitHub is the record that the alert was sent.
 * @param alert The alert.
 * @param owner The login to mention.
 * @returns The comment's body.
 */
export function alertComment(alert: Alert, owner: string): string {
  return `@${owner} ${alert.message}\n\n<!-- factory-alert: ${alert.key} -->`;
}

/**
 * The alerts that have no comment on the status issue yet.
 * @param alerts The alerts open now.
 * @param comments The bodies of the status issue's comments.
 * @returns The alerts to send, in order.
 */
export function alertsToSend(alerts: Alert[], comments: string[]): Alert[] {
  const sent = new Set(comments.flatMap((body) => [...body.matchAll(KEY_MARKER)].map((match) => match[1])));
  return alerts.filter((alert) => !sent.has(alert.key));
}

/** Where an alert goes. */
export interface AlertChannels {
  /** GitHub, for the status issue's comments. */
  host: StatusHost;
  /** The login the comment mentions. */
  owner: string;
  /** Shows a macOS notification, and returns true when it was shown. */
  notify: (alert: Alert) => boolean;
  /** Writes a line to the log. */
  log: (message: string) => void;
}

/**
 * Sends each open alert that the status issue's comments do not name yet: a
 * notification, then a comment that mentions the owner. Every failure is
 * logged, and the alert stays unsent, so the next pass that raises it tries
 * both steps again.
 * @param alerts The alerts open now.
 * @param channels GitHub, the notification and the log.
 */
export function sendAlerts(alerts: Alert[], channels: AlertChannels): void {
  if (alerts.length === 0) return;
  let issue: StatusIssue;
  let pending: Alert[];
  try {
    issue = findOrCreate(channels.host);
    pending = alertsToSend(alerts, channels.host.comments(issue.number));
  } catch (error) {
    channels.log(`The factory could not read the status issue's comments, so it sends no alert until the next pass: ${(error as Error).message}`);
    return;
  }
  for (const alert of pending) {
    channels.log(`Alert for the owner: ${alert.message}`);
    // The comment is the only record that an alert went out, so it comes after
    // a notification that worked. A factory that stops between the two shows
    // the notification again on the next pass; that repeat costs less than a
    // local record of sent alerts that could disagree with GitHub.
    if (!channels.notify(alert)) {
      channels.log(`The notification for ${alert.key} failed, so the factory posts no comment, and the next pass sends both.`);
      continue;
    }
    try {
      channels.host.comment(issue.number, alertComment(alert, channels.owner));
    } catch (error) {
      channels.log(`The comment for ${alert.key} failed, and the next pass sends the alert again: ${(error as Error).message}`);
    }
  }
}

/**
 * The open alerts a supervisor handed to the factory pass through
 * {@link ALERTS_VARIABLE}.
 * @param value The variable's value, if it is set.
 * @returns The alerts, or none when the value is missing or not a list of alerts.
 */
export function handedAlerts(value: string | undefined): Alert[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Alert => typeof item?.key === "string" && typeof item?.message === "string",
    );
  } catch {
    return [];
  }
}

/**
 * The status host over `gh`, for the repository of the directory the runner
 * runs in.
 * @param runner Runs `gh`.
 * @returns The host.
 */
export function githubStatusHost(runner: Runner): StatusHost {
  const gh = (ghArguments: string[], action: string, input?: string) =>
    must(runner("gh", ghArguments, input === undefined ? {} : { input }), action);
  return {
    find: (title) => {
      // A list, unlike a search, reads GitHub directly, so an issue the last pass opened is found at once.
      const issues = JSON.parse(
        gh(["issue", "list", "--state", "open", "--limit", "1000", "--json", "number,title,isPinned"], "Listing the open issues"),
      ) as { number: number; title: string; isPinned: boolean }[];
      const found = issues.filter((issue) => issue.title === title).sort((a, b) => a.number - b.number)[0];
      return found ? { number: found.number, isPinned: found.isPinned } : undefined;
    },
    create: (title, body) => {
      const url = gh(["issue", "create", "--title", title, "--body-file", "-"], "Opening the status issue", body);
      const number = Number(/(\d+)\s*$/.exec(url)?.[1]);
      if (!Number.isInteger(number)) throw new Error(`gh opened the status issue but printed no issue URL: ${url}`);
      return number;
    },
    edit: (issue, body) => {
      gh(["issue", "edit", String(issue), "--body-file", "-"], `Rewriting the body of #${issue}`, body);
    },
    pin: (issue) => {
      gh(["issue", "pin", String(issue)], `Pinning #${issue}`);
    },
    comments: (issue) =>
      gh(
        ["api", "--paginate", `repos/{owner}/{repo}/issues/${issue}/comments`, "--jq", ".[].body | @json"],
        `Reading the comments on #${issue}`,
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string),
    comment: (issue, body) => {
      gh(["issue", "comment", String(issue), "--body-file", "-"], `Commenting on #${issue}`, body);
    },
  };
}

/**
 * Shows an alert as a macOS notification through `osascript`.
 * @param runner Runs `osascript`.
 * @param title The notification's title.
 * @returns A notifier that returns true when `osascript` exits with status 0.
 */
export function macNotifier(runner: Runner, title: string): (alert: Alert) => boolean {
  return (alert) =>
    runner("osascript", [
      "-e", "on run argv",
      "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
      "-e", "end run",
      alert.message,
      title,
    ]).status === 0;
}
