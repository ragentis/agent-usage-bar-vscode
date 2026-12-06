import type { DailyTotals } from "../history/history";
import { formatMoment } from "../ui/formatting";
import {
  cappedRetryAt,
  mergeView,
  shownSnapshot,
  type ProviderId,
  type ProviderResult,
  type ProviderView,
  type UsageSnapshot,
} from "../usage";
import {
  configurationEffect,
  fallbackChanged,
  providerEnabled,
  type ExtensionConfiguration,
} from "./configuration";
import type { ReadCoordinator } from "./read-coordinator";
import type { SharedEntry } from "./shared-state";

const TICK_INTERVAL_MS = 5_000;
/** How long an unused provider process is kept before it is stopped; see `stopIfIdle`. */
const IDLE_STOP_MS = 10 * 60_000;
const HOLD_JITTER_MS = 2_000;
/**
 * A refusal that states no wait is retried after a minute, then after twice the previous wait. The
 * limit is shared with other clients, so retrying every minute could keep it exceeded.
 */
const REFUSAL_BASE_WAIT_MS = 60_000;
const REFUSAL_MAX_WAIT_MS = 15 * 60_000;

export interface ProviderDisplay {
  render(
    view: ProviderView,
    configuration: ExtensionConfiguration,
    history: DailyTotals | null,
  ): void;
  loading(configuration: ExtensionConfiguration): void;
  hide(): void;
  dispose(): void;
}

export interface ProviderWatcher {
  start(onChange: () => void): void;
  stop(): void;
  dispose(): void;
}

/**
 * A reading the agent left on disk, shown only while the live read fails. Every window reads it for
 * itself, so it never enters shared state and needs no request.
 */
export interface FallbackPort {
  /**
   * The reading on disk now under these settings, or null. `live` is the last live reading held,
   * which names the account a reading from disk must belong to.
   */
  read: (
    configuration: ExtensionConfiguration,
    live: UsageSnapshot | null,
  ) => Promise<UsageSnapshot | null>;
  /** Reports that the reading on disk may have changed. */
  watcher: ProviderWatcher;
}

export interface ProviderPort {
  id: ProviderId;
  display: ProviderDisplay;
  read: () => Promise<ProviderResult>;
  watcher: ProviderWatcher;
  fallback?: FallbackPort;
  stop?: () => void;
  dispose?: () => void;
}

interface Hold {
  until: Date;
  /**
   * Input deadline before this window reapplies the cap. Equality prevents an adopted deadline
   * from being capped again on every tick, which would keep moving the retry forward.
   */
  statedAt: number;
  timer: NodeJS.Timeout;
}

interface ProviderState {
  view: ProviderView | null;
  hold: Hold | null;
  inFlight: Promise<ProviderResult> | null;
  /** The local read under way, until its result is published or its lease handed back. */
  settling: Promise<void> | null;
  /** Last local read; used only for process idling, not refresh coordination. */
  usedAt: number | null;
  adoptedAt: number;
  /** Scanned on its own schedule, so it is stored separately from the reading. */
  history: DailyTotals | null;
  /** The last reading taken from disk; `paint` decides whether it is shown. */
  fromDisk: UsageSnapshot | null;
  /** Counts disk reads, so one that finishes after a newer read or a settings change is dropped. */
  diskTurn: number;
}

interface Provider extends ProviderPort {
  readonly state: ProviderState;
}

export class UsageBar {
  private readonly providers: Provider[];
  private configuration: ExtensionConfiguration;
  private disposed = false;
  private tickTimer: NodeJS.Timeout | null = null;

  constructor(
    ports: readonly ProviderPort[],
    private readonly reads: ReadCoordinator,
    private readonly readConfiguration: () => ExtensionConfiguration,
    private readonly onActivity: (provider: ProviderId) => void = () => {},
  ) {
    this.providers = ports.map((port) => ({
      ...port,
      state: {
        view: null,
        hold: null,
        inFlight: null,
        settling: null,
        usedAt: null,
        adoptedAt: 0,
        history: null,
        fromDisk: null,
        diskTurn: 0,
      },
    }));
    this.configuration = readConfiguration();
  }

  get settings(): ExtensionConfiguration {
    return this.configuration;
  }

