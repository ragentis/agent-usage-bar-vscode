import { expect, test } from "vitest";
import { SharedUsageState, type SharedEntry, type SharedStore } from "../src/core/shared-state";
import { MAX_RETRY_WAIT_MS, type UsageSnapshot } from "../src/usage";

/**
 * The fake store round-trips JSON so dates cross the same boundary as real global state.
 */
function memento(seed: Record<string, unknown> = {}): SharedStore {
  const store = new Map(Object.entries(seed));
  return {
    get: (key) => store.get(key),
    update: (key, value) => {
      store.set(key, JSON.parse(JSON.stringify(value)) as unknown);
      return Promise.resolve();
    },
  };
}

const snapshot: UsageSnapshot = {
  windows: [
    {
      kind: "session",
      usedPercent: 12.4,
      resetsAt: new Date("2026-08-01T13:12:00Z"),
      windowMinutes: 300,
      label: null,
    },
    { kind: "weekly", usedPercent: 41, resetsAt: null, windowMinutes: null, label: null },
    { kind: "weekly", usedPercent: 62, resetsAt: null, windowMinutes: null, label: "Fable" },
  ],
  plan: "plus",
  blocked: null,
  credits: "48% of extra usage",
  resetExpiries: [
    { at: new Date("2026-08-12T17:31:56Z"), count: 2 },
    { at: new Date("2026-09-01T00:00:00Z"), count: 1 },
  ],
  resets: 3,
  fetchedAt: new Date("2026-08-01T10:00:00Z"),
  source: "claude-account-api",
  account: null,
};

test("a published reading survives the round trip through storage", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot, message: null },
    retryAt: null,
  });

  const entry = shared.read("claude");
  expect(entry?.owner).toBe("abc");
  expect(entry?.view.snapshot).toEqual(snapshot);
  expect(entry?.view.snapshot?.fetchedAt).toBeInstanceOf(Date);
});

test("the account a reading names survives storage, for a later window's log fallback", async () => {
  const shared = new SharedUsageState(memento());
  const account = "00000000-0000-4000-8000-000000000001";
  await shared.publish("codex", {
    owner: "abc",
    view: { snapshot: { ...snapshot, source: "codex-app-server", account }, message: null },
    retryAt: null,
  });
  expect(shared.read("codex")?.view.snapshot?.account).toBe(account);
});

test("an Antigravity reading keeps its source and its group names across storage", async () => {
  const grouped: UsageSnapshot = {
    ...snapshot,
    windows: [
      {
        kind: "session",
        usedPercent: 10,
        resetsAt: new Date("2026-10-01T05:31:55Z"),
        windowMinutes: 300,
        label: "Claude and GPT",
      },
      {
        kind: "weekly",
        usedPercent: 25,
        resetsAt: new Date("2026-10-05T23:57:28Z"),
        windowMinutes: 10_080,
        label: "Gemini",
      },
    ],
    credits: null,
    resetExpiries: [],
    source: "antigravity-hub",
  };
  const shared = new SharedUsageState(memento());
  await shared.publish("antigravity", {
    owner: "abc",
    view: { snapshot: grouped, message: null },
    retryAt: null,
  });

  expect(shared.read("antigravity")?.view.snapshot).toEqual(grouped);
  expect(shared.read("claude")).toBeNull();
});

test("an agent found to be absent is absent in every window", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("codex", {
    owner: "abc",
    view: { snapshot: null, message: "The Codex CLI could not be started.", absent: true },
    retryAt: null,
  });

  expect(shared.read("codex")?.view.absent).toBe(true);

  await shared.publish("codex", {
    owner: "abc",
    view: { snapshot: null, message: "Codex reported no usage windows." },
    retryAt: null,
  });

  expect(shared.read("codex")?.view.absent).toBe(false);
});

test("a claim stamps the lease without discarding the reading it already holds", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("codex", { owner: "abc", view: { snapshot, message: null }, retryAt: null });
  await shared.claim("codex", "xyz");

  const entry = shared.read("codex");
  expect(entry?.owner).toBe("xyz");
  expect(entry?.view.snapshot).toEqual(snapshot);
  expect(Date.now() - (entry?.readAt ?? 0)).toBeLessThan(1_000);
});

