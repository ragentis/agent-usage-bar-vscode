import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  fetchClaudeUsage,
  parseClaudeUsageResponse,
  parseLimitResets,
  parseProfilePlan,
  parseRetryAfter,
  parseUsageLimits,
} from "../src/providers/claude/claude-api";
import { newestCliVersion, PINNED_CLI_VERSION } from "../src/providers/claude/claude-cli-version";
import { fileSource, noSignInMessage } from "../src/providers/claude/claude-credentials";
import { MAX_RETRY_WAIT_MS, type ProviderResult } from "../src/usage";

const fetchedAt = new Date("2026-08-02T11:36:00Z");

/** Shaped after a live response, including the buckets the account does not use. */
const response = {
  five_hour: { utilization: 7, resets_at: "2026-08-02T16:29:59.048107+00:00" },
  seven_day: { utilization: 9, resets_at: "2026-08-04T08:59:59.048130+00:00" },
  seven_day_opus: null,
  extra_usage: { is_enabled: false, spend_limit_reached: false },
  limits: [
    {
      kind: "session",
      group: "session",
      percent: 7,
      severity: "normal",
      resets_at: "2026-08-02T16:29:59.048107+00:00",
      scope: null,
      is_active: true,
    },
    {
      kind: "weekly_all",
      group: "weekly",
      percent: 9,
      severity: "normal",
      resets_at: "2026-08-04T08:59:59.048130+00:00",
      scope: null,
      is_active: false,
    },
    {
      kind: "weekly_scoped",
      group: "weekly",
      percent: 62,
      severity: "normal",
      resets_at: "2026-08-05T08:59:59.048130+00:00",
      scope: { model: { id: null, display_name: "Fable" }, surface: null },
      is_active: false,
    },
  ],
};

test("reads the normalized limits array", () => {
  const windows = parseUsageLimits(response);
  expect(windows.map(({ kind, usedPercent, label }) => ({ kind, usedPercent, label }))).toEqual([
    { kind: "session", usedPercent: 7, label: null },
    { kind: "weekly", usedPercent: 9, label: null },
    { kind: "weekly", usedPercent: 62, label: "Fable" },
  ]);
  expect(windows[0]?.resetsAt?.toISOString()).toBe("2026-08-02T16:29:59.048Z");
  expect(windows[2]?.resetsAt?.toISOString()).toBe("2026-08-05T08:59:59.048Z");
});

test("orders scoped weekly windows after the unscoped one, fullest first", () => {
  const windows = parseUsageLimits({
    limits: [
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 3,
        scope: { model: { display_name: "Sonnet" } },
      },
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 62,
        scope: { model: { display_name: "Fable" } },
      },
      { kind: "weekly_all", group: "weekly", percent: 9 },
    ],
  });
  expect(windows.map(({ usedPercent, label }) => ({ usedPercent, label }))).toEqual([
    { usedPercent: 9, label: null },
    { usedPercent: 62, label: "Fable" },
    { usedPercent: 3, label: "Sonnet" },
  ]);
});

test("keeps the fullest reading of one scope rather than two rows for it", () => {
  const windows = parseUsageLimits({
    limits: [
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 12,
        scope: { model: { display_name: "Fable" } },
      },
      {
        kind: "weekly_scoped",
        group: "weekly",
        percent: 62,
        scope: { model: { display_name: "Fable" } },
      },
    ],
  });
  expect(windows).toHaveLength(1);
  expect(windows[0]?.usedPercent).toBe(62);
});

test("keeps the fullest bucket when the weekly scopes are unnamed", () => {
  const windows = parseUsageLimits({
    limits: [
      { kind: "weekly_all", group: "weekly", percent: 9, resets_at: "2026-08-04T08:59:59Z" },
      { kind: "weekly_opus", group: "weekly", percent: 62, resets_at: "2026-08-05T08:59:59Z" },
      { kind: "weekly_sonnet", group: "weekly", percent: 3, resets_at: "2026-08-04T08:59:59Z" },
    ],
  });
  expect(windows).toHaveLength(1);
  expect(windows[0]?.usedPercent).toBe(62);
  expect(windows[0]?.resetsAt?.toISOString()).toBe("2026-08-05T08:59:59.000Z");
});

test("a scope the service does not name cannot be told apart from the whole week", () => {
  const windows = parseUsageLimits({
    limits: [
      { kind: "weekly_all", group: "weekly", percent: 9 },
      { kind: "weekly_scoped", group: "weekly", percent: 62, scope: { model: { id: "x" } } },
      { kind: "weekly_scoped", group: "weekly", percent: 40, scope: "not an object" },
    ],
  });
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({ kind: "weekly", usedPercent: 62, label: null });
});

