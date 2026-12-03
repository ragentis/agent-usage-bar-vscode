import { stat } from "node:fs/promises";
import { canReadZstd, forEachFileLine, transcriptFiles } from "../../history/transcripts";
import {
  classifyWindow,
  sortWindows,
  type UsageSnapshot,
  type UsageWindow,
  type WindowKind,
} from "../../usage";
import {
  isRecord,
  validDate,
  validLabel,
  validUsedPercent,
  validWindowMinutes,
} from "../../validation";
import { codexSessionsPath } from "./codex";
import { rateLimitsRecord } from "./codex-history";

/**
 * The account's limits as Codex itself recorded them beside each token count in its session logs,
 * shown only while the app server cannot be read. They are the figures Codex was given, as of the
 * moment it wrote them, not an estimate from local activity. Every log starts by naming the account
 * it was written for, and only a log for the account the app server last reported is used.
 */

/** Codex also records separate limits for some models; the status item shows the main one. */
const MAIN_LIMIT = "codex";
const CLOCK_TOLERANCE_MS = 5 * 60_000;

export interface LoggedLimits {
  at: Date;
  windows: UsageWindow[];
}

function loggedWindow(value: unknown, fallback: WindowKind): UsageWindow | null {
  if (!isRecord(value)) {
    return null;
  }
  const usedPercent = validUsedPercent(value.used_percent);
  if (usedPercent === null) {
    return null;
  }
  // As in a live reading, the duration decides the kind: Codex has moved the weekly window.
  return {
    kind: classifyWindow(value.window_minutes, fallback),
    usedPercent,
    resetsAt: validDate(value.resets_at),
    windowMinutes: validWindowMinutes(value.window_minutes),
  };
}

/** The main limit's windows from one log line, or null for any other line. */
export function loggedLimits(line: string): LoggedLimits | null {
  const record = rateLimitsRecord(line);
  if (!record || (record.limits.limit_id ?? MAIN_LIMIT) !== MAIN_LIMIT) {
    return null;
  }
  const windows = [
    loggedWindow(record.limits.primary, "session"),
    loggedWindow(record.limits.secondary, "weekly"),
  ].filter((window) => window !== null);
  return windows.length === 0 ? null : { at: record.at, windows: sortWindows(windows) };
}

/** The account a log was written for, from its first line. */
export function sessionAccount(line: string): string | null {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  return isRecord(record) && record.type === "session_meta" && isRecord(record.payload)
    ? validLabel(record.payload.creator_account_id)
    : null;
}

/** The latest record in one log, or null when the log belongs to another account. */
async function latestInFile(
  file: string,
  account: string,
  now: number,
): Promise<LoggedLimits | null> {
  let first = true;
  let latest: LoggedLimits | null = null;
  await forEachFileLine(file, (line) => {
    if (first) {
      first = false;
      // A log for another account is left after its first line.
      return sessionAccount(line) === account;
    }
    const logged = loggedLimits(line);
    // A record dated well ahead of this clock would outrank every later one.
    if (
      logged &&
      logged.at.getTime() <= now + CLOCK_TOLERANCE_MS &&
      (!latest || logged.at.getTime() >= latest.at.getTime())
    ) {
      latest = logged;
    }
    return true;
  });
  return latest;
}

/**
 * The latest record for the account of `live`, the last live reading held, if it is later than that
 * reading, or null. Never throws. Two sessions can run at once, and a log is written after its last
 * record, so the newest file need not hold the newest record. Logs are read newest first, and
 * reading stops at the first log last written before the best record found, or before `live`, since
 * nothing in it or an older one can be later. `wanted` is asked before each log is opened, so a scan
 * stops once its settings are turned off.
 */
export async function readCodexSessionLog(
  live: UsageSnapshot | null,
  root = codexSessionsPath(),
  now = new Date(),
  wanted: () => boolean = () => true,
): Promise<UsageSnapshot | null> {
  const account = live?.account;
  if (!live || !account) {
    return null;
  }
  const files = await transcriptFiles(root, canReadZstd() ? [".jsonl", ".jsonl.zst"] : [".jsonl"]);
  const dated = await Promise.all(
    files.map((file) =>
      stat(file).then(
        (info) => ({ file, modified: info.mtimeMs }),
        // A log removed or compressed between listing and checking is skipped.
        () => null,
      ),
    ),
  );
  let best: LoggedLimits | null = null;
  // A record no later than the live reading would never be shown in its place.
  let after = live.fetchedAt.getTime();
  for (const entry of dated
    .filter((candidate) => candidate !== null)
    .toSorted((left, right) => right.modified - left.modified)) {
    if (entry.modified < after || !wanted()) {
      break;
    }
    // oxlint-disable-next-line no-await-in-loop -- each log decides whether the next is read
    const logged = await latestInFile(entry.file, account, now.getTime()).catch(() => null);
    if (logged && logged.at.getTime() > after) {
      best = logged;
      after = logged.at.getTime();
    }
  }
  return (
    best && {
      windows: best.windows,
      plan: null,
      blocked: null,
      credits: null,
      fetchedAt: best.at,
      source: "codex-session-log",
      account,
    }
  );
}
