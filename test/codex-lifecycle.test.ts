import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CodexAppServer, type CodexProcess } from "../src/providers/codex/codex-appserver";
import { isRecord } from "../src/validation";

/**
 * A controllable process covers framing, timeouts, and teardown races that a real Codex install
 * cannot reproduce deterministically.
 */

const RATE_LIMITS = {
  rateLimits: {
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1786215418 },
    secondary: null,
    planType: "plus",
  },
};

class FakeCodex implements CodexProcess {
  readonly written: string[] = [];
  killed = 0;
  drainedStderr = false;
  encoding: string | null = null;
  writeError: Error | null = null;
  private data: ((chunk: string) => void) | null = null;
  private readonly listeners = new Map<string, (error?: unknown) => void>();

  readonly stdin = {
    write: (chunk: string, callback?: (error?: Error | null) => void): void => {
      this.written.push(chunk);
      callback?.(this.writeError);
    },
  };

  readonly stdout = {
    setEncoding: (encoding: "utf8"): void => void (this.encoding = encoding),
    on: (_event: "data", listener: (chunk: string) => void): void => void (this.data = listener),
  };

  readonly stderr = { resume: (): void => void (this.drainedStderr = true) };

  on(event: "error" | "exit", listener: (error?: unknown) => void): void {
    this.listeners.set(event, listener);
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }

  kill(): void {
    this.killed += 1;
  }

  says(...chunks: string[]): void {
    for (const chunk of chunks) {
      this.data?.(chunk);
    }
  }

  fires(event: "error" | "exit", error?: unknown): void {
    this.listeners.get(event)?.(error);
  }

  get requests(): Record<string, unknown>[] {
    return this.written
      .map((line) => JSON.parse(line) as unknown)
      .filter((message) => isRecord(message));
  }

  answers(result: unknown, splitAt?: number): void {
    const frame = `${JSON.stringify({ jsonrpc: "2.0", id: this.requests.at(-1)?.id, result })}\n`;
    this.says(
      ...(splitAt === undefined ? [frame] : [frame.slice(0, splitAt), frame.slice(splitAt)]),
    );
  }
}

function harness(onPush: () => void = () => {}) {
  const spawned: FakeCodex[] = [];
  let launches = 0;
  let holdNext = false;
  let finishHeld: ((child: CodexProcess) => void) | null = null;
  const app = new CodexAppServer(onPush, () => {
    launches += 1;
    if (holdNext) {
      holdNext = false;
      return new Promise<CodexProcess>((resolve) => {
        finishHeld = resolve;
      });
    }
    const child = new FakeCodex();
    spawned.push(child);
    return Promise.resolve(child);
  });
  return {
    app,
    spawned,
    latest: (): FakeCodex => {
      const child = spawned.at(-1);
      if (!child) {
        throw new Error("nothing was launched");
      }
      return child;
    },
    attempts: (): number => launches,
    hold: (): void => void (holdNext = true),
    release: (child: CodexProcess): void => finishHeld?.(child),
  };
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

async function handshake(codex: FakeCodex): Promise<void> {
  await flush();
  codex.answers({});
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("a reply split across two chunks is read as the one message it is", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  expect(codex.encoding).toBe("utf8");
  expect(codex.drainedStderr).toBe(true);
  expect(codex.requests.map((request) => request.method)).toEqual([
    "initialize",
    "initialized",
    "account/rateLimits/read",
  ]);

  codex.answers(RATE_LIMITS, 40);

  await expect(reading).resolves.toMatchObject({ status: "ok" });
});

test("two messages arriving in one chunk are both read", async () => {
  const pushes: number[] = [];
  const world = harness(() => void pushes.push(1));
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  const push = JSON.stringify({ jsonrpc: "2.0", method: "account/rateLimits/updated" });
  const answer = JSON.stringify({ jsonrpc: "2.0", id: 2, result: RATE_LIMITS });
  codex.says(`${push}\n${answer}\n`);

  await expect(reading).resolves.toMatchObject({ status: "ok" });
  expect(pushes).toHaveLength(1);
});

test("an error the server names is what the item says", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  codex.says(`${JSON.stringify({ jsonrpc: "2.0", id: 2, error: { message: "Not signed in" } })}\n`);

  await expect(reading).resolves.toEqual({
    status: "unavailable",
    message: "Not signed in",
    verbatim: true,
  });
});

const SPEND = "account/rateLimitResetCredit/consume";
const ACCOUNT = "00000000-0000-4000-8000-000000000001";