test("falls back to kind when group is missing and drops unknown scopes", () => {
  const windows = parseUsageLimits({
    limits: [
      { kind: "session", percent: 4 },
      { kind: "weekly_all", percent: 11 },
      { kind: "monthly_experiment", percent: 90 },
      { kind: "weekly_all", percent: "not a number" },
      "not an object",
    ],
  });
  expect(windows.map(({ kind, usedPercent }) => ({ kind, usedPercent }))).toEqual([
    { kind: "session", usedPercent: 4 },
    { kind: "weekly", usedPercent: 11 },
  ]);
});

test("returns no windows for a payload without a usable limits array", () => {
  expect(parseUsageLimits({ limits: [] })).toEqual([]);
  expect(parseUsageLimits({ five_hour: { utilization: 7 } })).toEqual([]);
  expect(parseUsageLimits("not an object")).toEqual([]);
});

test("builds a snapshot tagged with the account source", () => {
  expect(parseClaudeUsageResponse(response, "pro", fetchedAt)).toMatchObject({
    source: "claude-account-api",
    plan: "pro",
    blocked: null,
    credits: null,
    fetchedAt,
  });
});

test("reports a stopped account and enabled extra usage", () => {
  const blocked = parseClaudeUsageResponse(
    { ...response, extra_usage: { is_enabled: true, spend_limit_reached: true, utilization: 48 } },
    null,
    fetchedAt,
  );
  expect(blocked?.blocked).toBe("Extra usage spend limit reached");
  expect(blocked?.credits).toBe("48% of extra usage");

  const spent = parseClaudeUsageResponse(
    { ...response, spend: { severity: "exhausted" } },
    null,
    fetchedAt,
  );
  expect(spent?.blocked).toBe("Spend limit reached");
});

/** Shaped after a live grant block returned to the CLI user agent. */
function grant(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "launch-20260921",
    label: "One usage-limit reset",
    resets_total: 1,
    resets_left: 1,
    starts_at: "2026-07-22T16:00:00+00:00",
    ends_at: "2026-08-22T16:00:00+00:00",
    clears: ["five_hour", "seven_day"],
    paused: false,
    usable_now: true,
    ...overrides,
  };
}

test("counts usable limit resets and dates each one, soonest first", () => {
  const snapshot = parseClaudeUsageResponse(
    {
      ...response,
      cedar_ember: {
        eligible: true,
        grants: [
          grant({ ends_at: "2026-09-01T00:00:00Z" }),
          grant({ resets_left: 2, ends_at: "2026-08-22T16:00:00+00:00" }),
        ],
      },
    },
    null,
    fetchedAt,
  );
  // The tooltip writes the count as it draws, so a reset that lapses leaves it.
  expect(snapshot?.credits).toBeNull();
  expect(snapshot?.resets).toBe(3);
  expect(
    snapshot?.resetExpiries?.map(({ at, count }) => ({ at: at.toISOString(), count })),
  ).toEqual([
    { at: "2026-08-22T16:00:00.000Z", count: 2 },
    { at: "2026-09-01T00:00:00.000Z", count: 1 },
  ]);
});

test("a grant holding any number of resets is one time with its whole count", () => {
  const { count, expiries } = parseLimitResets(
    {
      eligible: true,
      grants: [grant({ resets_left: 1_000_000, ends_at: "2026-09-01T00:00:00Z" })],
    },
    fetchedAt,
  );
  expect(count).toBe(1_000_000);
  expect(expiries).toEqual([{ at: new Date("2026-09-01T00:00:00Z"), count: 1_000_000 }]);
});

test("a reset that cannot be used is not counted", () => {
  expect(
    parseLimitResets(
      {
        eligible: true,
        grants: [
          grant({ paused: true }),
          grant({ resets_left: 0 }),
          grant({ resets_left: 1.5 }),
          grant({ ends_at: "2026-08-01T00:00:00Z" }),
          "not a grant",
        ],
      },
      fetchedAt,
    ),
  ).toEqual({ count: 0, expiries: [] });
});

