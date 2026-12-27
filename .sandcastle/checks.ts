/**
 * How the factory waits on a pull request's checks. It decides from the
 * checks' current state, read after each pull request event, and never from
 * the event itself, because events can repeat and earlier ones are not
 * replayed.
 */

/** One entry of `gh pr view --json statusCheckRollup`: a check run or a commit status. */
export interface RollupEntry {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
  startedAt?: string;
  completedAt?: string;
}

/** The checks' overall state, and the failed checks by name and finish time. */
export interface ChecksState {
  state: "pending" | "passed" | "failed";
  /** One line per failed check, which changes when a rerun finishes. */
  failures: string[];
  /** The failed checks' names. */
  failedChecks: string[];
}

const PASSING = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING_STATUSES = new Set(["PENDING", "EXPECTED"]);

/**
 * Reduces the pull request's checks to one state, as `gh pr checks` does: pending
 * while any check runs, failed when a finished check failed, passed otherwise. A
 * pull request without checks passes.
 * @param rollup The pull request's status check rollup.
 * @returns The overall state and the failed checks.
 */
export function checksState(rollup: RollupEntry[]): ChecksState {
  let pending = false;
  const failures: string[] = [];
  const failedChecks: string[] = [];
  for (const entry of rollup) {
    const name = entry.name ?? entry.context ?? "unnamed check";
    if (entry.state !== undefined) {
      if (PENDING_STATUSES.has(entry.state)) pending = true;
      else if (entry.state !== "SUCCESS") {
        failures.push(`${name} ${entry.startedAt ?? ""}`.trim());
        failedChecks.push(name);
      }
    } else if (entry.status !== "COMPLETED") {
      pending = true;
    } else if (!PASSING.has(entry.conclusion ?? "")) {
      failures.push(`${name} ${entry.completedAt ?? ""}`.trim());
      failedChecks.push(name);
    }
  }
  return { state: pending ? "pending" : failures.length > 0 ? "failed" : "passed", failures, failedChecks };
}

/** How the wait for a pull request's checks ended. */
export interface ChecksOutcome {
  /** True when every check passed, on the first run or on the rerun. */
  passed: boolean;
  /** The checks that failed and then passed on the rerun of the same commit. */
  flakyChecks: string[];
}

/** What {@link waitForChecks} needs from GitHub. */
export interface WaitForChecksOptions {
  /** Reads the pull request's current checks. */
  read: () => RollupEntry[];
  /** Reruns the failed jobs, once, in case the failure was a flake. */
  rerunFailed: () => void;
  /** Resolves on the pull request's next event, or after at most a minute without one. */
  nextEvent: () => Promise<void>;
}

/**
 * Waits until the pull request's checks pass or fail. A first failure gets
 * one rerun of the failed jobs; the same failure read again after a later
 * event is the one already rerun, so it changes nothing. Checks that failed
 * and then passed on the rerun are flaky.
 * @param options How to read the checks, rerun them and wait for an event.
 * @returns Whether the checks passed, and which of them were flaky.
 */
export async function waitForChecks(options: WaitForChecksOptions): Promise<ChecksOutcome> {
  let rerunChecks: string[] = [];
  let rerunFailures: string | undefined;
  for (;;) {
    const { state, failures, failedChecks } = checksState(options.read());
    if (state === "passed") return { passed: true, flakyChecks: rerunChecks };
    if (state === "failed") {
      const signature = failures.join("\n");
      if (signature !== rerunFailures) {
        if (rerunFailures !== undefined) return { passed: false, flakyChecks: [] };
        options.rerunFailed();
        rerunChecks = failedChecks;
        rerunFailures = signature;
      }
    }
    await options.nextEvent();
  }
}

/** The part of a `gh event listen` child process that {@link eventWaiter} uses. */
export interface ListenerProcess {
  stdout: { on: (event: "data", handler: (chunk: unknown) => void) => unknown } | null;
  on: (event: "exit" | "error", handler: () => void) => unknown;
  kill: () => unknown;
}

/** Waits on pull request events from one listener process. */
export interface EventWaiter {
  /** Resolves on the next event, or after the fallback interval. */
  next: () => Promise<void>;
  /** Stops the listener. */
  stop: () => void;
}

/**
 * Turns a `gh event listen` process into a wait for the next event. Each line
 * the listener prints counts as an event. When the listener is not running,
 * because its subscription expired or it could not start, the wait ends after
 * `fallbackMs` instead, so a passing check is still seen within that interval.
 * @param startListener Starts the listener.
 * @param fallbackMs The longest wait without an event.
 * @returns The waiter.
 */
export function eventWaiter(startListener: () => ListenerProcess, fallbackMs: number): EventWaiter {
  let listener: ListenerProcess | undefined;
  let wake: (() => void) | undefined;
  const ensureListener = () => {
    if (listener) return;
    const started = startListener();
    listener = started;
    const ended = () => {
      if (listener === started) listener = undefined;
    };
    started.on("exit", ended);
    started.on("error", ended);
    started.stdout?.on("data", () => wake?.());
  };
  return {
    next: () => {
      ensureListener();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(done, fallbackMs);
        function done() {
          clearTimeout(timer);
          wake = undefined;
          resolve();
        }
        wake = done;
      });
    },
    stop: () => {
      listener?.kill();
      listener = undefined;
      wake?.();
    },
  };
}
