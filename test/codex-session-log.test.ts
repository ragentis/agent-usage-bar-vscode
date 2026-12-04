import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  loggedLimits,
  readCodexSessionLog,
  sessionAccount,
} from "../src/providers/codex/codex-session-log";
import type { UsageSnapshot } from "../src/usage";

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-11-22T21:00:00Z");

/** The last live reading the app server gave, which names the account and sets the floor. */
function held(account: string | null, fetchedAt = "2026-11-22T19:00:00Z"): UsageSnapshot {
  return {
    windows: [{ kind: "session", usedPercent: 5, resetsAt: null }],
    plan: null,
    blocked: null,
    credits: null,
    fetchedAt: new Date(fetchedAt),
    source: "codex-app-server",
    account,
  };
}

const SESSION = { used_percent: 27, window_minutes: 300, resets_at: 1795397313 };
const WEEKLY = { used_percent: 24, window_minutes: 10080, resets_at: 1795622725 };

/** The shape Codex 0.171 wrote: the main limit, both windows, and details the fallback leaves. */
function limitsLine(
  timestamp: string,
  limits: Record<string, unknown> = {},
  rateLimits: unknown = {
    limit_id: "codex",
    primary: SESSION,
    secondary: WEEKLY,
    credits: { has_credits: false, unlimited: false, balance: null },
    plan_type: "team",
    ...limits,
  },
): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: { type: "token_count", info: null, rate_limits: rateLimits },
  });
}

function metaLine(account: string | undefined): string {
  return JSON.stringify({
    timestamp: "2026-11-22T20:00:00Z",
    type: "session_meta",
    payload: { creator_account_id: account, base_instructions: "instructions that are not read" },
  });
}

test("a record becomes both windows, classified by duration and dated when Codex wrote it", () => {
  expect(loggedLimits(limitsLine("2026-11-22T20:48:14.947Z"))).toEqual({
    at: new Date("2026-11-22T20:48:14.947Z"),
    windows: [
      { kind: "session", usedPercent: 27, resetsAt: new Date(1795397313_000), windowMinutes: 300 },
      { kind: "weekly", usedPercent: 24, resetsAt: new Date(1795622725_000), windowMinutes: 10080 },
    ],
  });
});

test("the older shapes are read: weekly in primary alone, and no limit id", () => {
  const weeklyOnly = loggedLimits(
    limitsLine("2026-08-10T09:00:00Z", {}, { primary: WEEKLY, secondary: null }),
  );
  expect(weeklyOnly?.windows).toEqual([
    { kind: "weekly", usedPercent: 24, resetsAt: new Date(1795622725_000), windowMinutes: 10080 },
  ]);
});

test("a window past its reset is kept, for the display to show as reset", () => {
  const passed = { ...SESSION, resets_at: 1700000000 };
  expect(loggedLimits(limitsLine("2026-11-22T20:00:00Z", { primary: passed }))?.windows[0]).toEqual(
    { kind: "session", usedPercent: 27, resetsAt: new Date(1700000000_000), windowMinutes: 300 },
  );
});

test("another limit, null limits, and values out of range are not taken", () => {
  expect(loggedLimits(limitsLine("2026-11-22T20:00:00Z", { limit_id: "premium" }))).toBeNull();
  expect(loggedLimits(limitsLine("2026-11-22T20:00:00Z", {}, null))).toBeNull();
  expect(
    loggedLimits(
      limitsLine("2026-11-22T20:00:00Z", {
        primary: { ...SESSION, used_percent: 140 },
        secondary: { ...WEEKLY, used_percent: null },
      }),
    ),
  ).toBeNull();
  expect(loggedLimits(limitsLine("not a date"))).toBeNull();
});

test("the account is taken from the session's first record only", () => {
  expect(sessionAccount(metaLine(ACCOUNT))).toBe(ACCOUNT);
  expect(sessionAccount(metaLine(undefined))).toBeNull();
  expect(sessionAccount(limitsLine("2026-11-22T20:00:00Z"))).toBeNull();
  expect(sessionAccount("{broken")).toBeNull();
});

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-usage-bar-codex-log-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function hasZstd(module: object): module is { zstdCompressSync: (data: string) => Buffer } {
  return "zstdCompressSync" in module && typeof module.zstdCompressSync === "function";
}

/** Writes a log as Codex does, compressed once the session ends, and dates it. */
async function log(
  name: string,
  modified: string,
  lines: readonly string[],
  compressed = false,
): Promise<string> {
  const text = `${lines.join("\n")}\n`;
  const file = path.join(
    root,
    "2026",
    "11",
    "22",
    compressed ? `${name}.jsonl.zst` : `${name}.jsonl`,
  );
  await fs.mkdir(path.dirname(file), { recursive: true });
  if (compressed) {
    if (!hasZstd(zlib)) {
      throw new Error("These tests need Node 22.15 or later for zstd.");
    }
    await fs.writeFile(file, zlib.zstdCompressSync(text));
  } else {
    await fs.writeFile(file, text);
  }
  const at = new Date(modified);
  await fs.utimes(file, at, at);
  return file;
}