test("an ineligible or missing block shows no resets, and the rest of the reading stands", () => {
  const ineligible = parseClaudeUsageResponse(
    {
      ...response,
      cedar_ember: { eligible: false, ineligible_reason: "surface", grants: [grant()] },
    },
    null,
    fetchedAt,
  );
  expect(ineligible?.credits).toBeNull();
  expect(ineligible?.resetExpiries).toEqual([]);
  expect(ineligible?.windows).toHaveLength(3);
  expect(parseLimitResets(null, fetchedAt)).toEqual({ count: 0, expiries: [] });
});

test("limit resets are counted apart from extra usage", () => {
  const snapshot = parseClaudeUsageResponse(
    {
      ...response,
      extra_usage: { is_enabled: true, utilization: 48 },
      cedar_ember: { eligible: true, grants: [grant()] },
    },
    null,
    fetchedAt,
  );
  expect(snapshot?.credits).toBe("48% of extra usage");
  expect(snapshot?.resets).toBe(1);
});

test("the CLI version is the pinned release unless an installed one is newer", () => {
  expect(newestCliVersion([])).toBe(PINNED_CLI_VERSION);
  expect(newestCliVersion(["2.1.246", "2.1.226"])).toBe(PINNED_CLI_VERSION);
  expect(newestCliVersion(["2.1.300", "2.1.246"])).toBe("2.1.300");
  expect(newestCliVersion(["2.10.0"])).toBe("2.10.0");
  expect(newestCliVersion(["9.9.9-beta", "latest", "../x", 3, undefined])).toBe(PINNED_CLI_VERSION);
});

test("rejects a response that carries no recognized window", () => {
  expect(parseClaudeUsageResponse({ limits: [] }, "pro", fetchedAt)).toBeNull();
  expect(parseClaudeUsageResponse("not an object", "pro", fetchedAt)).toBeNull();
});

test("reads Retry-After in both of its documented forms", () => {
  const now = new Date("2026-08-03T12:00:00Z");
  expect(parseRetryAfter("90", now)?.toISOString()).toBe("2026-08-03T12:01:30.000Z");
  expect(parseRetryAfter("Mon, 03 Aug 2026 12:05:00 GMT", now)?.toISOString()).toBe(
    "2026-08-03T12:05:00.000Z",
  );
  expect(parseRetryAfter(null, now)).toBeNull();
  expect(parseRetryAfter("", now)).toBeNull();
  expect(parseRetryAfter("soon", now)).toBeNull();
  expect(parseRetryAfter("-30", now)).toBeNull();
});

test("a wait that is already over is no statement of a wait at all", () => {
  const now = new Date("2026-08-03T12:00:00Z");

  expect(parseRetryAfter("0", now)).toBeNull();
  expect(parseRetryAfter("Mon, 03 Aug 2026 11:59:59 GMT", now)).toBeNull();
  expect(parseRetryAfter("1", now)?.toISOString()).toBe("2026-08-03T12:00:01.000Z");
});

test("a wait longer than the cap is shortened to it rather than taken at its word", () => {
  const now = new Date("2026-08-03T12:00:00Z");
  const capped = new Date(now.getTime() + MAX_RETRY_WAIT_MS).toISOString();

  expect(parseRetryAfter(String(10 ** 9), now)?.toISOString()).toBe(capped);
  expect(parseRetryAfter("Sat, 03 Aug 2030 12:00:00 GMT", now)?.toISOString()).toBe(capped);
  expect(parseRetryAfter(String(MAX_RETRY_WAIT_MS / 1_000 - 1), now)?.toISOString()).toBe(
    new Date(now.getTime() + MAX_RETRY_WAIT_MS - 1_000).toISOString(),
  );
});

/**
 * These tests pin the request boundary: one host, the expected headers, and no redirect.
 */

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const RESETS_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const signedInDirectories: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    signedInDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function signedIn(expiresAt: number = Date.now() + 3_600_000) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agent-usage-bar-usage-"));
  signedInDirectories.push(directory);
  await fs.writeFile(
    path.join(directory, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: { accessToken: "secret-token", expiresAt, subscriptionType: "max" },
    }),
    "utf8",
  );
  return [fileSource(directory)];
}

function answered(status: number, body: unknown, headers: Record<string, string> = {}): unknown {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: () =>
      body === undefined ? Promise.reject(new Error("unexpected token")) : Promise.resolve(body),
  };
}

/** Answers each call with the next reply, repeating the last one once they run out. */
function service(...replies: unknown[]): { url: unknown; init: Record<string, unknown> }[] {
  const calls: { url: unknown; init: Record<string, unknown> }[] = [];
  vi.stubGlobal("fetch", (url: unknown, init: Record<string, unknown>) => {
    calls.push({ url, init });
    const reply = replies[Math.min(calls.length, replies.length) - 1];
    return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
  });
  return calls;
}

