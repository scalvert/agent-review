import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { Runner } from "./service.ts";

/**
 * How the factory reports to the owner. Everything goes to one pinned issue,
 * "Factory status", which the factory rewrites after every pass. Only three
 * things interrupt the owner: a change that needs their taste, a release that
 * is ready, and a factory that cannot finish its work. Each of those is an
 * alert, sent as a macOS notification and as a comment on the status issue
 * that mentions the owner. The decisions here take GitHub, git and the
 * notifier as injected functions, so the tests can check them without `gh`.
 */

/** The status issue's title. */
export const STATUS_TITLE = "Factory status";

/** The label that marks the status issue, so the queue skips it. */
export const STATUS_LABEL = "factory-status";

/** Where the factory keeps the alerts it raised and which channels delivered each, relative to the clone. */
export const OUTBOX_FILE = ".sandcastle/alerts.json";

/** How many fully delivered alerts the outbox keeps, beyond the newest release alert, which it always keeps. */
export const DELIVERED_ALERTS_KEPT = 50;

/** How a release alert's key starts. The rest of the key is main's commit. */
export const RELEASE_KEY_PREFIX = "release ";

/** The two ways an alert reaches the owner. */
export type Channel = "notification" | "comment";

/** Every channel, in the order the factory tries them. */
export const CHANNELS: Channel[] = ["notification", "comment"];

/** One alert for the owner. */
export interface Alert {
  /**
   * Names what the alert is about, such as `release 1a2b3c4`. The factory
   * raises an alert with a given key once, however many passes see it.
   */
  key: string;
  /** What the owner should know and do, in a sentence or two. */
  message: string;
}

/** An alert in the outbox, with the channels that have delivered it. */
export interface OutboxEntry extends Alert {
  delivered: Channel[];
}

/**
 * Adds an alert to the outbox, unless one with the same key is there already.
 * @param outbox The alerts raised so far.
 * @param alert The alert to raise.
 * @returns The outbox with the alert, and whether it was new.
 */
export function raiseAlert(outbox: OutboxEntry[], alert: Alert): { outbox: OutboxEntry[]; raised: boolean } {
  if (outbox.some((entry) => entry.key === alert.key)) return { outbox, raised: false };
  return { outbox: [...outbox, { ...alert, delivered: [] }], raised: true };
}

/**
 * Sends every alert in the outbox on each channel that has not delivered it
 * yet. A channel that fails, or throws, is tried again on the next call, and
 * the other channel's delivery stands, so the owner never gets the same
 * notification or comment twice. Each delivery goes to `checkpoint` as soon as
 * it lands, because a factory that stops before the call returns must not send
 * it again. Delivered alerts beyond the newest {@link DELIVERED_ALERTS_KEPT}
 * are dropped, except the newest release alert: main can stay on one commit
 * through many other alerts, and that alert's key is what stops the release
 * alert from firing again for the commit.
 * @param outbox The alerts raised so far.
 * @param channels Sends an alert on each channel, and returns whether it arrived.
 * @param checkpoint Saves the outbox after each delivery.
 * @returns The outbox with what was delivered.
 */
export function deliverAlerts(
  outbox: OutboxEntry[],
  channels: Record<Channel, (alert: Alert) => boolean>,
  checkpoint: (outbox: OutboxEntry[]) => void = () => {},
): OutboxEntry[] {
  const updated = outbox.map((entry) => ({ ...entry, delivered: [...entry.delivered] }));
  for (const entry of updated) {
    for (const channel of CHANNELS) {
      if (entry.delivered.includes(channel)) continue;
      let arrived = false;
      try {
        arrived = channels[channel]({ key: entry.key, message: entry.message });
      } catch {
        arrived = false;
      }
      if (arrived) {
        entry.delivered.push(channel);
        checkpoint(updated);
      }
    }
  }
  const done = (entry: OutboxEntry) => CHANNELS.every((channel) => entry.delivered.includes(channel));
  const keep = new Set(updated.filter(done).slice(-DELIVERED_ALERTS_KEPT));
  const lastRelease = updated.filter((entry) => entry.key.startsWith(RELEASE_KEY_PREFIX)).at(-1);
  if (lastRelease) keep.add(lastRelease);
  return updated.filter((entry) => !done(entry) || keep.has(entry));
}

/**
 * Raises an alert and sends what the outbox holds, keeping the outbox in a
 * file, so a channel that failed is retried by the next pass, or by the
 * supervisor, without repeating the one that worked. The file holds a new
 * alert before any channel sends it, and records each channel's delivery as
 * it lands, so a factory that stops partway neither loses the alert nor
 * repeats a delivery it recorded.
 * @param file The outbox file.
 * @param alert The alert to raise, or undefined to retry what is pending.
 * @param channels Sends an alert on each channel.
 * @returns Whether the alert was new.
 */
