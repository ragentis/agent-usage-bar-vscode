import { renameSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  FileNameWatcher,
  parseStatusLineFile,
  parseUsageCache,
  readClaudeFallback,
  statusLinePath,
} from "../src/providers/claude/claude-fallback";

const NOW = new Date("2026-12-03T20:00:00Z");
const WRITTEN_S = Date.parse("2026-12-03T19:53:43Z") / 1000;

/** The shape Claude Code 2.1.333 handed a status line command, wrapped as the script writes it. */
function statusLine(
  rateLimits: unknown,
  writtenAt: unknown = WRITTEN_S,
  accountUuid: unknown = ACCOUNT,
): string {
  return JSON.stringify({ writtenAt, accountUuid, rate_limits: rateLimits });
}

const LIMITS = {
  five_hour: { used_percentage: 15, resets_at: 1796343000 },
  seven_day: { used_percentage: 9, resets_at: 1796886000 },
};

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const CACHED_AT = Date.parse("2026-11-28T02:28:15Z");

function state(cacheAccount = ACCOUNT, signedIn: string | null = ACCOUNT): string {
  return JSON.stringify({
    oauthAccount: { accountUuid: signedIn, emailAddress: "someone@example.com" },
    projects: { "C:/work": { history: ["a prompt that must not be read"] } },
    cachedUsageUtilization: {
      fetchedAtMs: CACHED_AT,
      accountUuid: cacheAccount,
      utilization: {
        five_hour: null,
        limits: [
          { kind: "session", group: "session", percent: 36, resets_at: "2026-11-28T05:50:00Z" },
          { kind: "weekly_all", group: "weekly", percent: 34, resets_at: "2026-12-03T07:00:00Z" },
        ],
      },
    },
  });
}

test("a status line file becomes both windows, dated when it was written", () => {
  expect(parseStatusLineFile(statusLine(LIMITS), NOW, ACCOUNT)).toEqual({
    windows: [
      { kind: "session", usedPercent: 15, resetsAt: new Date(1796343000_000), windowMinutes: 300 },
      { kind: "weekly", usedPercent: 9, resetsAt: new Date(1796886000_000), windowMinutes: 10080 },
    ],
    plan: null,
    blocked: null,
    credits: null,
    fetchedAt: new Date(WRITTEN_S * 1000),
    source: "claude-status-line",
  });
});

test("a status line file written by Windows PowerShell, with a byte order mark, is read", () => {
  expect(parseStatusLineFile(`\uFEFF${statusLine(LIMITS)}`, NOW, ACCOUNT)?.windows).toHaveLength(2);
});

test("a window whose reset has passed is kept, for the display to show as reset", () => {
  const passed = { five_hour: { used_percentage: 80, resets_at: WRITTEN_S - 60 } };
  expect(parseStatusLineFile(statusLine(passed), NOW, ACCOUNT)?.windows[0]?.usedPercent).toBe(80);
});

test("a status line file is refused when it cannot be trusted", () => {
  expect(parseStatusLineFile("not json", NOW, ACCOUNT)).toBeNull();
  expect(parseStatusLineFile(statusLine(LIMITS, "yesterday"), NOW, ACCOUNT)).toBeNull();
  expect(parseStatusLineFile(statusLine(null), NOW, ACCOUNT)).toBeNull();
  expect(parseStatusLineFile(statusLine({}), NOW, ACCOUNT)).toBeNull();
  expect(
    parseStatusLineFile(statusLine({ five_hour: { used_percentage: 140 } }), NOW, ACCOUNT),
  ).toBeNull();
});

test("a status line file is shown only for the account Claude Code is signed in with", () => {
  expect(parseStatusLineFile(statusLine(LIMITS), NOW, "someone-else")).toBeNull();
  expect(parseStatusLineFile(statusLine(LIMITS), NOW, null)).toBeNull();
  expect(parseStatusLineFile(statusLine(LIMITS, WRITTEN_S, null), NOW, ACCOUNT)).toBeNull();
});

test("an out-of-range window is dropped and the other kept", () => {
  const limits = { ...LIMITS, five_hour: { used_percentage: -3, resets_at: 1796343000 } };
  expect(parseStatusLineFile(statusLine(limits), NOW, ACCOUNT)?.windows.map((w) => w.kind)).toEqual(
    ["weekly"],
  );
});

test("a reading dated well ahead of this clock is refused, and slight skew is kept as written", () => {
  const ahead = NOW.getTime() / 1000 + 3600;
  expect(parseStatusLineFile(statusLine(LIMITS, ahead), NOW, ACCOUNT)).toBeNull();
  const skewed = NOW.getTime() / 1000 + 60;
  expect(parseStatusLineFile(statusLine(LIMITS, skewed), NOW, ACCOUNT)?.fetchedAt).toEqual(
    new Date(skewed * 1000),
  );
});

test("Claude Code's usage cache is read for the signed-in account only", () => {
  const snapshot = parseUsageCache(state(), NOW);
  expect(snapshot?.source).toBe("claude-usage-cache");
  expect(snapshot?.fetchedAt).toEqual(new Date(CACHED_AT));
  expect(snapshot?.windows.map((w) => [w.kind, w.usedPercent])).toEqual([
    ["session", 36],
    ["weekly", 34],
  ]);
  expect(parseUsageCache(state("someone-else"), NOW)).toBeNull();
  expect(parseUsageCache(state(ACCOUNT, null), NOW)).toBeNull();
  expect(
    parseUsageCache(JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT } }), NOW),
  ).toBeNull();
});