test("publishing keeps the lease the claim stamped, so a slow read holds others off", async () => {
  const shared = new SharedUsageState(memento());
  await shared.claim("claude", "abc");
  const claimed = shared.read("claude")?.readAt;
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot, message: null },
    retryAt: null,
  });

  expect(shared.read("claude")?.readAt).toBe(claimed);
});

test("a result with no reading in it is still news the other windows must hear", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot, message: null },
    retryAt: null,
  });
  const first = shared.read("claude")?.publishedAt ?? 0;
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot: null, message: "No Claude Code sign-in was found" },
    retryAt: null,
  });

  const entry = shared.read("claude");
  expect(entry?.view.snapshot).toBeNull();
  expect(entry?.view.message).toBe("No Claude Code sign-in was found");
  expect(entry?.publishedAt).toBeGreaterThanOrEqual(first);
});

test("a claim is not a publication, so it never counts as something to adopt", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot, message: null },
    retryAt: null,
  });
  const published = shared.read("claude")?.publishedAt;
  await shared.claim("claude", "xyz");

  expect(shared.read("claude")?.publishedAt).toBe(published);
});

test("a rate-limit wait crosses to the other windows", async () => {
  const shared = new SharedUsageState(memento());
  const retryAt = new Date(Date.now() + 30_000);
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot: null, message: "no" },
    retryAt,
  });

  expect(shared.read("claude")?.retryAt).toEqual(retryAt);
});

test("the refusal count crosses with the wait and is dropped by a publication without one", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("claude", {
    owner: "abc",
    view: { snapshot: null, message: "rate limited" },
    retryAt: new Date(Date.now() + 60_000),
    refusals: 3,
  });
  expect(shared.read("claude")?.refusals).toBe(3);

  await shared.claim("claude", "xyz");
  expect(shared.read("claude")?.refusals).toBe(3);

  await shared.publish("claude", {
    owner: "xyz",
    view: { snapshot, message: null },
    retryAt: null,
  });
  expect(shared.read("claude")?.refusals).toBe(0);
});

test("nothing a window of another version wrote is taken on trust", () => {
  expect(new SharedUsageState(memento({ "sharedUsage.v1.claude": 42 })).read("claude")).toBeNull();
  expect(
    new SharedUsageState(memento({ "sharedUsage.v1.claude": { owner: "abc" } })).read("claude"),
  ).toBeNull();
  const partial = new SharedUsageState(
    memento({ "sharedUsage.v1.claude": { readAt: 1, snapshot: { windows: "nope" } } }),
  ).read("claude");
  expect(partial?.readAt).toBe(1);
  expect(partial?.view.snapshot).toBeNull();
});

test("a wait reaching past anything this version would sit out is dropped, not honoured", () => {
  const readAt = Date.now();
  const entry = (retryAt: number): SharedEntry | null =>
    new SharedUsageState(memento({ "sharedUsage.v1.claude": { readAt, retryAt } })).read("claude");

  expect(entry(readAt + MAX_RETRY_WAIT_MS + 60_000)?.retryAt).toBeNull();
  expect(entry(readAt + MAX_RETRY_WAIT_MS + 60_000)?.readAt).toBe(readAt);
  expect(entry(readAt + 30_000)?.retryAt).toEqual(new Date(readAt + 30_000));
});

test("a window on the other version of the shape is not read at all", () => {
  const stored = { "sharedUsage.v2.claude": { readAt: Date.now(), owner: "abc" } };
  expect(new SharedUsageState(memento(stored)).read("claude")).toBeNull();
});

/**
 * This hand-written `v1` shape must fail when the wire format changes. Restore compatibility or bump
 * the key prefix instead of updating the fixture to make the test pass.
 */
