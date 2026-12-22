import { expect, test } from "vitest";
import type { ExtensionConfiguration } from "../src/core/configuration";
import {
  buildStatusText,
  formatMoment,
  formatPlan,
  formatRemaining,
  pickSeverity,
} from "../src/ui/formatting";
import type { UsageSnapshot } from "../src/usage";

const now = new Date("2026-08-01T10:00:00Z");
const snapshot: UsageSnapshot = {
  windows: [
    { kind: "session", usedPercent: 12.4, resetsAt: new Date("2026-08-01T13:12:00Z") },
    { kind: "weekly", usedPercent: 41, resetsAt: new Date("2026-08-03T15:00:00Z") },
  ],
  plan: "plus",
  blocked: null,
  credits: null,
  fetchedAt: now,
  source: "claude-account-api",
};

function configure(overrides: Partial<ExtensionConfiguration> = {}): ExtensionConfiguration {
  return {
    displayMode: "compact",
    percentageMode: "used",
    locale: undefined,
    showPace: true,
    warningThreshold: 80,
    errorThreshold: 95,
    warnWhen: "threshold",
    codexEnabled: true,
    claudeEnabled: true,
    antigravityEnabled: true,
    claudeLabel: "",
    codexLabel: "",
    antigravityLabel: "",
    refreshIntervalSeconds: 300,
    showHistory: true,
    claudeStatusLineFile: "",
    claudeUsageCacheFallback: true,
    codexSessionLogFallback: true,
    theme: "dark",
    ...overrides,
  };
}

test("formats compact and full status bar text", () => {
  expect(buildStatusText(snapshot, configure(), now)).toBe("5h 12% (3h 12m)");
  expect(buildStatusText(snapshot, configure({ displayMode: "full" }), now)).toBe(
    "5h 12% (3h 12m) · 7d 41% (2d 5h)",
  );
  expect(buildStatusText(snapshot, configure({ percentageMode: "remaining" }), now)).toBe(
    "5h 88% left (3h 12m)",
  );
});

test("compact mode shows the window that triggers the warning color", () => {
  expect(buildStatusText(snapshot, configure({ warningThreshold: 40 }), now)).toBe(
    "7d 41% (2d 5h)",
  );
});

const scoped: UsageSnapshot = {
  ...snapshot,
  windows: [
    ...snapshot.windows,
    {
      kind: "weekly",
      usedPercent: 62,
      resetsAt: new Date("2026-08-03T15:00:00Z"),
      label: "Fable",
    },
  ],
};

test("a quiet scoped window stays out of the status bar and names itself once it is loud", () => {
  expect(buildStatusText(scoped, configure({ displayMode: "full" }), now)).toBe(
    "5h 12% (3h 12m) · 7d 41% (2d 5h)",
  );
  expect(
    buildStatusText(scoped, configure({ displayMode: "full", warningThreshold: 60 }), now),
  ).toBe("5h 12% (3h 12m) · 7d 41% (2d 5h) · 7d Fable 62% (2d 5h)");
});

test("compact mode swaps to the scoped window that drives the color", () => {
  expect(buildStatusText(scoped, configure({ warningThreshold: 60 }), now)).toBe(
    "7d Fable 62% (2d 5h)",
  );
});

/** Shaped after an Antigravity reading, where every window belongs to a model group. */
const grouped: UsageSnapshot = {
  ...snapshot,
  windows: [
    { ...snapshot.windows[0]!, usedPercent: 30, label: "Gemini" },
    { ...snapshot.windows[0]!, usedPercent: 4, label: "Claude and GPT" },
    { ...snapshot.windows[1]!, usedPercent: 51, label: "Claude and GPT" },
    { ...snapshot.windows[1]!, usedPercent: 9, label: "Gemini" },
  ],
  source: "antigravity-hub",
};

test("a kind that has only scopes is stood for by its most used one", () => {
  expect(buildStatusText(grouped, configure(), now)).toBe("5h Gemini 30% (3h 12m)");
  expect(buildStatusText(grouped, configure({ displayMode: "full" }), now)).toBe(
    "5h Gemini 30% (3h 12m) · 7d Claude and GPT 51% (2d 5h)",
  );
});

test("a second scope of such a kind still waits until it is loud", () => {
  expect(
    buildStatusText(grouped, configure({ displayMode: "full", warningThreshold: 9 }), now),
  ).toBe("5h Gemini 30% (3h 12m) · 7d Claude and GPT 51% (2d 5h) · 7d Gemini 9% (2d 5h)");
});

