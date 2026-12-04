import { existsSync, watch, type FSWatcher } from "node:fs";

const RETRY_DELAY_MS = 15_000;
/**
 * Missing directories and persistent watcher failures look alike here, so retries back off to a
 * ceiling instead of giving up or retrying continuously.
 */
const MAX_RETRY_DELAY_MS = 10 * 60_000;
const CHANGE_DEBOUNCE_MS = 5_000;
/**
 * Per-window jitter spreads the same filesystem event before `ReadCoordinator` resolves any
 * remaining claim collisions.
 */
const CHANGE_JITTER_MS = 2_000;

export interface WatchTarget {
  directory: string;
  fileSuffix: string;
  recursive: boolean;
  /** Report a change when the watch attaches after a retry, for a file written as its directory appears. */
  reportReattach?: boolean;
}

export class FileWatcher {
  private watcher: FSWatcher | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private onChange: (() => void) | null = null;
  private retryDelayMs: number;
  private retried = false;

  constructor(
    private readonly target: WatchTarget,
    private readonly debounceMs: number = CHANGE_DEBOUNCE_MS + Math.random() * CHANGE_JITTER_MS,
    private readonly baseRetryDelayMs: number = RETRY_DELAY_MS,
    private readonly maxRetryDelayMs: number = MAX_RETRY_DELAY_MS,
  ) {
    this.retryDelayMs = baseRetryDelayMs;
  }

  start(onChange: () => void): void {
    this.stop();
    this.retryDelayMs = this.baseRetryDelayMs;
    this.retried = false;
    this.onChange = onChange;
    this.open();
  }

  stop(): void {
    this.onChange = null;
    this.closeWatcher();
    this.retryTimer = clearTimer(this.retryTimer);
    this.debounceTimer = clearTimer(this.debounceTimer);
  }

  dispose(): void {
    this.stop();
  }

  private open(): void {
    const { target } = this;
    if (!this.onChange) {
      return;
    }
    // Linux may return a silent watcher for a missing path instead of throwing, so check first to
    // guarantee that retry is armed everywhere. The catch still covers removal between calls.
    if (!existsSync(target.directory)) {
      this.scheduleRetry();
      return;
    }
    try {
      this.watcher = watch(
        target.directory,
        { recursive: target.recursive, persistent: false },
        (_event, fileName) => {
          if (!fileName || fileName.endsWith(target.fileSuffix)) {
            this.scheduleChange();
          }
        },
      );
      this.watcher.on("error", () => this.scheduleRetry());
      if (this.retried && target.reportReattach) {
        this.scheduleChange();
      }
      this.retried = false;
    } catch {
      this.scheduleRetry();
    }
  }

  private scheduleChange(): void {
    this.debounceTimer = clearTimer(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.onChange?.();
    }, this.debounceMs);
  }

  private scheduleRetry(): void {
    this.closeWatcher();
    if (!this.onChange || this.retryTimer) {
      return;
    }
    const delay = this.retryDelayMs;
    this.retried = true;
    this.retryDelayMs = Math.min(delay * 2, this.maxRetryDelayMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private closeWatcher(): void {
    this.watcher?.close();
    this.watcher = null;
  }
}

function clearTimer(timer: NodeJS.Timeout | null): null {
  if (timer) {
    clearTimeout(timer);
  }
  return null;
}