function refusal(result: ProviderResult): {
  message: string;
  retryAt?: Date;
  rateLimited?: boolean;
  absent?: boolean;
} {
  if (result.status !== "unavailable") {
    throw new Error(`expected no reading, got ${result.status}`);
  }
  return result;
}

test("the token goes only to the pinned endpoints, and carries nothing else with it", async () => {
  const calls = service(answered(200, response));

  const result = await fetchClaudeUsage(await signedIn());

  expect(result).toMatchObject({ status: "ok" });
  expect(calls.map((call) => call.url)).toEqual([RESETS_URL, PROFILE_URL]);
  expect(calls[1]?.init.headers).toEqual({
    "Content-Type": "application/json",
    Authorization: "Bearer secret-token",
    "anthropic-beta": "oauth-2025-04-20",
  });
  expect(calls[1]?.init.redirect).toBe("error");
  expect(calls[1]?.init.signal).toBeInstanceOf(AbortSignal);
  expect(calls[0]?.init.headers).toEqual({
    "Content-Type": "application/json",
    Authorization: "Bearer secret-token",
    "anthropic-beta": "oauth-2025-04-20",
    "User-Agent": `claude-cli/${PINNED_CLI_VERSION} (external, cli)`,
  });
  expect(calls[0]?.init.redirect).toBe("error");
  expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
});

test("the user agent names the CLI version it is given", async () => {
  const calls = service(answered(200, response));

  await fetchClaudeUsage(await signedIn(), "2.1.300");

  expect(calls[0]?.init.headers).toMatchObject({
    "User-Agent": "claude-cli/2.1.300 (external, cli)",
  });
});

test.each([400, 403])(
  "a reset request refused with %i falls back to the plain one, and stays there",
  async (status) => {
    const calls = service(answered(status, {}), answered(200, response));
    const state = { plainOnly: false };
    const sources = await signedIn();

    const first = await fetchClaudeUsage(sources, PINNED_CLI_VERSION, state);

    expect(first).toMatchObject({ status: "ok" });
    expect(calls.map((call) => call.url)).toEqual([RESETS_URL, USAGE_URL, PROFILE_URL]);
    expect(calls[1]?.init.headers).not.toHaveProperty("User-Agent");
    expect(calls[1]?.init.redirect).toBe("error");
    expect(state.plainOnly).toBe(true);

    await fetchClaudeUsage(sources, PINNED_CLI_VERSION, state);

    expect(calls.map((call) => call.url)).toEqual([RESETS_URL, USAGE_URL, PROFILE_URL, USAGE_URL]);
  },
);

test("a refusal of both requests is reported as before, and the resets are tried again", async () => {
  const calls = service(answered(403, {}));
  const state = { plainOnly: false };

  const result = refusal(await fetchClaudeUsage(await signedIn(), PINNED_CLI_VERSION, state));

  expect(result.message).toMatch(/no longer signed in/);
  expect(calls).toHaveLength(2);
  expect(state.plainOnly).toBe(false);
});

test.each([401, 429, 500])("an answer of %i costs no second request", async (status) => {
  const calls = service(answered(status, {}));

  await fetchClaudeUsage(await signedIn());

  expect(calls).toHaveLength(1);
});

const profile = { organization: { plan_display_name: "Ultra", rate_limit_tier: "max_20x" } };

test("the plan is named by the account profile, which follows a rename", async () => {
  service(answered(200, response), answered(200, profile));

  const result = await fetchClaudeUsage(await signedIn());

  expect(result).toMatchObject({ status: "ok", snapshot: { plan: "Ultra" } });
});

test("the profile is asked once per sign-in", async () => {
  const calls = service(answered(200, response), answered(200, profile), answered(200, response));
  const state = { plainOnly: false };
  const sources = await signedIn();

  await fetchClaudeUsage(sources, PINNED_CLI_VERSION, state);
  const second = await fetchClaudeUsage(sources, PINNED_CLI_VERSION, state);

  expect(second).toMatchObject({ status: "ok", snapshot: { plan: "Ultra" } });
  expect(calls.map((call) => call.url)).toEqual([RESETS_URL, PROFILE_URL, RESETS_URL]);

  await fetchClaudeUsage(await signedIn(Date.now() + 7_200_000), PINNED_CLI_VERSION, state);

  expect(calls.map((call) => call.url)).toEqual([
    RESETS_URL,
    PROFILE_URL,
    RESETS_URL,
    RESETS_URL,
    PROFILE_URL,
  ]);
});

