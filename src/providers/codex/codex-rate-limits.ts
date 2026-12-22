import {
  classifyWindow,
  soonestExpiries,
  sortWindows,
  type ResetExpiry,
  type UsageSnapshot,
  type UsageWindow,
} from "../../usage";
import {
  isRecord,
  validDate,
  validLabel,
  validUsedPercent,
  validWindowMinutes,
} from "../../validation";

function creditBalance(value: unknown): string | null {
  if (!isRecord(value) || value.hasCredits !== true) {
    return null;
  }
  if (value.unlimited === true) {
    return "unlimited";
  }
  return typeof value.balance === "number" && Number.isFinite(value.balance)
    ? String(value.balance)
    : validLabel(value.balance);
}

function blockedReason(
  rateLimits: Record<string, unknown>,
  windows: readonly UsageWindow[],
): string | null {
  if (rateLimits.spendControlReached === true) {
    return "Spend control reached";
  }
  // A full window already explains the stop, so the notice only covers a limit no window shows.
  if (windows.some((window) => window.usedPercent >= 100)) {
    return null;
  }
  // The reached-type values are backend-defined, so the raw label is surfaced rather than guessed at.
  const reached = validLabel(rateLimits.rateLimitReachedType);
  return reached ? `Rate limit reached: ${reached}` : null;
}

function parseWindow(value: unknown, fallback: "session" | "weekly"): UsageWindow | null {
  if (!isRecord(value)) {
    return null;
  }
  const usedPercent = validUsedPercent(value.usedPercent);
  if (usedPercent === null) {
    return null;
  }
  // Never trust primary to mean "session": on a weekly-only plan primary is the weekly window.
  return {
    kind: classifyWindow(value.windowDurationMins, fallback),
    usedPercent,
    resetsAt: validDate(value.resetsAt),
    windowMinutes: validWindowMinutes(value.windowDurationMins),
  };
}

/** Only an available credit can still be spent, so a spent or lapsed one must not add a date. */
function expiries(resetCredits: Record<string, unknown>, now: Date): ResetExpiry[] {
  if (!Array.isArray(resetCredits.credits)) {
    return [];
  }
  return soonestExpiries(
    resetCredits.credits
      .map((credit: unknown) =>
        isRecord(credit) && credit.status === "available" ? validDate(credit.expiresAt) : null,
      )
      .filter((expiry) => expiry !== null)
      .filter((expiry) => expiry.getTime() > now.getTime())
      .map((at) => ({ at, count: 1 })),
  );
}

/**
 * The count is what Codex says can be spent, so a list dating more credits than that is cut to it
 * from the latest end, and the dates never contradict the total beside them.
 */
function withinCount(listed: ResetExpiry[], count: number): ResetExpiry[] {
  let left = count;
  return listed.flatMap((expiry) => {
    const kept = Math.min(expiry.count, left);
    left -= kept;
    return kept > 0 ? [{ ...expiry, count: kept }] : [];
  });
}

function parseCredits(
  rateLimits: Record<string, unknown>,
  value: unknown,
  now: Date,
): { summary: string | null; expiries: ResetExpiry[]; resets: number } {
  const resetCredits = isRecord(value) ? value : null;
  const count = typeof resetCredits?.availableCount === "number" ? resetCredits.availableCount : 0;
  const available = Number.isInteger(count) && count > 0;
  return {
    summary: creditBalance(rateLimits.credits),
    expiries: resetCredits && available ? withinCount(expiries(resetCredits, now), count) : [],
    resets: available ? count : 0,
  };
}

export function parseRateLimitsResponse(value: unknown, fetchedAt: Date): UsageSnapshot | null {
  if (!isRecord(value) || !isRecord(value.rateLimits)) {
    return null;
  }
  const rateLimits = value.rateLimits;
  const windows = sortWindows(
    [
      parseWindow(rateLimits.primary, "session"),
      parseWindow(rateLimits.secondary, "weekly"),
    ].filter((window) => window !== null),
  );
  if (windows.length === 0) {
    return null;
  }
  const credits = parseCredits(rateLimits, value.rateLimitResetCredits, fetchedAt);
  return {
    windows,
    plan: validLabel(rateLimits.planType),
    blocked: blockedReason(rateLimits, windows),
    credits: credits.summary,
    resetExpiries: credits.expiries,
    resets: credits.resets,
    fetchedAt,
    source: "codex-app-server",
    account: validLabel(value.accountId),
  };
}
