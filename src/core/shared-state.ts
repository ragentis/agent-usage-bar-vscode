import {
  MAX_RETRY_WAIT_MS,
  resetSummary,
  soonestExpiries,
  type ProviderId,
  type ProviderView,
  type ResetExpiry,
  type SnapshotSource,
  type UsageSnapshot,
  type UsageWindow,
  type WindowKind,
} from "../usage";
import {
  isRecord,
  validLabel,
  validMessage,
  validMillis,
  validUsedPercent,
  validWindowMinutes,
} from "../validation";

/**
 * The version is part of the key so an incompatible shape is ignored instead of misread. Bump it
 * when a field is renamed or changes unit or meaning, not for an optional added field: each
 * version has its own lease, so a bump briefly duplicates reads.
 */
const KEY_PREFIX = "sharedUsage.v1.";

export interface SharedStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface SharedEntry {
  /** When the read was started, not when it answered: the lease every window measures against. */
  readAt: number;
  /**
   * When the result was written. Other windows compare against this, not the snapshot's age,
   * because a failure such as "not signed in" has no snapshot.
   */
  publishedAt: number;
  owner: string;
  retryAt: Date | null;
  /** Consecutive refusals so far, so a later window continues the back-off instead of restarting it. */
  refusals: number;
  view: ProviderView;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/**
 * Reject waits beyond this version's cap. A newer or malformed entry must not renew an unbounded
 * delay in every window.
 */
function retryMillis(value: unknown): number | null {
  const retryAt = validMillis(value);
  return retryAt !== null && retryAt <= Date.now() + MAX_RETRY_WAIT_MS ? retryAt : null;
}

function windowKind(value: unknown): WindowKind | null {
  return value === "session" || value === "weekly" ? value : null;
}

function snapshotSource(value: unknown): SnapshotSource | null {
  return value === "claude-account-api" ||
    value === "codex-app-server" ||
    value === "antigravity-hub"
    ? value
    : null;
}

function parseWindow(value: unknown): UsageWindow | null {
  if (!isRecord(value)) {
    return null;
  }
  const kind = windowKind(value.kind);
  const usedPercent = validUsedPercent(value.usedPercent);
  if (!kind || usedPercent === null) {
    return null;
  }
  const resetsAt = validMillis(value.resetsAt);
  return {
    kind,
    usedPercent,
    resetsAt: resetsAt === null ? null : new Date(resetsAt),
    windowMinutes: validWindowMinutes(value.windowMinutes),
    label: validLabel(value.label),
  };
}

function parseSnapshot(value: unknown): UsageSnapshot | null {
  if (!isRecord(value) || !Array.isArray(value.windows)) {
    return null;
  }
  const fetchedAt = validMillis(value.fetchedAt);
  const source = snapshotSource(value.source);
  if (fetchedAt === null || !source) {
    return null;
  }
  const windows = value.windows.map(parseWindow).filter((window) => window !== null);
  // A version before every expiry was listed stored only the soonest, without a count. It is taken
  // to cover every reset, as that version showed it, so a link is not offered past it.
  const expiries = Array.isArray(value.resetExpiries)
    ? value.resetExpiries.map(parseExpiry)
    : [parseExpiry({ at: value.creditsExpireAt, count: Math.max(1, count(value.resets)) })];
  const resets = count(value.resets);
  const legacy = validLabel(value.credits);
  // A version that wrote the reset count into `credits` wrote no `creditsBalance`. Where it also
  // stored the count, its wording of the resets is taken out, so the count is kept for the next
  // write and named once; without a count, the text is kept as it was shown.
  const credits =
    "creditsBalance" in value
      ? validLabel(value.creditsBalance)
      : resets > 0
        ? withoutResets(legacy)
        : legacy;
  return windows.length === 0
    ? null
    : {
        windows,
        plan: validLabel(value.plan),
        blocked: validLabel(value.blocked),
        credits,
        resetExpiries: soonestExpiries(expiries.filter((expiry) => expiry !== null)),
        resets,
        fetchedAt: new Date(fetchedAt),
        source,
        account: validLabel(value.account),
      };
}

/** Removes the resets as `resetSummary` words them from text an earlier version stored. */
function withoutResets(text: string | null): string | null {
  const kept = (text ?? "")
    .split(" · ")
    .filter((part) => !/^\d+ (reset credit|limit reset)s?$/.test(part));
  return kept.join(" · ") || null;
}

function parseExpiry(value: unknown): ResetExpiry | null {
  if (!isRecord(value)) {
    return null;
  }
  const at = validMillis(value.at);
  const resets = count(value.count);
  return at === null || resets === 0 ? null : { at: new Date(at), count: resets };
}

function parseEntry(value: unknown): SharedEntry | null {
  if (!isRecord(value)) {
    return null;
  }
  const readAt = validMillis(value.readAt);
  if (readAt === null) {
    return null;
  }
  const retryAt = retryMillis(value.retryAt);
  return {
    readAt,
    publishedAt: validMillis(value.publishedAt) ?? 0,
    owner: validLabel(value.owner) ?? "",
    retryAt: retryAt === null ? null : new Date(retryAt),
    refusals: count(value.refusals),
    view: {
      snapshot: parseSnapshot(value.snapshot),
      message: validMessage(value.message),
      verbatim: value.verbatim === true,
      absent: value.absent === true,
    },
  };
}

function serialize(entry: SharedEntry): Record<string, unknown> {
  const { snapshot } = entry.view;
  return {
    readAt: entry.readAt,
    publishedAt: entry.publishedAt,
    owner: entry.owner,
    retryAt: entry.retryAt?.getTime() ?? null,
    refusals: entry.refusals,
    message: entry.view.message,
    verbatim: entry.view.verbatim ?? false,
    absent: entry.view.absent ?? false,
    snapshot: snapshot && {
      windows: snapshot.windows.map((window) => ({
        kind: window.kind,
        usedPercent: window.usedPercent,
        resetsAt: window.resetsAt?.getTime() ?? null,
        windowMinutes: window.windowMinutes ?? null,
        label: window.label ?? null,
      })),
      plan: snapshot.plan,
      blocked: snapshot.blocked,
      creditsBalance: snapshot.credits,
      // Older versions show this text as it stands, so it still names the resets.
      credits:
        [snapshot.credits, resetSummary(snapshot.source, snapshot.resets ?? 0)]
          .filter((part) => part !== null)
          .join(" · ") || null,
      resetExpiries: (snapshot.resetExpiries ?? []).map(({ at, count: resets }) => ({
        at: at.getTime(),
        count: resets,
      })),
      // Still written for windows on a version that reads only the soonest.
      creditsExpireAt: snapshot.resetExpiries?.[0]?.at.getTime() ?? null,
      resets: snapshot.resets ?? 0,
      fetchedAt: snapshot.fetchedAt.getTime(),
      source: snapshot.source,
      account: snapshot.account ?? null,
    },
  };
}

/**
 * Global state transports readings and the lease between extension hosts. Stored values are fully
 * validated because another window may briefly run a different version; dates cross as epoch
 * milliseconds because `Date` does not survive storage.
 */
export class SharedUsageState {
  constructor(private readonly store: SharedStore) {}

