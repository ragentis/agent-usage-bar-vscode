import * as vscode from "vscode";
import { confirmAbsence } from "./core/presence";
import { ReadCoordinator } from "./core/read-coordinator";
import type { ExtensionConfiguration } from "./core/configuration";
import { affectsSettings, readConfiguration } from "./core/settings";
import { SharedUsageState } from "./core/shared-state";
import {
  UsageBar,
  type FallbackPort,
  type ProviderDisplay,
  type ProviderPort,
} from "./core/usage-bar";
import { FileWatcher } from "./core/watcher";
import { HistoryService } from "./history/history-service";
import { UsageHistoryState } from "./history/history-store";
import { AntigravityHistory } from "./providers/antigravity/antigravity-history";
import { AntigravityHub } from "./providers/antigravity/antigravity-hub";
import { realWritesOnly } from "./providers/antigravity/antigravity-watcher";
import {
  antigravityConversationsPath,
  antigravityDirectory,
} from "./providers/antigravity/antigravity";
import { fetchClaudeUsage } from "./providers/claude/claude-api";
import { nativeCliVersions, newestCliVersion } from "./providers/claude/claude-cli-version";
import {
  FileNameWatcher,
  readClaudeFallback,
  statusLinePath,
  type FallbackOptions,
} from "./providers/claude/claude-fallback";
import { scanClaudeHistory } from "./providers/claude/claude-history";
import { claudeDirectory, claudeSessionsPath, claudeStateFile } from "./providers/claude/claude";
import { CodexAppServer, INSTALL_REMEDY, launchCodex } from "./providers/codex/codex-appserver";
import { scanCodexHistory } from "./providers/codex/codex-history";
import { readCodexSessionLog } from "./providers/codex/codex-session-log";
import { codexDirectory, codexSessionsPath } from "./providers/codex/codex";
import { resetCodexLimits } from "./ui/codex-reset";
import { openSettings, showMenu } from "./ui/menu";
import {
  createStatusBarItem,
  hideStatusBarItem,
  renderStatusBarItem,
  showLoading,
} from "./ui/status-bar";
import type { ProviderId } from "./usage";
import { isRecord } from "./validation";

function display(provider: ProviderId): ProviderDisplay {
  const item = createStatusBarItem(provider);
  return {
    render: (view, configuration, history) =>
      renderStatusBarItem(item, provider, view, configuration, history),
    loading: (configuration) => showLoading(item, provider, configuration),
    hide: () => hideStatusBarItem(item),
    dispose: () => item.dispose(),
  };
}

async function claudeCliVersion(): Promise<string> {
  const extension = vscode.extensions.getExtension<unknown>("anthropic.claude-code");
  const manifest: unknown = extension?.packageJSON;
  const bundled = isRecord(manifest) ? manifest.version : null;
  return newestCliVersion([bundled, ...(await nativeCliVersions())]);
}

/**
 * The Codex extension is a workspace extension, so a remote window installs it on the remote and
 * this UI-host extension cannot see it there. Only a local, on-disk install is handed to the launcher.
 */
function codexExtensionDirectory(): string | undefined {
  const extension = vscode.extensions.getExtension("openai.chatgpt");
  return extension?.extensionUri.scheme === "file" ? extension.extensionUri.fsPath : undefined;
}

function codexRemedy(): string {
  return vscode.env.remoteName === undefined
    ? INSTALL_REMEDY
    : "A remote window looks for Codex on the local machine, not on the remote host.";
}

function fallbackOptions(configuration: ExtensionConfiguration): FallbackOptions {
  return {
    statusLineFile: statusLinePath(configuration.claudeStatusLineFile),
    usageCache: configuration.claudeUsageCacheFallback,
  };
}

const claudeFallback: FallbackPort = {
  read: (configuration) => readClaudeFallback(fallbackOptions(configuration)),
  // The state file holds the cache and the signed-in account. Claude Code rewrites it often; a change
  // is read only while the live read fails.
  watcher: new FileNameWatcher(() => {
    const { statusLineFile, usageCache } = fallbackOptions(readConfiguration());
    return [statusLineFile, statusLineFile || usageCache ? claudeStateFile() : null];
  }),
};

/** Turning the history strip off keeps every transcript closed, so it turns this off too. */
function codexLogsWanted(configuration: ExtensionConfiguration): boolean {
  return configuration.codexSessionLogFallback && configuration.showHistory;
}

const codexFallback: FallbackPort = {
  // Settings are read again before each log, so a scan running when they are turned off stops.
  read: async (configuration, live) =>
    codexLogsWanted(configuration)
      ? readCodexSessionLog(live, undefined, undefined, () => codexLogsWanted(readConfiguration()))
      : null,
  // The usage watcher already reads again when a log is written, and the disk follows a failed read.
  watcher: { start: () => {}, stop: () => {}, dispose: () => {} },
};

