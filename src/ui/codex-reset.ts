import * as vscode from "vscode";
import type { ResetOutcome } from "../providers/codex/codex-appserver";
import type { ProviderResult, UsageWindow } from "../usage";

const OUTCOME_MESSAGES: Record<ResetOutcome, string> = {
  reset: "Codex limits were reset.",
  nothingToReset: "No Codex limit can be reset now, so no reset credit was spent.",
  noCredit: "This Codex account has no reset credits left.",
  alreadyRedeemed: "That reset had already gone through.",
};

function standing(window: UsageWindow): string {
  return `${window.kind === "session" ? "5-hour" : "Weekly"} limit ${Math.round(window.usedPercent)}% used`;
}

/**
 * Reads afresh before asking, so the question states the account as it is now, not as an older
 * reading left it. A spent credit cannot be returned, so nothing is spent without a modal answer.
 * However it ends, the usage is read again, so the item shows what the fresh read found.
 */
export async function resetCodexLimits(
  read: () => Promise<ProviderResult>,
  consume: (account: string | null) => Promise<ResetOutcome>,
  refresh: () => Promise<void>,
): Promise<void> {
  try {
    await askAndSpend(read, consume);
  } finally {
    await refresh();
  }
}

async function askAndSpend(
  read: () => Promise<ProviderResult>,
  consume: (account: string | null) => Promise<ResetOutcome>,
): Promise<void> {
  const reading = await read();
  if (reading.status !== "ok") {
    void vscode.window.showErrorMessage(reading.message);
    return;
  }
  const { snapshot } = reading;
  const resets = snapshot.resets ?? 0;
  if (resets === 0) {
    void vscode.window.showInformationMessage("This Codex account has no reset credits.");
    return;
  }
  const action = "Spend 1 Credit";
  const choice = await vscode.window.showWarningMessage(
    "Reset your Codex limits?",
    {
      modal: true,
      detail: [
        `${snapshot.windows.map(standing).join(". ")}.`,
        `This spends 1 of your ${resets} reset credit${resets === 1 ? "" : "s"}. A spent credit cannot be returned.`,
      ].join("\n\n"),
    },
    action,
  );
  if (choice !== action) {
    return;
  }
  try {
    const outcome = await consume(snapshot.account ?? null);
    const message = OUTCOME_MESSAGES[outcome];
    void (outcome === "reset"
      ? vscode.window.showInformationMessage(message)
      : vscode.window.showWarningMessage(message));
  } catch (error) {
    void vscode.window.showErrorMessage(
      error instanceof Error ? error.message : "The Codex reset failed.",
    );
  }
}