  read(provider: ProviderId): SharedEntry | null {
    return parseEntry(this.store.get(`${KEY_PREFIX}${provider}`));
  }

  /** Stamped before the read rather than after, so a slow read still holds the other windows off. */
  claim(provider: ProviderId, owner: string): PromiseLike<void> {
    return this.write(provider, { readAt: Date.now(), owner });
  }

  publish(
    provider: ProviderId,
    update: { owner: string; view: ProviderView; retryAt: Date | null; refusals?: number },
  ): PromiseLike<void> {
    return this.write(provider, {
      publishedAt: Date.now(),
      ...update,
      refusals: update.refusals ?? 0,
    });
  }

  rewind(provider: ProviderId, readAt: number): PromiseLike<void> {
    return this.write(provider, { readAt });
  }

  /**
   * Writes preserve the rest of the entry. A missing entry starts with `readAt` now so simultaneous
   * windows do not all treat it as an ancient lease.
   */
  private write(provider: ProviderId, change: Partial<SharedEntry>): PromiseLike<void> {
    const entry: SharedEntry = {
      readAt: Date.now(),
      publishedAt: 0,
      owner: "",
      retryAt: null,
      refusals: 0,
      view: { snapshot: null, message: null },
      ...this.read(provider),
      ...change,
    };
    return this.store.update(`${KEY_PREFIX}${provider}`, serialize(entry));
  }
}