  start(): void {
    this.applyConfiguration();
    this.tickTimer = setInterval(() => this.tick(), TICK_INTERVAL_MS);
    void this.refresh({ showLoading: true });
  }

  dispose(): void {
    // Mark disposal first so results caused by teardown are not published as provider failures.
    this.disposed = true;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const provider of this.providers) {
      this.releaseHold(provider);
      provider.watcher.dispose();
      provider.fallback?.watcher.dispose();
      provider.display.dispose();
      provider.dispose?.();
    }
  }

  async refresh(
    /**
     * `fresh` starts a read after any local read already under way has published, rather than
     * taking its answer, so a result from before a change on the account cannot follow it.
     */
    options: { only?: ProviderId; showLoading?: boolean; force?: boolean; fresh?: boolean } = {},
  ): Promise<void> {
    if (this.disposed) {
      return;
    }
    const targets = this.providers.filter(
      (provider) => !options.only || provider.id === options.only,
    );
    if (options.showLoading) {
      for (const provider of targets) {
        if (this.enabled(provider) && !this.hidden(provider)) {
          provider.display.loading(this.configuration);
        }
      }
    }
    await Promise.all(
      targets.map((provider) =>
        this.refreshProvider(provider, options.force ?? false, options.fresh ?? false),
      ),
    );
  }

  /** Whether an enabled provider's item is hidden because its agent is not on this machine. */
  isHidden(provider: ProviderId): boolean {
    const target = this.providers.find((candidate) => candidate.id === provider);
    return target !== undefined && this.hidden(target);
  }

  setHistory(provider: ProviderId, history: DailyTotals | null): void {
    const target = this.providers.find((candidate) => candidate.id === provider);
    if (!target || target.state.history === history) {
      return;
    }
    target.state.history = history;
    if (target.state.view && this.enabled(target)) {
      this.paint(target);
    }
  }

  handleConfigurationChange(): void {
    const previous = this.configuration;
    this.configuration = this.readConfiguration();
    const effect = configurationEffect(previous, this.configuration);
    const disk = fallbackChanged(previous, this.configuration);
    if (effect === "refresh" || disk) {
      this.applyConfiguration();
    }
    if (disk) {
      this.reloadDisk();
    }
    switch (effect) {
      case "refresh":
        void this.refresh();
        break;
      case "redraw":
        this.redraw();
        break;
    }
  }

  private enabled(provider: Provider): boolean {
    return providerEnabled(this.configuration, provider.id);
  }

  private async refreshProvider(provider: Provider, force: boolean, fresh = false): Promise<void> {
    if (fresh) {
      // A claim taken first would make that earlier publication look newer than this read.
      await provider.state.settling?.catch(() => undefined);
    }
    if (!this.enabled(provider)) {
      this.forget(provider);
      return;
    }
    const shared = this.adopt(provider);
    if (this.holdOff(provider)) {
      return;
    }
    if (!force && this.reads.tooSoon(shared)) {
      return;
    }
    if (force) {
      await this.reads.take(provider.id);
    } else if (!(await this.reads.wins(provider.id))) {
      // A lost claim is not local provider use and must not extend the process idle timeout.
      return;
    }
    provider.state.usedAt = Date.now();
    const settling = this.read(provider).catch(async () => {
      // Release the lease so other windows need not wait after a local read throws.
      await this.reads.abandon(provider.id);
    });
    provider.state.settling = settling;
    try {
      await settling;
    } finally {
      if (provider.state.settling === settling) {
        provider.state.settling = null;
      }
    }
  }

  private async read(provider: Provider): Promise<void> {
    const result = await this.fetchOnce(provider);
    if (this.disposed) {
      // Teardown can cause the read to fail; do not publish that local shutdown as provider state.
      return;
    }
    // The provider may have been switched off while the read was running.
    if (!this.enabled(provider)) {
      this.forget(provider);
      await this.reads.abandon(provider.id);
      return;
    }
    const refused = result.status === "unavailable" && result.rateLimited === true;
    const refusals = refused ? (this.reads.latest(provider.id)?.refusals ?? 0) + 1 : 0;
    const retryAt =
      result.status === "ok"
        ? undefined
        : (result.retryAt ?? (refused ? refusalRetryAt(refusals) : undefined));
    if (retryAt) {
      this.hold(provider, retryAt);
    } else {
      this.releaseHold(provider);
    }
    const view = nextView(provider.state.view, result);
    provider.state.view = view;
    this.paint(provider);
    this.paintDependents(provider);
    await this.reads.publish(provider.id, view, retryAt ?? null, refusals);
    // After the hold and the publication, so a slow disk cannot delay either.
    await this.readDisk(provider);
  }

  /**
   * A provider retry deadline applies even to manual refresh and schedules its own read, avoiding a
   * full refresh interval after a short refusal.
   */
  private hold(provider: Provider, stated: Date): void {
    clearTimeout(provider.state.hold?.timer);
    // Cap adopted waits as well as local responses because another window may run a different version.
    const until = cappedRetryAt(stated);
    const timer = setTimeout(
      () => {
        this.releaseHold(provider);
        void this.refresh({ only: provider.id });
      },
      // Jitter prevents all windows from retrying at the same shared deadline.
      Math.max(0, until.getTime() - Date.now()) + Math.random() * HOLD_JITTER_MS,
    );
    provider.state.hold = { until, statedAt: stated.getTime(), timer };
  }

  private releaseHold(provider: Provider): void {
    if (provider.state.hold) {
      clearTimeout(provider.state.hold.timer);
      provider.state.hold = null;
    }
  }

  private holdOff(provider: Provider): boolean {
    const { hold } = provider.state;
    if (!hold) {
      return false;
    }
    if (hold.until.getTime() <= Date.now()) {
      this.releaseHold(provider);
      return false;
    }
    this.paint(provider);
    return true;
  }

  /**
   * Publication time changes for failures too, so a window that is still loading adopts a
   * no-sign-in result. `mergeView` preserves the last good reading.
   */
  private adopt(provider: Provider): SharedEntry | null {
    const shared = this.reads.latest(provider.id);
    if (!shared) {
      return null;
    }
    const news = shared.publishedAt > provider.state.adoptedAt;
    if (shared.retryAt && shared.retryAt.getTime() > Date.now()) {
      // Provider credentials and rate limits are shared across windows.
      if (provider.state.hold?.statedAt !== shared.retryAt.getTime()) {
        this.hold(provider, shared.retryAt);
      }
    } else if (news) {
      // A newer publication without a retry deadline proves that a read completed after the hold.
      this.releaseHold(provider);
    }
    if (news) {
      provider.state.adoptedAt = shared.publishedAt;
      provider.state.view = mergeView(provider.state.view, shared.view);
      this.paint(provider);
      this.paintDependents(provider);
      // A window joining during a failure reads the disk itself, without a request.
      void this.readDisk(provider);
    }
    return shared;
  }

  private tick(): void {
    for (const provider of this.providers) {
      if (this.enabled(provider)) {
        const shared = this.adopt(provider);
        if (this.reads.overdue(shared, this.configuration.refreshIntervalSeconds)) {
          void this.refresh({ only: provider.id });
        }
        if (provider.state.view) {
          this.paint(provider);
        }
      }
      this.stopIfIdle(provider);
    }
  }

  private stopIfIdle(provider: Provider): void {
    const { usedAt } = provider.state;
    if (provider.stop && usedAt !== null && Date.now() - usedAt > IDLE_STOP_MS) {
      provider.state.usedAt = null;
      provider.stop();
    }
  }

  /**
   * Rate-limit text is overlaid at render time so it disappears with the hold. The absolute retry
   * time remains stable across redraws.
   */
  private paint(provider: Provider): void {
    if (this.hidden(provider)) {
      provider.display.hide();
      return;
    }
    const view = this.withDisk(provider, provider.state.view ?? { snapshot: null, message: null });
    const { hold } = provider.state;
    const held = hold && hold.until.getTime() > Date.now();
    provider.display.render(
      held
        ? {
            ...view,
            // Keep one sentence so the tooltip does not interpret the retry time as user advice.
            message: `Rate limited, retrying at ${formatMoment(hold.until, this.configuration.locale)}.`,
          }
        : view,
      this.configuration,
      provider.state.history,
    );
  }

  /**
   * The item of an absent agent is hidden. Exception: when every provider is enabled and every
   * agent is absent, all items stay so the tooltips can say what to install.
   */
  private hidden(provider: Provider): boolean {
    return (
      provider.state.view?.absent === true &&
      !this.providers.every((other) => this.enabled(other) && other.state.view?.absent === true)
    );
  }

  /** An absent agent's visibility depends on the other providers, so their changes repaint it. */
  private paintDependents(changed: Provider): void {
    for (const other of this.providers) {
      if (other !== changed && other.state.view?.absent && this.enabled(other)) {
        this.paint(other);
      }
    }
  }

  private redraw(): void {
    for (const provider of this.providers) {
      if (provider.state.view && this.enabled(provider)) {
        this.paint(provider);
      }
    }
  }

  private forget(provider: Provider): void {
    provider.state.view = null;
    provider.state.fromDisk = null;
    provider.state.diskTurn += 1;
    provider.state.adoptedAt = 0;
    provider.state.usedAt = null;
    provider.display.hide();
    this.paintDependents(provider);
  }

  private fetchOnce(provider: Provider): Promise<ProviderResult> {
    const pending = provider.state.inFlight;
    if (pending) {
      return pending;
    }
    const request = provider.read().finally(() => {
      provider.state.inFlight = null;
    });
    provider.state.inFlight = request;
    return request;
  }

  /**
   * Replaces what was read from disk with what is there now, while the live read fails; otherwise
   * forgets it. The disk is the authority, so a reading that is gone, or now belongs to another
   * account or file, stops being shown.
   */
  private async readDisk(provider: Provider): Promise<void> {
    const turn = ++provider.state.diskTurn;
    const { fallback } = provider;
    if (!fallback || this.disposed || !this.enabled(provider) || !failing(provider.state.view)) {
      provider.state.fromDisk = null;
      return;
    }
    const reading = await fallback
      .read(this.configuration, provider.state.view?.snapshot ?? null)
      .catch(() => null);
    if (turn !== provider.state.diskTurn || this.disposed || !this.enabled(provider)) {
      return;
    }
    provider.state.fromDisk = failing(provider.state.view) ? reading : null;
    this.paint(provider);
  }

  /** What was read from a source that has changed is dropped at once, before reading it again. */
  private reloadDisk(): void {
    for (const provider of this.providers) {
      if (provider.state.fromDisk) {
        provider.state.fromDisk = null;
        if (provider.state.view && this.enabled(provider)) {
          this.paint(provider);
        }
      }
      void this.readDisk(provider);
    }
  }

  /** Decided at paint time, so a live reading that ages past the limit gives way on the next tick. */
  private withDisk(provider: Provider, view: ProviderView): ProviderView {
    const { fromDisk } = provider.state;
    // A reading kept from before an adopted reading for another account is not shown while the
    // disk is read again.
    const otherAccount = Boolean(fromDisk?.account) && fromDisk?.account !== view.snapshot?.account;
    if (!fromDisk || !failing(view) || otherAccount) {
      return view;
    }
    const snapshot = shownSnapshot(view.snapshot, fromDisk);
    return snapshot === view.snapshot ? view : { ...view, snapshot };
  }

  private applyConfiguration(): void {
    for (const provider of this.providers) {
      provider.watcher.stop();
      provider.fallback?.watcher.stop();
      if (this.enabled(provider)) {
        provider.fallback?.watcher.start(() => void this.readDisk(provider));
        provider.watcher.start(() => {
          void this.refresh({ only: provider.id });
          // The write that triggers a usage refresh also changes that day's history total.
          this.onActivity(provider.id);
        });
      } else {
        provider.stop?.();
      }
    }
  }
}

/** The last read failed and its agent is installed, so a reading from disk may stand in. */
function failing(view: ProviderView | null): boolean {
  return view !== null && view.message !== null && view.absent !== true;
}

function refusalRetryAt(refusals: number): Date {
  const wait = Math.min(REFUSAL_BASE_WAIT_MS * 2 ** Math.max(0, refusals - 1), REFUSAL_MAX_WAIT_MS);
  return new Date(Date.now() + wait);
}

function nextView(previous: ProviderView | null, result: ProviderResult): ProviderView {
  return mergeView(
    previous,
    result.status === "ok"
      ? { snapshot: result.snapshot, message: null }
      : {
          snapshot: null,
          message: result.message,
          verbatim: result.verbatim,
          absent: result.absent,
        },
  );
}