/** Answers the account check a spend makes first, so the spend itself is the next request. */
async function accountChecked(
  codex: FakeCodex,
  reading: unknown = { ...RATE_LIMITS, accountId: ACCOUNT },
): Promise<void> {
  codex.answers(reading);
  await flush();
}

test("spending a reset credit asks Codex once, under a key of its own", async () => {
  const world = harness();
  const spending = world.app.consumeResetCredit(ACCOUNT);
  const codex = world.latest();
  await handshake(codex);
  await accountChecked(codex);
  codex.answers({ outcome: "reset" });
  await expect(spending).resolves.toBe("reset");

  const again = world.app.consumeResetCredit(ACCOUNT);
  await flush();
  await accountChecked(codex);
  codex.answers({ outcome: "nothingToReset" });
  await expect(again).resolves.toBe("nothingToReset");

  const spends = codex.requests.filter((request) => request.method === SPEND);
  const keys = spends.map((request) => isRecord(request.params) && request.params.idempotencyKey);
  expect(keys).toHaveLength(2);
  expect(keys.every((key) => typeof key === "string" && key.length > 0)).toBe(true);
  expect(new Set(keys).size).toBe(2);
});

test("a credit is spent only for the account the user was shown", async () => {
  const world = harness();
  const spending = world.app.consumeResetCredit(ACCOUNT);
  // Caught before the reply arrives, so the refusal is never an unhandled rejection.
  const refused = spending.catch((error: unknown) => error);
  const codex = world.latest();
  await handshake(codex);
  await accountChecked(codex, { ...RATE_LIMITS, accountId: "another-account" });

  expect(await refused).toMatchObject({
    message: "The Codex account changed. No reset credit was spent.",
  });
  expect(codex.requests.map((request) => request.method)).not.toContain(SPEND);
});

test("an account Codex did not name is never spent for", async () => {
  const world = harness();

  await expect(world.app.consumeResetCredit(null)).rejects.toThrow(
    "Codex did not name the account, so no reset credit was spent.",
  );
  expect(world.attempts()).toBe(0);

  const spending = world.app.consumeResetCredit(ACCOUNT);
  const refused = spending.catch((error: unknown) => error);
  const codex = world.latest();
  await handshake(codex);
  // A reply that names no account cannot be matched to the one the user was shown.
  await accountChecked(codex, RATE_LIMITS);

  expect(await refused).toMatchObject({
    message: "The Codex account changed. No reset credit was spent.",
  });
  expect(codex.requests.map((request) => request.method)).not.toContain(SPEND);
});

test("an answer that names no known outcome is not taken for a reset", async () => {
  const world = harness();
  const spending = world.app.consumeResetCredit(ACCOUNT);
  const codex = world.latest();
  await handshake(codex);
  await accountChecked(codex);
  codex.answers({ outcome: "somethingNew" });

  await expect(spending).rejects.toThrow("Codex did not say whether the reset went through.");
  expect(codex.killed).toBe(1);
});

test("a refused reset says what Codex said", async () => {
  const world = harness();
  const spending = world.app.consumeResetCredit(ACCOUNT);
  const codex = world.latest();
  await handshake(codex);
  await accountChecked(codex);
  const id = codex.requests.at(-1)?.id;
  codex.says(`${JSON.stringify({ jsonrpc: "2.0", id, error: { message: "Not signed in" } })}\n`);

  await expect(spending).rejects.toThrow("Not signed in");
});

test("a server that answers with an error is replaced before the next read", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  codex.says(
    `${JSON.stringify({ jsonrpc: "2.0", id: 2, error: { message: "failed to fetch codex rate limits" } })}\n`,
  );
  await expect(reading).resolves.toMatchObject({ status: "unavailable" });
  expect(codex.killed).toBe(1);

  const second = world.app.readUsage();
  await handshake(world.latest());
  world.latest().answers(RATE_LIMITS);

  await expect(second).resolves.toMatchObject({ status: "ok" });
  expect(world.spawned).toHaveLength(2);
});

test("an error of this extension's own making is not marked as the server's", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  codex.says(`${JSON.stringify({ jsonrpc: "2.0", id: 2, error: { message: "   " } })}\n`);

  await expect(reading).resolves.toEqual({
    status: "unavailable",
    message: "The Codex app server returned an error.",
    verbatim: false,
  });
});