test.each([
  ["refused", answered(500, {})],
  ["unreadable", answered(200, undefined)],
  ["unreachable", new Error("connect ECONNREFUSED")],
])("a %s profile leaves the sign-in's plan, and is asked again next time", async (_name, reply) => {
  const calls = service(answered(200, response), reply, answered(200, response));
  const state = { plainOnly: false };
  const sources = await signedIn();

  const first = await fetchClaudeUsage(sources, PINNED_CLI_VERSION, state);
  await fetchClaudeUsage(sources, PINNED_CLI_VERSION, state);

  expect(first).toMatchObject({ status: "ok", snapshot: { plan: "max" } });
  expect(calls.map((call) => call.url)).toEqual([RESETS_URL, PROFILE_URL, RESETS_URL, PROFILE_URL]);
});

test("a profile without a plan name leaves the sign-in's plan", () => {
  expect(parseProfilePlan({ organization: { plan_display_name: "  " } })).toBeNull();
  expect(parseProfilePlan({ organization: null })).toBeNull();
  expect(parseProfilePlan("Ultra")).toBeNull();
  expect(parseProfilePlan(profile)).toBe("Ultra");
});

test("a refusal carries the wait as a moment, not as words that go stale", async () => {
  service(answered(429, {}, { "retry-after": "45" }));
  const before = Date.now();

  const result = refusal(await fetchClaudeUsage(await signedIn()));

  expect(result.retryAt?.getTime()).toBeGreaterThanOrEqual(before + 45_000);
  expect(result.message).not.toMatch(/\d/);
});

test("a refusal naming no window is flagged for the reader to choose the wait", async () => {
  service(answered(429, {}));

  const result = refusal(await fetchClaudeUsage(await signedIn()));

  expect(result.rateLimited).toBe(true);
  expect(result.retryAt).toBeUndefined();
});

test("a refusal stating a wait carries both the flag and the wait", async () => {
  service(answered(429, {}, { "retry-after": "45" }));

  const result = refusal(await fetchClaudeUsage(await signedIn()));

  expect(result.rateLimited).toBe(true);
  expect(result.retryAt).toBeInstanceOf(Date);
});

test("each way the service can decline says which one it was", async () => {
  service(answered(401, {}));
  expect(refusal(await fetchClaudeUsage(await signedIn())).message).toMatch(/no longer signed in/);

  service(answered(500, {}));
  expect(refusal(await fetchClaudeUsage(await signedIn())).message).toMatch(/answered 500/);

  service(answered(200, undefined));
  expect(refusal(await fetchClaudeUsage(await signedIn())).message).toMatch(/could not be read/);

  service(answered(200, { limits: [] }));
  expect(refusal(await fetchClaudeUsage(await signedIn())).message).toMatch(/held no windows/);

  service(answered(500, {}));
  expect(refusal(await fetchClaudeUsage(await signedIn())).retryAt).toBeUndefined();
});

test("a request that never arrives never quotes what it was carrying", async () => {
  service(new Error(`connect ECONNREFUSED with Authorization: Bearer secret-token`));

  const result = refusal(await fetchClaudeUsage(await signedIn()));

  expect(result.message).toBe("The usage service could not be reached.");
  expect(result.message).not.toMatch(/secret-token/);
});

test("a sign-in that cannot work is not spent on a request", async () => {
  const calls = service(answered(200, response));

  const expired = refusal(await fetchClaudeUsage(await signedIn(Date.now() - 1)));
  expect(expired.message).toMatch(/expired/);

  const empty = [fileSource(await fs.mkdtemp(path.join(os.tmpdir(), "empty-")))];
  // A token in the developer's own environment would change the message.
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  const missing = refusal(await fetchClaudeUsage(empty));
  expect(missing.message).toMatch(/No Claude Code sign-in/);
  expect(missing.absent).toBe(true);
  expect(expired.absent).toBeUndefined();

  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat01-from-setup-token");
  const tokenOnly = refusal(await fetchClaudeUsage(empty));
  vi.unstubAllEnvs();
  expect(tokenOnly.message).toBe(
    noSignInMessage(process.platform, { CLAUDE_CODE_OAUTH_TOKEN: "set" }),
  );
  expect(tokenOnly.message).not.toContain("sk-ant");

  expect(calls).toHaveLength(0);
});