test("a v1 entry written by another window reads back as the reading it names", () => {
  const stored = {
    "sharedUsage.v1.claude": {
      readAt: 1_754_000_000_000,
      publishedAt: 1_754_000_001_000,
      owner: "window-b",
      retryAt: null,
      message: null,
      snapshot: {
        windows: [
          { kind: "session", usedPercent: 12.5, resetsAt: 1_754_000_600_000, windowMinutes: 300 },
          { kind: "weekly", usedPercent: 41, resetsAt: 1_754_600_000_000, windowMinutes: null },
          {
            kind: "weekly",
            usedPercent: 62,
            resetsAt: 1_754_600_000_000,
            windowMinutes: null,
            label: "Fable",
          },
        ],
        plan: "pro",
        blocked: null,
        credits: "3 reset credits",
        fetchedAt: 1_754_000_000_500,
        source: "claude-account-api",
      },
    },
  };

  const entry = new SharedUsageState(memento(stored)).read("claude");

  expect(entry).toEqual({
    readAt: 1_754_000_000_000,
    publishedAt: 1_754_000_001_000,
    owner: "window-b",
    retryAt: null,
    // An entry written before the back-off counted refusals starts the count from nothing.
    refusals: 0,
    view: {
      message: null,
      verbatim: false,
      // An entry written before absent agents gave up their item says nothing, so it keeps it.
      absent: false,
      snapshot: {
        windows: [
          {
            kind: "session",
            usedPercent: 12.5,
            resetsAt: new Date(1_754_000_600_000),
            windowMinutes: 300,
            // An entry written before scopes existed carries no label, and reads back without one.
            label: null,
          },
          {
            kind: "weekly",
            usedPercent: 41,
            resetsAt: new Date(1_754_600_000_000),
            windowMinutes: null,
            label: null,
          },
          {
            kind: "weekly",
            usedPercent: 62,
            resetsAt: new Date(1_754_600_000_000),
            windowMinutes: null,
            label: "Fable",
          },
        ],
        plan: "pro",
        blocked: null,
        credits: "3 reset credits",
        resetExpiries: [],
        // An entry written before resets were counted offers none to spend until the next reading.
        resets: 0,
        fetchedAt: new Date(1_754_000_000_500),
        source: "claude-account-api",
        // An entry written before readings named their account reads back without one.
        account: null,
      },
    },
  });
});

test("an entry from a version that kept only the soonest expiry reads back with that one time", () => {
  const entry = (stored: Record<string, unknown>) =>
    new SharedUsageState(
      memento({
        "sharedUsage.v1.claude": {
          readAt: 1_754_000_000_000,
          snapshot: {
            windows: [{ kind: "session", usedPercent: 10, resetsAt: null }],
            fetchedAt: 1_754_000_000_500,
            source: "claude-account-api",
            ...stored,
          },
        },
      }),
    ).read("claude")?.view.snapshot?.resetExpiries;

  // It did not say how many lapse then, so the date is taken to cover them all, as it was shown.
  expect(entry({ creditsExpireAt: 1_754_600_000_000 })).toEqual([
    { at: new Date(1_754_600_000_000), count: 1 },
  ]);
  expect(entry({ creditsExpireAt: 1_754_600_000_000, resets: 2 })).toEqual([
    { at: new Date(1_754_600_000_000), count: 2 },
  ]);
  expect(entry({ creditsExpireAt: null })).toEqual([]);
  // The list wins where both are stored, and an entry without a time or a count is dropped from it.
  expect(
    entry({
      resetExpiries: [
        { at: 1_754_700_000_000, count: 2 },
        { at: "soon", count: 1 },
        { at: 1_754_650_000_000, count: 0 },
        { at: 1_754_600_000_000, count: 1 },
      ],
      creditsExpireAt: 1,
    }),
  ).toEqual([
    { at: new Date(1_754_600_000_000), count: 1 },
    { at: new Date(1_754_700_000_000), count: 2 },
  ]);
});