export function sendAlert(file: string, alert: Alert | undefined, channels: Record<Channel, (alert: Alert) => boolean>): boolean {
  const save = (outbox: OutboxEntry[]) => writeFileSync(file, `${JSON.stringify(outbox, null, 2)}\n`);
  const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as OutboxEntry[]) : [];
  const { outbox, raised } = alert ? raiseAlert(saved, alert) : { outbox: saved, raised: false };
  if (raised) save(outbox);
  if (outbox.every((entry) => CHANNELS.every((channel) => entry.delivered.includes(channel)))) return raised;
  save(deliverAlerts(outbox, channels, save));
  return raised;
}

/**
 * The alert for an issue or pull request the factory labels `needs-human`, if
 * it gets one. Only an issue that came from a split gets one: the factory
 * already retried and split the work it was cut from, so it has nothing left
 * to try, and the recovery spec has the owner alerted. Every other issue or
 * pull request the factory labels is routine, because the factory goes on
 * with the rest of the queue, and the status issue lists it. A factory that
 * cannot run at all alerts from the supervisor instead.
 * @param number The issue's or pull request's number.
 * @param splitFrom The issue it was split from, or undefined when it did not come from a split.
 * @param raised When the factory labeled it.
 * @returns The alert, or undefined when the status issue is enough.
 */
export function needsHumanAlert(number: number, splitFrom: number | undefined, raised: Date): Alert | undefined {
  if (splitFrom === undefined) return undefined;
  return {
    key: `needs-human #${number} ${raised.toISOString()}`,
    message: `#${number}, split from #${splitFrom}, needs a person: the factory has nothing left to try on it, and its last comment says why.`,
  };
}

/**
 * The hidden line that names an alert in its status issue comment, so a
 * factory that stopped after posting the comment finds it instead of posting
 * it again.
 * @param key The alert's key.
 * @returns The line, an HTML comment that GitHub does not show.
 */
export function alertMarker(key: string): string {
  return `<!-- factory alert: ${key} -->`;
}

/**
 * The comment that carries an alert to the status issue. It mentions the
 * owner, so GitHub notifies them on every device they use, and it ends with
 * the alert's {@link alertMarker}.
 * @param owner The owner's GitHub login.
 * @param alert The alert.
 * @returns The comment's Markdown.
 */
export function alertComment(owner: string, alert: Alert): string {
  return `@${owner} ${alert.message}\n\n${alertMarker(alert.key)}`;
}

/** What one pass did, as the console and the status issue both show it. */
export interface PassStatus {
  /** When the pass started, as an ISO time. */
  started: string;
  /** When it finished, once it has. */
  finished?: string;
  /** Why it stopped early, when it threw. */
  error?: string;
  /** The issue or pull request the factory works on now, such as `#12 Add a flag`. */
  running?: string;
  /** Issues and pull requests merged in this pass. */
  merged: number[];
  /** Issues split in this pass, each as `#12 into #13, #14`. */
  split: string[];
  /** What waits, and on what, each as `#12 waits on #11`. */
  waiting: string[];
  /** Issues and pull requests labeled `needs-taste`, waiting for the owner's answer. */
  needsTaste: number[];
  /** Issues and pull requests labeled `needs-human`. */
  needsHuman: number[];
  /** Why a release is ready, when one is. */
  release?: string;
}

/**
 * A new status for a pass that starts now.
 * @param started When it started.
 * @returns A status with nothing done yet.
 */
export function startPass(started: Date): PassStatus {
  return { started: started.toISOString(), merged: [], split: [], waiting: [], needsTaste: [], needsHuman: [] };
}

/**
 * Records issues filed too late in a pass for it to take, such as a flake
 * filed during a Dependabot pull request's checks, as waiting for the next
 * pass. They then show on the status issue, and they keep the queue from
 * counting as empty.
 * @param status The pass.
 * @param issues The issues' numbers.
 */
export function leaveForNextPass(status: PassStatus, issues: number[]): void {
  status.waiting.push(...issues.map((number) => `#${number} waits for the next pass`));
}

/**
 * Whether a pass left the queue empty: nothing waits, either on another issue
 * or for the next pass. An issue that waits for the owner's taste or a person
 * does not count, because the factory cannot take it.
 * @param status The pass, once it has taken every issue it could.
 * @returns True when the queue is empty.
 */
export function queueEmpty(status: PassStatus): boolean {
  return status.waiting.length === 0;
}

const numbers = (list: number[]) => (list.length > 0 ? list.map((number) => `#${number}`).join(", ") : "none");
const items = (list: string[]) => (list.length > 0 ? list.join("; ") : "none");