test("the latest record for the account is shown, from a compressed log too", async () => {
  await log(
    "finished",
    "2026-11-22T20:50:00Z",
    [
      metaLine(ACCOUNT),
      limitsLine("2026-11-22T20:40:00Z", { primary: { ...SESSION, used_percent: 20 } }),
      limitsLine("2026-11-22T20:48:14.947Z"),
      limitsLine("2026-11-22T20:49:00Z", { limit_id: "premium" }),
    ],
    true,
  );
  expect(await readCodexSessionLog(held(ACCOUNT), root, NOW)).toEqual({
    windows: [
      { kind: "session", usedPercent: 27, resetsAt: new Date(1795397313_000), windowMinutes: 300 },
      { kind: "weekly", usedPercent: 24, resetsAt: new Date(1795622725_000), windowMinutes: 10080 },
    ],
    plan: null,
    blocked: null,
    credits: null,
    fetchedAt: new Date("2026-11-22T20:48:14.947Z"),
    source: "codex-session-log",
    account: ACCOUNT,
  });
});

test("a log written later can hold an older record, and loses to one that holds a newer", async () => {
  await log("long", "2026-11-22T20:55:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:30:00Z", { primary: { ...SESSION, used_percent: 10 } }),
  ]);
  await log("short", "2026-11-22T20:50:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:45:00Z", { primary: { ...SESSION, used_percent: 30 } }),
  ]);
  const reading = await readCodexSessionLog(held(ACCOUNT), root, NOW);
  expect(reading?.fetchedAt).toEqual(new Date("2026-11-22T20:45:00Z"));
  expect(reading?.windows[0]?.usedPercent).toBe(30);
});

test("a log last written before the best record is not opened", async () => {
  await log("newest", "2026-11-22T20:50:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:45:00Z"),
  ]);
  // A record this log cannot hold, given when it was written, shows it was never read.
  await log("older", "2026-11-22T20:00:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:59:00Z", { primary: { ...SESSION, used_percent: 99 } }),
  ]);
  expect((await readCodexSessionLog(held(ACCOUNT), root, NOW))?.windows[0]?.usedPercent).toBe(27);
});

test("logs for another account, or naming none, are skipped", async () => {
  await log("theirs", "2026-11-22T20:55:00Z", [
    metaLine(OTHER),
    limitsLine("2026-11-22T20:54:00Z"),
  ]);
  await log("unnamed", "2026-11-22T20:52:00Z", [
    metaLine(undefined),
    limitsLine("2026-11-22T20:51:00Z"),
  ]);
  await log("ours", "2026-11-22T20:20:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:10:00Z"),
  ]);
  expect((await readCodexSessionLog(held(ACCOUNT), root, NOW))?.fetchedAt).toEqual(
    new Date("2026-11-22T20:10:00Z"),
  );
  expect(await readCodexSessionLog(held(OTHER), root, NOW)).not.toBeNull();
});

test("without a known account, or with no record, nothing is shown", async () => {
  await log("ours", "2026-11-22T20:20:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:10:00Z"),
  ]);
  expect(await readCodexSessionLog(held(null), root, NOW)).toBeNull();
  expect(await readCodexSessionLog(null, root, NOW)).toBeNull();
  expect(await readCodexSessionLog(held(ACCOUNT), path.join(root, "missing"), NOW)).toBeNull();
  await fs.rm(root, { recursive: true, force: true });
  await log("empty", "2026-11-22T20:20:00Z", [metaLine(ACCOUNT)]);
  expect(await readCodexSessionLog(held(ACCOUNT), root, NOW)).toBeNull();
});

test("a record dated well ahead of this clock is refused", async () => {
  await log("ahead", "2026-11-22T20:20:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:10:00Z"),
    limitsLine("2026-11-23T09:00:00Z", { primary: { ...SESSION, used_percent: 90 } }),
  ]);
  expect((await readCodexSessionLog(held(ACCOUNT), root, NOW))?.windows[0]?.usedPercent).toBe(27);
});

test("a record no later than the live reading is not shown, and older logs are not opened", async () => {
  await log("before", "2026-11-22T20:20:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:10:00Z"),
  ]);
  // A record this log cannot hold, given when it was written, shows it was never read.
  await log("older", "2026-11-22T19:00:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:59:00Z"),
  ]);
  expect(await readCodexSessionLog(held(ACCOUNT, "2026-11-22T20:30:00Z"), root, NOW)).toBeNull();
  expect(
    (await readCodexSessionLog(held(ACCOUNT, "2026-11-22T20:00:00Z"), root, NOW))?.fetchedAt,
  ).toEqual(new Date("2026-11-22T20:10:00Z"));
});

test("a scan stops before the next log once it is no longer wanted", async () => {
  await log("newer", "2026-11-22T20:50:00Z", [metaLine(OTHER), limitsLine("2026-11-22T20:45:00Z")]);
  await log("older", "2026-11-22T20:20:00Z", [
    metaLine(ACCOUNT),
    limitsLine("2026-11-22T20:10:00Z"),
  ]);
  let asked = 0;
  const reading = await readCodexSessionLog(held(ACCOUNT), root, NOW, () => ++asked === 1);
  expect(asked).toBe(2);
  expect(reading).toBeNull();
});