test("an entry whose text already names the resets keeps its count and names them once", async () => {
  const stored = (credits: string, resets?: number) => ({
    "sharedUsage.v1.codex": {
      readAt: 1_754_000_000_000,
      snapshot: {
        windows: [{ kind: "session", usedPercent: 10, resetsAt: null }],
        credits,
        ...(resets === undefined ? {} : { resets }),
        fetchedAt: 1_754_000_000_500,
        source: "codex-app-server",
      },
    },
  });
  const shared = new SharedUsageState(memento(stored("12.50 · 2 reset credits", 2)));

  expect(shared.read("codex")?.view.snapshot).toMatchObject({ credits: "12.50", resets: 2 });
  // A claim writes the reading back, and the count survives it for every window.
  await shared.claim("codex", "window-b");
  expect(shared.read("codex")?.view.snapshot).toMatchObject({ credits: "12.50", resets: 2 });

  // Without a count, the text is the only record of the resets, so it is kept as it was shown.
  const uncounted = new SharedUsageState(memento(stored("3 reset credits"))).read("codex");
  expect(uncounted?.view.snapshot).toMatchObject({ credits: "3 reset credits", resets: 0 });
});

test("a balance and the reset count travel apart, and a count of none adds nothing", async () => {
  const shared = new SharedUsageState(memento());
  await shared.publish("codex", {
    owner: "abc",
    view: {
      snapshot: { ...snapshot, source: "codex-app-server", credits: null, resets: 2 },
      message: null,
    },
    retryAt: null,
  });
  expect(shared.read("codex")?.view.snapshot).toMatchObject({ credits: null, resets: 2 });

  await shared.publish("codex", {
    owner: "abc",
    view: { snapshot: { ...snapshot, credits: "12.50", resets: 0 }, message: null },
    retryAt: null,
  });
  expect(shared.read("codex")?.view.snapshot).toMatchObject({ credits: "12.50", resets: 0 });
});

test("what this window publishes is the shape v1 names", async () => {
  const store = new Map<string, unknown>();
  const shared = new SharedUsageState({
    get: (key) => store.get(key),
    update: (key, value) => {
      store.set(key, JSON.parse(JSON.stringify(value)) as unknown);
      return Promise.resolve();
    },
  });

  await shared.publish("claude", {
    owner: "window-a",
    view: {
      snapshot: {
        windows: [
          {
            kind: "session",
            usedPercent: 12.5,
            resetsAt: new Date(1_754_000_600_000),
            windowMinutes: 300,
          },
          {
            kind: "weekly",
            usedPercent: 62,
            resetsAt: new Date(1_754_600_000_000),
            windowMinutes: null,
            label: "Fable",
          },
        ],
        plan: "pro",
        blocked: null,
        credits: "48% of extra usage",
        resetExpiries: [{ at: new Date(1_754_600_000_000), count: 1 }],
        resets: 1,
        fetchedAt: new Date(1_754_000_000_500),
        source: "claude-account-api",
      },
      message: null,
    },
    retryAt: null,
  });

  expect(store.get("sharedUsage.v1.claude")).toMatchObject({
    owner: "window-a",
    retryAt: null,
    message: null,
    snapshot: {
      windows: [
        {
          kind: "session",
          usedPercent: 12.5,
          resetsAt: 1_754_000_600_000,
          windowMinutes: 300,
          label: null,
        },
        {
          kind: "weekly",
          usedPercent: 62,
          resetsAt: 1_754_600_000_000,
          windowMinutes: null,
          label: "Fable",
        },
      ],
      plan: "pro",
      blocked: null,
      creditsBalance: "48% of extra usage",
      // Older versions show this text as it stands, so it still names the resets.
      credits: "48% of extra usage · 1 limit reset",
      resetExpiries: [{ at: 1_754_600_000_000, count: 1 }],
      resets: 1,
      // Older versions read only the soonest, from the field they know.
      creditsExpireAt: 1_754_600_000_000,
      fetchedAt: 1_754_000_000_500,
      source: "claude-account-api",
    },
  });
});

test.each(["claude-status-line", "claude-usage-cache"] as const)(
  "a %s reading is each window's own and is never taken from storage",
  async (source) => {
    const shared = new SharedUsageState(memento());
    await shared.publish("claude", {
      owner: "abc",
      view: { snapshot: { ...snapshot, source }, message: "Rate limited by the usage service." },
      retryAt: null,
    });
    expect(shared.read("claude")?.view.snapshot).toBeNull();
  },
);