test("a server that stops answering is dropped, and the next read starts a fresh one", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  await vi.advanceTimersByTimeAsync(60_000);
  await expect(reading).resolves.toMatchObject({ status: "unavailable" });
  expect(codex.killed).toBe(1);

  const second = world.app.readUsage();
  await handshake(world.latest());
  world.latest().answers(RATE_LIMITS);

  await expect(second).resolves.toMatchObject({ status: "ok" });
  expect(world.spawned).toHaveLength(2);
});

test("a signed-out server is replaced, so a later sign-in is seen without a reload", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  codex.answers({ rateLimits: { primary: null, secondary: null } });
  await expect(reading).resolves.toMatchObject({ status: "unavailable" });
  expect(codex.killed).toBe(1);

  const second = world.app.readUsage();
  await handshake(world.latest());
  world.latest().answers(RATE_LIMITS);

  await expect(second).resolves.toMatchObject({ status: "ok" });
  expect(world.spawned).toHaveLength(2);
});

test("a process that exits mid-request answers it rather than leaving it hanging", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  codex.fires("exit");

  await expect(reading).resolves.toMatchObject({ status: "unavailable" });
});

const NO_SUCH_PROGRAM = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });

test("a start that finds no Codex program says the agent may be absent", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  await flush();

  world.latest().fires("error", NO_SUCH_PROGRAM);

  await expect(reading).resolves.toEqual({
    status: "unavailable",
    message: "The Codex CLI could not be started. Check that Codex is installed.",
    verbatim: false,
    absent: true,
  });
});

test("the remedy for a missing program is the window's, since a remote window cannot see a remote Codex", async () => {
  const spawned: FakeCodex[] = [];
  const app = new CodexAppServer(
    () => {},
    () => {
      const child = new FakeCodex();
      spawned.push(child);
      return Promise.resolve(child);
    },
    "A remote window looks for Codex on the local machine, not on the remote host.",
  );
  const reading = app.readUsage();
  await flush();

  spawned[0]?.fires("error", NO_SUCH_PROGRAM);

  await expect(reading).resolves.toMatchObject({
    message:
      "The Codex CLI could not be started. A remote window looks for Codex on the local machine, not on the remote host.",
    absent: true,
  });
});

test("a program that is there but will not start is not taken for a missing one", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  await flush();

  world.latest().fires("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));

  await expect(reading).resolves.toEqual({
    status: "unavailable",
    message: "The Codex CLI could not be started. Check that Codex is installed.",
    verbatim: false,
  });
});

test("a stream that never breaks into messages is dropped rather than held", async () => {
  const world = harness();
  const reading = world.app.readUsage();
  const codex = world.latest();
  await handshake(codex);

  codex.says("x".repeat(5 * 1024 * 1024));

  await expect(reading).resolves.toMatchObject({ status: "unavailable" });
  expect(codex.killed).toBe(1);
});

test("a provider stopped part way through starting leaves nothing running behind it", async () => {
  const world = harness();
  world.hold();
  const reading = world.app.readUsage();
  await flush();

  world.app.stop();
  const orphan = new FakeCodex();
  world.release(orphan);

  await expect(reading).resolves.toMatchObject({ status: "unavailable" });
  expect(orphan.killed).toBe(1);
});

test("being stopped is not failing to start, and does not cost the respawn cooldown", async () => {
  const world = harness();
  world.hold();
  const reading = world.app.readUsage();
  await flush();
  world.app.stop();
  world.release(new FakeCodex());
  await reading;

  const second = world.app.readUsage();
  await handshake(world.latest());
  world.latest().answers(RATE_LIMITS);

  await expect(second).resolves.toMatchObject({ status: "ok" });
  expect(world.attempts()).toBe(2);
});

test("a machine with no Codex is not asked again on every read", async () => {
  let attempts = 0;
  const app = new CodexAppServer(
    () => {},
    () => {
      attempts += 1;
      return Promise.reject(new Error("spawn ENOENT"));
    },
  );

  await expect(app.readUsage()).resolves.toMatchObject({ status: "unavailable" });
  await expect(app.readUsage()).resolves.toMatchObject({ status: "unavailable" });
  expect(attempts).toBe(1);

  await vi.advanceTimersByTimeAsync(60_000);
  await expect(app.readUsage()).resolves.toMatchObject({ status: "unavailable" });
  expect(attempts).toBe(2);
});

test("a disposed server rules out every later read", async () => {
  const world = harness();
  world.app.dispose();

  await expect(world.app.readUsage()).resolves.toMatchObject({ status: "unavailable" });
  expect(world.attempts()).toBe(0);
});