const [gemini, claudeAndGpt, ...weeklyGroups] = grouped.windows;

test("groups that all stand equal are shown once, without a name", () => {
  const unused: UsageSnapshot = {
    ...grouped,
    windows: grouped.windows.map((window) => ({ ...window, usedPercent: 0, resetsAt: null })),
  };
  expect(buildStatusText(unused, configure(), now)).toBe("5h 0%");
  expect(buildStatusText(unused, configure({ displayMode: "full" }), now)).toBe("5h 0% · 7d 0%");

  // Equal and loud: one number, not one per group.
  const level = grouped.windows.map((window) => ({ ...window, usedPercent: 85 }));
  expect(
    buildStatusText({ ...grouped, windows: level }, configure({ displayMode: "full" }), now),
  ).toBe("5h 85% (3h 12m) · 7d 85% (2d 5h)");

  // Only the kind whose groups are equal loses the name.
  const sessionEqual = [{ ...gemini!, usedPercent: 4 }, claudeAndGpt!, ...weeklyGroups];
  expect(
    buildStatusText({ ...grouped, windows: sessionEqual }, configure({ displayMode: "full" }), now),
  ).toBe("5h 4% (3h 12m) · 7d Claude and GPT 51% (2d 5h)");
});

test("groups equal in use but not in reset keep their names, so a countdown is not shared", () => {
  const staggered = [
    { ...gemini!, usedPercent: 50, resetsAt: new Date("2026-08-01T11:00:00Z") },
    { ...claudeAndGpt!, usedPercent: 50 },
  ];
  expect(buildStatusText({ ...grouped, windows: staggered }, configure(), now)).toBe(
    "5h Gemini 50% (1h 0m)",
  );
  // Only the group ahead of pace raises the warning, and it stays the one shown.
  expect(
    buildStatusText(
      { ...grouped, windows: staggered },
      configure({ warnWhen: "overPace", warningThreshold: 40 }),
      now,
    ),
  ).toBe("5h Claude and GPT 50% (3h 12m)");
});

test("groups equally spent keep their names, since which refills first matters", () => {
  const windows = [
    { ...gemini!, usedPercent: 100 },
    { ...claudeAndGpt!, usedPercent: 100 },
  ];
  expect(buildStatusText({ ...grouped, windows }, configure(), now)).toBe(
    "5h Gemini 100% (3h 12m) · 5h Claude and GPT $(circle-slash) 3h 12m",
  );
});

test("a spent scope hands the item to the next one and keeps only its reset", () => {
  const spent: UsageSnapshot = {
    ...grouped,
    windows: [{ ...gemini!, usedPercent: 100 }, claudeAndGpt!, ...weeklyGroups],
  };

  expect(buildStatusText(spent, configure(), now)).toBe(
    "5h Claude and GPT 4% (3h 12m) · 5h Gemini $(circle-slash) 3h 12m",
  );
  expect(buildStatusText(spent, configure({ displayMode: "full" }), now)).toBe(
    "5h Claude and GPT 4% (3h 12m) · 7d Claude and GPT 51% (2d 5h) · 5h Gemini $(circle-slash) 3h 12m",
  );
  expect(buildStatusText(spent, configure({ percentageMode: "remaining" }), now)).toBe(
    "5h Claude and GPT 96% left (3h 12m) · 5h Gemini $(circle-slash) 3h 12m",
  );
  expect(pickSeverity(spent, configure(), now)).toBe("error");
});

test("when every scope is spent, the one that resets first leads", () => {
  const windows = [
    { ...gemini!, usedPercent: 100 },
    { ...claudeAndGpt!, usedPercent: 100, resetsAt: new Date("2026-08-01T11:12:00Z") },
    ...weeklyGroups,
  ];

  expect(buildStatusText({ ...grouped, windows }, configure(), now)).toBe(
    "5h Claude and GPT 100% (1h 12m) · 5h Gemini $(circle-slash) 3h 12m",
  );
});

test("a spent scope beside a whole window of its kind is still shown as a percentage", () => {
  const windows = [...snapshot.windows, { ...scoped.windows[2]!, usedPercent: 100 }];

  expect(buildStatusText({ ...scoped, windows }, configure(), now)).toBe("7d Fable 100% (2d 5h)");
});

