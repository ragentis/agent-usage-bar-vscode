import { readFile, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FileWatcher } from "../../core/watcher";
import { sortWindows, type UsageSnapshot, type UsageWindow, type WindowKind } from "../../usage";
import { isRecord, validDate, validMillis, validUsedPercent } from "../../validation";
import { parseClaudeUsageResponse } from "./claude-api";
import { claudeStateFile } from "./claude";

/**
 * Readings Claude Code itself left on this machine, shown only while the usage endpoint fails. Both
 * are account-level figures Claude Code was given, not estimates from local activity.
 */

export interface FallbackOptions {
  /** Resolved by `statusLinePath`; null is off. */
  statusLineFile: string | null;
  usageCache: boolean;
}

const STATUS_LINE_WINDOWS: readonly { key: string; kind: WindowKind; minutes: number }[] = [
  { key: "five_hour", kind: "session", minutes: 300 },
  { key: "seven_day", kind: "weekly", minutes: 7 * 24 * 60 },
];

/** Accepts an absolute path or one starting at `~`; anything else is off. */
export function statusLinePath(setting: string, home = os.homedir()): string | null {
  const expanded = /^~(?=$|[\\/])/.test(setting) ? path.join(home, setting.slice(1)) : setting;
  return expanded && path.isAbsolute(expanded) ? path.normalize(expanded) : null;
}

/** Windows PowerShell 5.1 writes UTF-8 with a byte order mark, which `JSON.parse` refuses. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
  } catch {
    return null;
  }
}

const CLOCK_TOLERANCE_MS = 5 * 60_000;

/**
 * A reading dated well ahead of this clock is refused: re-dating it to now on every read would make
 * it look fresh, and keeping its date would let it outrank every later reading.
 */
function plausibleDate(millis: number, now: Date): Date | null {
  return millis <= now.getTime() + CLOCK_TOLERANCE_MS ? new Date(millis) : null;
}

/** The account Claude Code is signed in with, from its state file. */
function signedInAccount(state: unknown): string | null {
  const account =
    isRecord(state) && isRecord(state.oauthAccount) ? state.oauthAccount.accountUuid : null;
  return typeof account === "string" && account ? account : null;
}

/**
 * The file the documented status line script writes:
 * `{ "writtenAt": <epoch s>, "accountUuid": "...", "rate_limits": {...} }`, where `rate_limits` is
 * the object Claude Code hands the script unchanged. Claude Code's input names no account, so the
 * script copies the signed-in one, and a file written for another account is ignored.
 */
export function parseStatusLineFile(
  text: string,
  now: Date,
  account: string | null,
): UsageSnapshot | null {
  const value = parseJson(text);
  if (!isRecord(value) || !isRecord(value.rate_limits) || !account) {
    return null;
  }
  if (value.accountUuid !== account) {
    return null;
  }
  const seconds = validMillis(value.writtenAt);
  const writtenAt = seconds === null ? null : plausibleDate(seconds * 1000, now);
  if (writtenAt === null) {
    return null;
  }
  const limits = value.rate_limits;
  const windows: UsageWindow[] = [];
  for (const { key, kind, minutes } of STATUS_LINE_WINDOWS) {
    const entry = limits[key];
    const usedPercent = isRecord(entry) ? validUsedPercent(entry.used_percentage) : null;
    if (isRecord(entry) && usedPercent !== null) {
      windows.push({
        kind,
        usedPercent,
        resetsAt: validDate(entry.resets_at),
        windowMinutes: minutes,
      });
    }
  }
  return windows.length === 0
    ? null
    : {
        windows: sortWindows(windows),
        plan: null,
        blocked: null,
        credits: null,
        fetchedAt: writtenAt,
        source: "claude-status-line",
      };
}

/**
 * Claude Code keeps its last usage endpoint answer in `~/.claude.json` as `cachedUsageUtilization`.
 * Only that entry and the signed-in account's id are taken; an entry stored for another account is
 * ignored.
 */
export function parseUsageCache(text: string, now: Date): UsageSnapshot | null {
  return usageCache(parseJson(text), now);
}

function usageCache(state: unknown, now: Date): UsageSnapshot | null {
  if (!isRecord(state) || !isRecord(state.cachedUsageUtilization)) {
    return null;
  }
  const cache = state.cachedUsageUtilization;
  const account = signedInAccount(state);
  const millis = validMillis(cache.fetchedAtMs);
  const fetchedAt = millis === null ? null : plausibleDate(millis, now);
  if (!account || cache.accountUuid !== account || fetchedAt === null) {
    return null;
  }
  const snapshot = parseClaudeUsageResponse(cache.utilization, null, fetchedAt);
  return snapshot && { ...snapshot, source: "claude-usage-cache" };
}

/** The status line file holds a few hundred bytes; Claude Code's state file grows with its history. */
const MAX_STATUS_LINE_BYTES = 64 * 1024;
const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;

/** Retries for a missing folder stop growing here, so the script's first file is seen within a minute. */
const MAX_RETRY_DELAY_MS = 60_000;

async function readText(file: string, maxBytes: number): Promise<string | null> {
  try {
    // A pipe or device at the path could hold the read open, so only a regular file is read.
    const info = await stat(file);
    return info.isFile() && info.size <= maxBytes ? await readFile(file, "utf8") : null;
  } catch {
    return null;
  }
}

/**
 * The later of the enabled readings, or null. Never throws. The state file is read for either
 * source: it holds the cache, and the signed-in account a status line file must name.
 */
export async function readClaudeFallback(
  options: FallbackOptions,
  stateFile = claudeStateFile(),
  now = new Date(),
): Promise<UsageSnapshot | null> {
  if (!options.statusLineFile && !options.usageCache) {
    return null;
  }
  const [lineText, stateText] = await Promise.all([
    options.statusLineFile ? readText(options.statusLineFile, MAX_STATUS_LINE_BYTES) : null,
    readText(stateFile, MAX_STATE_FILE_BYTES),
  ]);
  const state = stateText === null ? null : parseJson(stateText);
  const readings = [
    lineText === null ? null : parseStatusLineFile(lineText, now, signedInAccount(state)),
    options.usageCache ? usageCache(state, now) : null,
  ];
  return readings.reduce<UsageSnapshot | null>(
    (best, reading) =>
      reading && (!best || reading.fetchedAt.getTime() > best.fetchedAt.getTime()) ? reading : best,
    null,
  );
}

/**
 * Watches each file's directory for its name. A watch on the file itself follows an inode the
 * script's rename replaces, and cannot start before the file exists. The script creates the
 * directory and the file in one run, so a watch that attaches after the directory appears reports
 * a change at once.
 */
export class FileNameWatcher {
  private watchers: FileWatcher[] = [];

  constructor(
    private readonly files: () => readonly (string | null)[],
    private readonly debounceMs?: number,
    private readonly retryDelayMs?: number,
  ) {}

  start(onChange: () => void): void {
    this.stop();
    for (const file of this.files()) {
      if (file) {
        const watcher = new FileWatcher(
          {
            directory: path.dirname(file),
            fileSuffix: path.basename(file),
            recursive: false,
            reportReattach: true,
          },
          this.debounceMs,
          this.retryDelayMs,
          MAX_RETRY_DELAY_MS,
        );
        watcher.start(onChange);
        this.watchers.push(watcher);
      }
    }
  }

  stop(): void {
    for (const watcher of this.watchers.splice(0)) {
      watcher.dispose();
    }
  }

  dispose(): void {
    this.stop();
  }
}
