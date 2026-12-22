import { expect, test } from "vitest";
import { parseRateLimitsResponse } from "../src/providers/codex/codex-rate-limits";
import { MAX_RESET_EXPIRIES } from "../src/usage";

const fetchedAt = new Date("2026-08-02T12:12:53.681Z");

/** Shaped after a live `account/rateLimits/read` reply on a weekly-only plan. */
const response = {
  rateLimits: {
    limitId: "codex",
    limitName: null,
    primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1786215418 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    individualLimit: null,
    spendControlReached: false,
    planType: "plus",
    rateLimitReachedType: null,
  },
  rateLimitResetCredits: { availableCount: 1, credits: [] },
};

test("classifies by window duration rather than by primary or secondary position", () => {
  const snapshot = parseRateLimitsResponse(response, fetchedAt);
  expect(snapshot?.windows.map(({ kind, usedPercent }) => ({ kind, usedPercent }))).toEqual([
    { kind: "weekly", usedPercent: 7 },
  ]);
  expect(snapshot?.windows[0]?.resetsAt?.toISOString()).toBe("2026-08-08T18:56:58.000Z");
  expect(snapshot).toMatchObject({ source: "codex-app-server", plan: "plus" });
});

test("keeps the account the reply names, which a session log must match", () => {
  const account = "00000000-0000-4000-8000-000000000001";
  expect(parseRateLimitsResponse({ ...response, accountId: account }, fetchedAt)?.account).toBe(
    account,
  );
  expect(parseRateLimitsResponse(response, fetchedAt)?.account).toBeNull();
});

test("orders both windows when the plan carries a session bucket too", () => {
  const snapshot = parseRateLimitsResponse(
    {
      rateLimits: {
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1786215418 },
        secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 1786300000 },
      },
    },
    fetchedAt,
  );
  expect(snapshot?.windows.map(({ kind, usedPercent }) => ({ kind, usedPercent }))).toEqual([
    { kind: "session", usedPercent: 25 },
    { kind: "weekly", usedPercent: 41 },
  ]);
});

test("reports available reset credits apart from a usable balance, which the tooltip counts", () => {
  expect(parseRateLimitsResponse(response, fetchedAt)?.credits).toBeNull();
  expect(parseRateLimitsResponse(response, fetchedAt)?.resets).toBe(1);
  const both = parseRateLimitsResponse(
    {
      rateLimits: { ...response.rateLimits, credits: { hasCredits: true, balance: "12.50" } },
      rateLimitResetCredits: { availableCount: 2 },
    },
    fetchedAt,
  );
  expect(both?.credits).toBe("12.50");
  expect(both?.resets).toBe(2);
  expect(
    parseRateLimitsResponse({ rateLimits: response.rateLimits }, fetchedAt)?.credits,
  ).toBeNull();
  expect(parseRateLimitsResponse({ rateLimits: response.rateLimits }, fetchedAt)?.resets).toBe(0);
});

test("dates every reset credit that can still be spent, soonest first", () => {
  const withCredits = (credits: unknown[], availableCount: number) =>
    parseRateLimitsResponse(
      {
        rateLimits: response.rateLimits,
        rateLimitResetCredits: { availableCount, credits },
      },
      fetchedAt,
    );
  const dates = (credits: unknown[], availableCount = 2) =>
    withCredits(credits, availableCount)?.resetExpiries?.map(
      ({ at, count }) => `${at.toISOString()} ×${count}`,
    );

  expect(
    dates([
      { status: "available", expiresAt: 1_786_555_916 },
      { status: "available", expiresAt: 1_786_300_000 },
      { status: "used", expiresAt: 1_786_100_000 },
      { status: "available", expiresAt: null },
    ]),
  ).toEqual(["2026-08-09T18:26:40.000Z ×1", "2026-08-12T17:31:56.000Z ×1"]);
  expect(
    dates([
      { status: "available", expiresAt: 1_786_300_000 },
      { status: "available", expiresAt: 1_786_300_000 },
    ]),
  ).toEqual(["2026-08-09T18:26:40.000Z ×2"]);
  // More dated than Codex counts are cut to its count, the latest first.
  expect(
    dates([
      { status: "available", expiresAt: 1_786_555_916 },
      { status: "available", expiresAt: 1_786_300_000 },
      { status: "available", expiresAt: 1_786_300_000 },
    ]),
  ).toEqual(["2026-08-09T18:26:40.000Z ×2"]);
  expect(dates([{ status: "used", expiresAt: 1_786_300_000 }])).toEqual([]);
  expect(dates([{ status: "available", expiresAt: 1_754_000_000 }])).toEqual([]);
  // Past the times the list keeps, later ones are left out, but the kept counts stay whole.
  expect(
    dates(
      Array.from({ length: 30 }, (_, index) => ({
        status: "available",
        expiresAt: 1_786_300_000 + Math.floor(index / 2) * 86_400,
      })),
      30,
    ),
  ).toEqual(
    Array.from(
      { length: MAX_RESET_EXPIRIES },
      (_, index) => `${new Date((1_786_300_000 + index * 86_400) * 1_000).toISOString()} ×2`,
    ),
  );
  expect(parseRateLimitsResponse(response, fetchedAt)?.resetExpiries).toEqual([]);
});

test("surfaces a stopped account", () => {
  expect(
    parseRateLimitsResponse(
      { rateLimits: { ...response.rateLimits, spendControlReached: true } },
      fetchedAt,
    )?.blocked,
  ).toBe("Spend control reached");
  expect(
    parseRateLimitsResponse(
      { rateLimits: { ...response.rateLimits, rateLimitReachedType: "rate_limit_reached" } },
      fetchedAt,
    )?.blocked,
  ).toBe("Rate limit reached: rate_limit_reached");
});

test("leaves a reached rate limit to the full window that already shows it", () => {
  const primary = { usedPercent: 100, windowDurationMins: 300, resetsAt: 1786215418 };
  expect(
    parseRateLimitsResponse(
      {
        rateLimits: { ...response.rateLimits, primary, rateLimitReachedType: "rate_limit_reached" },
      },
      fetchedAt,
    )?.blocked,
  ).toBeNull();
  expect(
    parseRateLimitsResponse(
      { rateLimits: { ...response.rateLimits, primary, spendControlReached: true } },
      fetchedAt,
    )?.blocked,
  ).toBe("Spend control reached");
});

test("rejects a reply that carries no usable window", () => {
  expect(
    parseRateLimitsResponse({ rateLimits: { primary: null, secondary: null } }, fetchedAt),
  ).toBeNull();
  expect(
    parseRateLimitsResponse({ rateLimits: { primary: { usedPercent: 140 } } }, fetchedAt),
  ).toBeNull();
  expect(parseRateLimitsResponse({}, fetchedAt)).toBeNull();
  expect(parseRateLimitsResponse("not an object", fetchedAt)).toBeNull();
});