test("formats reset countdown boundaries", () => {
  expect(formatRemaining(new Date("2026-08-01T10:45:00Z"), now)).toBe("45m");
  expect(formatRemaining(new Date("2026-08-01T09:59:00Z"), now)).toBe("reset due");
  expect(formatRemaining(null, now)).toBeNull();
});

test("a retry states the moment it comes due, to the minute", () => {
  const moment = new Date("2026-08-01T10:00:45Z");

  expect(formatMoment(moment)).toBe(
    moment.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }),
  );
  expect(formatMoment(new Date("2026-08-01T10:00:01Z"))).toBe(
    formatMoment(new Date("2026-08-01T10:00:59Z")),
  );
});

test("a configured locale decides how a moment is written", () => {
  const moment = new Date("2026-08-01T18:56:00Z");
  const at = (locale: string): string => formatMoment(moment, locale);

  expect(at("en-US-u-hc-h23")).toBe(at("en-GB-u-hc-h23"));
  expect(at("en-US-u-hc-h23")).not.toBe(at("en-US-u-hc-h12"));
  expect(at("en-US-u-hc-h12")).toMatch(/(AM|PM)/);
  expect(at("en-US-u-hc-h23")).not.toMatch(/(AM|PM)/);
});

test("severity always uses the original used percentage", () => {
  expect(pickSeverity(snapshot, configure({ warningThreshold: 40 }), now)).toBe("warning");
  expect(pickSeverity(snapshot, configure(), now)).toBe("normal");
});

test("a window past its reset reads as empty, marked stale, and never colored", () => {
  const expired = new Date("2026-08-01T16:00:00Z");
  expect(buildStatusText(snapshot, configure(), expired)).toBe("~5h 0%");
  expect(buildStatusText(snapshot, configure({ displayMode: "full" }), expired)).toBe(
    "~5h 0% · 7d 41% (1d 23h)",
  );
  expect(pickSeverity(snapshot, configure({ warningThreshold: 10 }), expired)).toBe("warning");
  expect(pickSeverity(snapshot, configure({ warningThreshold: 50 }), expired)).toBe("normal");
});

const WEEK_MINUTES = 10_080;

function weekly(usedPercent: number, elapsedPercent: number): UsageSnapshot {
  const remaining = WEEK_MINUTES * (1 - elapsedPercent / 100);
  return {
    ...snapshot,
    windows: [
      { kind: "session", usedPercent: 22, resetsAt: new Date("2026-08-01T13:12:00Z") },
      { kind: "weekly", usedPercent, resetsAt: new Date(now.getTime() + remaining * 60_000) },
    ],
  };
}

test("a window still inside its own pace raises neither the warning nor the swap", () => {
  const paced = weekly(80, 90);
  const setting = configure({ warnWhen: "overPace" });

  expect(pickSeverity(paced, configure(), now)).toBe("warning");
  expect(buildStatusText(paced, configure(), now)).toBe("7d 80% (16h 48m)");
  expect(pickSeverity(paced, setting, now)).toBe("normal");
  expect(buildStatusText(paced, setting, now)).toBe("5h 22% (3h 12m)");
});

test("the same percentage reached far too early still warns and still takes the item", () => {
  const early = weekly(80, 50);
  const setting = configure({ warnWhen: "overPace" });

  expect(pickSeverity(early, setting, now)).toBe("warning");
  expect(buildStatusText(early, setting, now)).toBe("7d 80% (3d 12h)");
});

test("a nearly empty window is an error at any pace", () => {
  const spent = weekly(96, 99);
  const setting = configure({ warnWhen: "overPace" });

  expect(pickSeverity(spent, setting, now)).toBe("error");
  expect(buildStatusText(spent, setting, now)).toBe("7d 96% (1h 40m)");
});

test("a blocked account is an error however low the percentage is", () => {
  expect(pickSeverity({ ...snapshot, blocked: "Spend control reached" }, configure(), now)).toBe(
    "error",
  );
});

test("a plan slug reads as a name, and anything else is shown as given", () => {
  expect(formatPlan("plus")).toBe("Plus");
  expect(formatPlan("max_20x")).toBe("Max 20x");
  expect(formatPlan("self-serve")).toBe("Self Serve");
  expect(formatPlan("Team Plan")).toBe("Team Plan");
  expect(formatPlan("a\n\nb")).toBe("a\n\nb");
});