function providers(onCodexPush: () => void): ProviderPort[] {
  const claudeWatcher = new FileWatcher({
    directory: claudeSessionsPath(),
    fileSuffix: ".jsonl",
    recursive: true,
  });
  const codexWatcher = new FileWatcher({
    directory: codexSessionsPath(),
    fileSuffix: ".jsonl",
    recursive: true,
  });
  // A conversation in use is written to its log, not its database, so every file is watched. The
  // wrapper filters out the empty files a history scan leaves behind.
  const antigravityWatcher = realWritesOnly(
    new FileWatcher({
      directory: antigravityConversationsPath(),
      fileSuffix: "",
      recursive: false,
    }),
  );
  let codexAppServer: CodexAppServer | null = null;
  let antigravityHub: AntigravityHub | null = null;
  const claudeRequest = { plainOnly: false };
  return [
    {
      id: "claude",
      display: display("claude"),
      read: async () =>
        confirmAbsence(
          await fetchClaudeUsage(undefined, await claudeCliVersion(), claudeRequest),
          claudeDirectory(),
        ),
      watcher: claudeWatcher,
      fallback: claudeFallback,
    },
    {
      id: "codex",
      display: display("codex"),
      // Lazy startup avoids a Codex process in windows that only adopt another window's readings.
      read: async () =>
        confirmAbsence(
          await (codexAppServer ??= new CodexAppServer(
            onCodexPush,
            () => launchCodex(codexExtensionDirectory()),
            codexRemedy(),
          )).readUsage(),
          codexDirectory(),
        ),
      watcher: codexWatcher,
      fallback: codexFallback,
      stop: () => codexAppServer?.stop(),
      dispose: () => codexAppServer?.dispose(),
    },
    {
      id: "antigravity",
      display: display("antigravity"),
      read: async () =>
        confirmAbsence(
          await (antigravityHub ??= new AntigravityHub()).readUsage(),
          antigravityDirectory(),
        ),
      watcher: antigravityWatcher,
      stop: () => antigravityHub?.stop(),
      dispose: () => antigravityHub?.dispose(),
    },
  ];
}

export function activate(context: vscode.ExtensionContext): void {
  const reads = new ReadCoordinator(new SharedUsageState(context.globalState));
  // Codex push updates need the UsageBar constructed from this port.
  // oxlint-disable-next-line prefer-const -- assigned on the next line, read only from the closure
  let usageBar: UsageBar;
  const ports = providers(() => void usageBar.refresh({ only: "codex" }));
  // History scans use a separate hub, so stopping a usage read does not stop a scan.
  const antigravityScans = new AntigravityHub();
  const antigravityHistory = new AntigravityHistory((use) => antigravityScans.query(use));
  const history = new HistoryService(
    new UsageHistoryState(context.globalState),
    (provider, totals) => usageBar.setHistory(provider, totals),
    readConfiguration,
    {
      claude: (since) => scanClaudeHistory(since),
      codex: (since, stored) => scanCodexHistory(since, stored?.last ?? null),
      antigravity: (since, stored) => antigravityHistory.scan(since, stored?.scannedAt ?? 0),
    },
  );
  usageBar = new UsageBar(ports, reads, readConfiguration, (provider) =>
    history.handleActivity(provider),
  );

  context.subscriptions.push(
    usageBar,
    history,
    { dispose: () => antigravityScans.dispose() },
    vscode.window.onDidChangeActiveColorTheme(() => usageBar.handleConfigurationChange()),
    vscode.commands.registerCommand("agentUsageBar.refresh", () =>
      usageBar.refresh({ showLoading: true, force: true }),
    ),
    vscode.commands.registerCommand("agentUsageBar.openMenu", () =>
      showMenu(
        usageBar.settings,
        context.extension.id,
        () => usageBar.refresh({ showLoading: true, force: true }),
        (provider) => usageBar.isHidden(provider),
      ),
    ),
    vscode.commands.registerCommand("agentUsageBar.openSettings", () =>
      openSettings(context.extension.id),
    ),
    vscode.commands.registerCommand("agentUsageBar.codex.resetLimits", async () => {
      // A process of its own starts with the sign-in as it is now, where the polling one keeps the
      // one it started with, and its lifetime is the command's, not the idle timer's.
      const server = new CodexAppServer(
        () => {},
        () => launchCodex(codexExtensionDirectory()),
        codexRemedy(),
      );
      try {
        await resetCodexLimits(
          () => server.readUsage(),
          (account) => server.consumeResetCredit(account),
          () => usageBar.refresh({ only: "codex", force: true, fresh: true }),
        );
      } finally {
        server.dispose();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (affectsSettings(event)) {
        usageBar.handleConfigurationChange();
        history.handleConfigurationChange();
      }
    }),
  );
  usageBar.start();
  history.start();
}

export function deactivate(): void {
  // Resources are owned by extension context subscriptions.
}