/**
 * The open alerts of a pass: what waits for the owner's taste, what needs a
 * person, and a release that is ready.
 * @param status The pass.
 * @returns One phrase per alert.
 */
export function openAlerts(status: PassStatus): string[] {
  return [
    ...status.needsTaste.map((number) => `#${number} needs the owner's taste (its draft pull request asks the question at its top)`),
    ...status.needsHuman.map((number) => `#${number} needs a person (see its last comment)`),
    ...(status.release ? [`a release is ready: ${status.release}`] : []),
  ];
}

/**
 * The summary of a pass, one line for each thing the owner may look for.
 * The factory prints these lines to its log and writes the same lines to the
 * status issue.
 * @param status The pass.
 * @returns The lines, without list markers.
 */
export function passSummary(status: PassStatus): string[] {
  const state = status.error
    ? `failed at ${status.finished ?? status.started}: ${status.error}`
    : status.finished
      ? `finished at ${status.finished}`
      : `started at ${status.started} and is still running`;
  return [
    `Pass: ${state}`,
    `Running: ${status.running ?? "nothing"}`,
    `Merged: ${numbers(status.merged)}`,
    `Split: ${items(status.split)}`,
    `Waiting: ${items(status.waiting)}`,
    `Open alerts: ${items(openAlerts(status))}`,
  ];
}

/**
 * The status issue's body. The factory rewrites all of it after every pass,
 * and when it starts work on an issue.
 * @param status The pass.
 * @returns The body's Markdown.
 */
export function statusBody(status: PassStatus): string {
  return [
    "The factory rewrites this issue after every pass, so edits here do not last. Each alert for the owner arrives as a comment here and as a macOS notification.",
    "",
    ...passSummary(status).map((line) => `- ${line}`),
  ].join("\n");
}

/** What {@link ensureStatusIssue} needs from GitHub. */
export interface StatusTracker {
  /** The open status issue and whether it is pinned, or undefined when there is none. */
  find: () => { number: number; pinned: boolean } | undefined;
  /** Opens the status issue with the given body and returns its number. */
  create: (body: string) => number;
  /** Pins an issue, and returns whether GitHub accepted it. GitHub refuses when three issues are pinned. */
  pin: (issue: number) => boolean;
}

/**
 * Finds the status issue, opening it when there is none, and pins it when it
 * is not pinned, so a pin GitHub refused once is tried again on every pass.
 * @param tracker Reads, opens and pins issues.
 * @param body The body for a new status issue.
 * @param log Writes a line to the factory's log.
 * @returns The status issue's number.
 */
export function ensureStatusIssue(tracker: StatusTracker, body: string, log: (message: string) => void): number {
  const found = tracker.find();
  const number = found?.number ?? tracker.create(body);
  if (!found?.pinned && !tracker.pin(number)) {
    log(`Could not pin the status issue #${number}. GitHub pins at most three issues; unpin one and the next pass pins it.`);
  }
  return number;
}

/**
 * The status tracker and alert comment over `gh`.
 * @param runner Runs `gh`.
 * @param owner The owner's GitHub login, for the comment's mention.
 * @returns The tracker, a way to rewrite the status issue, and the comment channel.
 */
export function githubStatus(runner: Runner, owner: string) {
  const gh = (ghArguments: string[], action: string) => {
    const result = runner("gh", ghArguments);
    if (result.status !== 0) throw new Error(`${action} failed: ${result.stderr.trim() || `gh exited with status ${result.status}`}`);
    return result.stdout.trim();
  };
  const tracker: StatusTracker = {
    find: () => {
      const listed = JSON.parse(
        gh(["issue", "list", "--state", "open", "--label", STATUS_LABEL, "--json", "number,title,isPinned"], "Finding the status issue"),
      ) as { number: number; title: string; isPinned: boolean }[];
      const issue = listed.find((candidate) => candidate.title === STATUS_TITLE);
      return issue ? { number: issue.number, pinned: issue.isPinned } : undefined;
    },
    create: (body) => {
      gh(["label", "create", STATUS_LABEL, "--color", "0e8a16", "--force", "--description", "The issue the factory reports its state in"], "Creating the status label");
      const url = gh(["issue", "create", "--title", STATUS_TITLE, "--label", STATUS_LABEL, "--body", body], "Opening the status issue");
      const number = Number(/(\d+)\s*$/.exec(url)?.[1]);
      if (!Number.isInteger(number)) throw new Error(`Opening the status issue printed no issue URL: ${url}`);
      return number;
    },
    pin: (issue) => runner("gh", ["issue", "pin", String(issue)]).status === 0,
  };
  return {
    tracker,
    /** Rewrites the status issue's body. */
    rewrite: (issue: number, status: PassStatus) => {
      gh(["issue", "edit", String(issue), "--body", statusBody(status)], "Rewriting the status issue");
    },
    /**
     * Posts an alert as a comment on the status issue, finding or opening the
     * issue first. A comment that already carries the alert's marker counts as
     * delivered, because the factory may have stopped after posting it and
     * before recording that it had.
     */
    comment: (alert: Alert) => {
      const issue = ensureStatusIssue(tracker, statusBody(startPass(new Date())), () => {});
      const posted = runner("gh", ["api", "--paginate", `repos/{owner}/{repo}/issues/${issue}/comments`, "--jq", ".[].body"]);
      if (posted.status !== 0) return false;
      if (posted.stdout.includes(alertMarker(alert.key))) return true;
      return runner("gh", ["issue", "comment", String(issue), "--body", alertComment(owner, alert)]).status === 0;
    },
  };
}