test("a status line path is absolute or starts at the home directory, or it is off", () => {
  const home = path.resolve("/home/me");
  expect(statusLinePath("~/.claude/rate-limits.json", home)).toBe(
    path.join(home, ".claude", "rate-limits.json"),
  );
  expect(statusLinePath(path.resolve("/data/limits.json"), home)).toBe(
    path.resolve("/data/limits.json"),
  );
  expect(statusLinePath("", home)).toBeNull();
  expect(statusLinePath("limits.json", home)).toBeNull();
  expect(statusLinePath("~someone/limits.json", home)).toBeNull();
});

let root = "";

beforeEach(async () => {
  // Canonicalize Windows 8.3 and macOS `/var` aliases before libuv compares event and root paths.
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-usage-bar-fallback-")));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

test("the later of the two readings wins, and a source turned off is not opened", async () => {
  const file = path.join(root, "rate-limits.json");
  const stateFile = path.join(root, ".claude.json");
  await fs.writeFile(file, statusLine(LIMITS));
  await fs.writeFile(stateFile, state());

  const both = { statusLineFile: file, usageCache: true };
  expect((await readClaudeFallback(both, stateFile, NOW))?.source).toBe("claude-status-line");

  await fs.writeFile(file, statusLine(LIMITS, CACHED_AT / 1000 - 60));
  expect((await readClaudeFallback(both, stateFile, NOW))?.source).toBe("claude-usage-cache");

  const cacheOff = { statusLineFile: file, usageCache: false };
  expect((await readClaudeFallback(cacheOff, stateFile, NOW))?.source).toBe("claude-status-line");
  await fs.writeFile(stateFile, state(ACCOUNT, "someone-else"));
  await expect(readClaudeFallback(cacheOff, stateFile, NOW)).resolves.toBeNull();
  await fs.writeFile(stateFile, state());
  const fileOff = { statusLineFile: null, usageCache: true };
  expect((await readClaudeFallback(fileOff, stateFile, NOW))?.source).toBe("claude-usage-cache");
});

test("missing or broken files are no reading, not an error", async () => {
  const missing = { statusLineFile: path.join(root, "absent.json"), usageCache: true };
  await expect(readClaudeFallback(missing, path.join(root, "absent"), NOW)).resolves.toBeNull();
  const broken = path.join(root, "broken.json");
  await fs.writeFile(broken, "{");
  await expect(
    readClaudeFallback({ statusLineFile: broken, usageCache: true }, broken, NOW),
  ).resolves.toBeNull();
});

test("only a regular file of bounded size is read", async () => {
  const off = { statusLineFile: null, usageCache: false };
  await expect(readClaudeFallback({ ...off, statusLineFile: root }, root, NOW)).resolves.toBeNull();
  const padded = path.join(root, "padded.json");
  await fs.writeFile(padded, statusLine(LIMITS) + " ".repeat(64 * 1024));
  await expect(
    readClaudeFallback({ ...off, statusLineFile: padded }, padded, NOW),
  ).resolves.toBeNull();
});

test("a status line file created after the watch starts, then replaced twice, is reported each time", async () => {
  const file = path.join(root, "rate-limits.json");
  let changes = 0;
  const watcher = new FileNameWatcher(() => [file], 50);
  watcher.start(() => void (changes += 1));
  try {
    const replace = (body: string) => {
      writeFileSync(`${file}.tmp`, body, "utf8");
      renameSync(`${file}.tmp`, file);
    };
    await vi.waitFor(
      () => {
        replace(statusLine(LIMITS));
        expect(changes).toBeGreaterThan(0);
      },
      { timeout: 5_000, interval: 250 },
    );
    const seen = changes;
    await new Promise((resolve) => setTimeout(resolve, 300));
    replace(statusLine(LIMITS, WRITTEN_S + 1));
    await vi.waitFor(() => expect(changes).toBeGreaterThan(seen), { timeout: 5_000 });
    const again = changes;
    await new Promise((resolve) => setTimeout(resolve, 300));
    replace(statusLine(LIMITS, WRITTEN_S + 2));
    await vi.waitFor(() => expect(changes).toBeGreaterThan(again), { timeout: 5_000 });
  } finally {
    watcher.dispose();
  }
});

test("a file written as its directory appears is reported once the watch attaches", async () => {
  const file = path.join(root, "agent-usage-bar", "rate-limits.json");
  let changes = 0;
  const watcher = new FileNameWatcher(() => [file], 50, 25);
  watcher.start(() => void (changes += 1));
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, statusLine(LIMITS));
    await vi.waitFor(() => expect(changes).toBeGreaterThan(0), { timeout: 5_000 });
  } finally {
    watcher.dispose();
  }
});

test("no path, no watch", () => {
  const watcher = new FileNameWatcher(() => [null]);
  expect(() => watcher.start(() => {})).not.toThrow();
  watcher.dispose();
});