/**
 * The notification channel, which shows an alert in macOS's Notification
 * Centre with `osascript`.
 * @param runner Runs `osascript`.
 * @param title The notification's title, such as `ptal factory`.
 * @returns Sends an alert, and returns whether `osascript` succeeded.
 */
export function macNotification(runner: Runner, title: string): (alert: Alert) => boolean {
  return (alert) =>
    runner("osascript", [
      "-e", "on run argv",
      "-e", "display notification (item 1 of argv) with title (item 2 of argv)",
      "-e", "end run",
      alert.message,
      title,
    ]).status === 0;
}

/** An open milestone, as GitHub counts its issues. */
export interface Milestone {
  title: string;
  openIssues: number;
  closedIssues: number;
}

/**
 * The fields of `package.json` that change what users of the package get.
 * A change to scripts or development dependencies does not.
 */
export const USER_FACING_MANIFEST_FIELDS = [
  "name",
  "type",
  "main",
  "module",
  "types",
  "exports",
  "bin",
  "files",
  "engines",
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
];

/**
 * The changed files that reach the package's users: the source under `src/`,
 * which the build turns into the published code, whatever the manifest's
 * `files` list publishes, and `package.json` when one of
 * {@link USER_FACING_MANIFEST_FIELDS} changed.
 * @param changedFiles The files that differ between the last tag and main.
 * @param manifests `package.json` at the last tag and on main, either of which may be missing.
 * @returns The user-facing files among them.
 */
export function userFacingChanges(changedFiles: string[], manifests: { before?: string; after?: string }): string[] {
  const parse = (text: string | undefined) => (text ? (JSON.parse(text) as Record<string, unknown>) : {});
  const before = parse(manifests.before);
  const after = parse(manifests.after);
  const published = Array.isArray(after.files) ? (after.files as string[]) : [];
  const reaches = (file: string) =>
    file.startsWith("src/") || published.some((entry) => file === entry || file.startsWith(`${entry.replace(/\/+$/, "")}/`));
  const manifestChanged = USER_FACING_MANIFEST_FIELDS.some((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]));
  return changedFiles.filter((file) => (file === "package.json" ? manifestChanged : reaches(file)));
}

/**
 * Whether a release is ready. A milestone whose issues are all closed is
 * ready. With no milestone open, the release is ready when the queue is empty
 * and main has user-facing changes since the last tag.
 * @param state The open milestones, whether the queue is empty, the user-facing changes since the last tag, and that tag.
 * @returns Why a release is ready, or undefined when it is not.
 */
export function releaseReadiness(state: {
  milestones: Milestone[];
  queueEmpty: boolean;
  userFacing: string[];
  lastTag?: string;
}): string | undefined {
  const complete = state.milestones.find((milestone) => milestone.openIssues === 0 && milestone.closedIssues > 0);
  if (complete) return `every issue in the milestone "${complete.title}" is closed.`;
  if (state.milestones.length > 0 || !state.queueEmpty || state.userFacing.length === 0) return undefined;
  const count = state.userFacing.length;
  return `the queue is empty, and main has ${count} user-facing ${count === 1 ? "change" : "changes"} since ${state.lastTag ?? "the first commit"}.`;
}

/**
 * The alert for a ready release, keyed by main's commit, so it fires once for
 * that commit and again only after main moves.
 * @param mainCommit Main's commit.
 * @param reason Why the release is ready.
 * @returns The alert.
 */
export function releaseAlert(mainCommit: string, reason: string): Alert {
  return {
    key: `${RELEASE_KEY_PREFIX}${mainCommit}`,
    message: `A release is ready at ${mainCommit.slice(0, 7)}: ${reason} The factory does not release; that is yours to run.`,
  };
}
