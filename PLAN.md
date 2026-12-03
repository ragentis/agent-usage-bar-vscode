# Plan: fallback readings when a live usage read fails

Status: phases 1 and 2 implemented, phase 2 with Claude Code's usage cache as a second source; phase 3 not started. Delete this file once the phases below have landed or been dropped, after moving anything that still constrains the code into CONTRIBUTING.md or the README.

## Goal

Keep a useful number in each status item when the live read fails, without adding load on the providers or weakening the promises under the README's **Data access**. Each fallback must say where its number came from and how old it is, and must never replace a newer live reading.

Three fallbacks, in the order they should be built:

1. Codex: the rate limits Codex itself writes into its session logs.
2. Claude Code: the rate limits Claude Code hands to a status line script.
3. Claude Code: a minimal Messages API request whose response headers carry the limits. Gated on the terms question below; may be dropped.

Antigravity has no fallback in this plan; see **Not covered**.

## Findings that motivate this

Comparing this extension with the other VS Code usage extensions that cover Claude Code, Codex, and Antigravity (December 2026):

- Its live sources are the accurate ones: the Claude usage endpoint, Codex's own app server, and Antigravity's own hub, all account-level. Extensions that read Codex from session logs show the limits only as of the last Codex run on that machine.
- It is the best-behaved poller: one window reads for all, 300 s default interval, a one-minute floor, and a stated `Retry-After` honoured everywhere.
- It has no fallback. When the Claude endpoint refuses, the item keeps the last snapshot and eventually shows `$(history)`; when the Codex CLI is missing or signed out, the item reports that and shows nothing else.
- The Claude usage endpoint does refuse in practice. On one machine another extension polling it about every two minutes from a single window got 429 on every one of 27 requests over an hour, so a fallback for Claude is not hypothetical.
- Claude Code's transcripts under `~/.claude/projects` carry token counts but no 5-hour or weekly percentage, so there is no log fallback for Claude.
- Codex's session logs do carry them: `token_count` events carry `payload.rate_limits` (sometimes `null`) with `primary` and `secondary` windows, each with `used_percent`, `window_minutes`, and `resets_at` (Unix seconds).
- Claude Code passes `rate_limits` on stdin to a configured `statusLine` command, with no request of its own (https://code.claude.com/docs/en/statusline.md, checked 2026-12-03): `rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and `resets_at` (Unix seconds). The page says it "appears only for claude.ai Pro, Max, and Ultra subscribers", "only after the first API response in the session", and that "Claude Code drops a window once its `resets_at` time passes". The script "runs once when a session starts" and after events such as a new assistant message, debounced at 300 ms. The page does not mention the VS Code extension.
- Tested on Windows on 2026-12-03 with a status line command that only recorded its stdin:
  - Terminal `claude` 2.1.333 on a claude.ai **Team** plan passed `rate_limits` with both windows on every run, including the first, at session start before any prompt. So the docs' plan list and "after the first API response" are narrower than what the CLI does.
  - The VS Code Claude Code extension (2.1.335) never ran the command, in an existing panel session or a new one. Its own Usage panel reads the limits internally and does not expose them.
  - The terminal CLI runs the command only once the folder has been accepted as trusted.
- Claude Code caches its own usage reading in `~/.claude.json` as `cachedUsageUtilization`: `fetchedAtMs`, `accountUuid`, and the usage endpoint's body (`five_hour`, `seven_day`, a `limits` list with `percent` and `resets_at`). It is undocumented, and on the test machine it was 137 hours old, so Claude Code appears to refresh it only when its usage view is opened.
- Codex compresses finished session logs to `.jsonl.zst`: all 120 logs on the test machine were compressed, including the newest, while Codex's own `state_5.sqlite` still names each as `.jsonl`. `transcripts.ts` matches only `.jsonl`, so the activity strip already misses them. `node:zlib` decompresses zstd only from Node 22.15, and the bundle targets Node 20.
- Each Codex session log starts with a `session_meta` record naming `creator_account_id`, and each `rate_limits` record carries `plan_type`.
- A 1-token `POST https://api.anthropic.com/v1/messages` signed with the Claude Code OAuth token returns the limits in response headers. Another extension reads `anthropic-ratelimit-unified-5h-utilization`, `-5h-reset`, `-5h-status`, `-7d-utilization`, and `-7d-reset`. Each request is a real model call counted against the plan.

## How the code stands today

Facts the phases depend on, as of 0.5.4:

- `ProviderResult` (`src/usage.ts:37`) is `ok` with a `UsageSnapshot`, or `unavailable` with a message and optional `retryAt`, `rateLimited`, `verbatim`, `absent`. A failure keeps the previous snapshot (`mergeView`, `src/usage.ts:69-81`); only the message changes.
- `UsageSnapshot.source` is a closed union, `SnapshotSource` (`src/usage.ts:12`): `claude-account-api`, `codex-app-server`, `antigravity-hub`. `shared-state.ts` validates it on read (`snapshotSource`, `parseSnapshot`) and drops a whole snapshot with an unknown source, so a new source must be added there and to `SOURCE_TITLES` in `src/ui/tooltip.ts` together. A new snapshot field is likewise dropped across windows unless the serialiser and `parseSnapshot` both learn it.
- The tooltip footer already names the snapshot's source title, its `fetchedAt`, and its age (`footerBlock`, `src/ui/tooltip.ts`), and the status text gains `$(history)` once `fetchedAt` is older than `STALE_AFTER_MS`, ten minutes (`src/ui/status-bar.ts:41`). A fallback that sets `fetchedAt` to the time its data was recorded, not the time it was read, gets the right age and icon for free.
- Codex live read: `src/providers/codex/codex-appserver.ts`. `absent` is set only for `ENOENT` from `spawn`; a timeout (10 s), a signed-out CLI, or an empty reply each return `unavailable` without it.
- Codex logs: `src/providers/codex/codex-history.ts:128-180` already filters session lines on `rate_limits` and reads `timestamp`, `window_minutes`, and `used_percent`, keeping only the weekly window as a `UsageSample`. It does not read `resets_at`. `test/codex-history.test.ts` pins both payload shapes: newer, weekly in `primary` and `secondary: null`; older, session in `primary` and weekly in `secondary`.
- Claude read: `fetchClaudeUsage` in `src/providers/claude/claude-api.ts`. A 429 returns `rateLimited` with `retryAt` from `Retry-After`, capped at an hour; without one, `usage-bar.ts` picks the wait from the refusal count.
- `scripts/audit-bundle.mjs`: `ALLOWED_URLS` holds the two usage endpoint forms, the profile endpoint, and `http://127.0.0.1`; `fs` may use only `createReadStream`, `existsSync`, `watch`, and `fs/promises` only `readFile`, `readdir`, `stat`, `lstat`. Reading another local file needs no audit change; a new endpoint does.
- README promises a fallback would change:
  - line 5 and line 174: usage is read at the account level, not inferred from local activity;
  - line 178: "If the CLI cannot be found or is signed out, the status item reports that state instead of inferring usage from local files.";
  - lines 248-255: from a Codex line only the weekly `used_percent` and its timestamp are read, for the activity strip only, and `agentUsageBar.showHistory: false` stops the files being opened;
  - line 267: "The Anthropic usage and profile endpoints are the extension's only remote network targets." and "performs no direct filesystem writes".

## Phase 1: Codex session-log fallback

Implemented in `src/providers/codex/codex-session-log.ts` as a second fallback port, on phase 2's pattern rather than steps 5-7: a log reading never enters shared state, so turning the setting off needs no filtering. Decided on 2026-12-03: the setting defaults to on (open question 2), and with no account known, because no live read has succeeded in the profile, no log is used. The account is the `accountId` that `account/rateLimits/read` returns, kept on the snapshot and in shared state; it matched `creator_account_id` on the test machine. `.jsonl.zst` is read when the runtime has `createZstdDecompress`. Only records whose `limit_id` is `codex` or absent are taken: the logs also hold a rarer `premium` limit. Still open: the end-to-end check under **Done when**. Found on the way and left alone: the activity strip still reads only `.jsonl`, and `codexSample` does not filter `limit_id`.

**Behaviour.** When the live Codex read returns `unavailable`, read the newest `rate_limits` record under `~/.codex/sessions` and, if it is newer than the snapshot already held, publish it as the snapshot. The failure message stays in the tooltip beneath it, so the reader sees both what went wrong and the number Codex last recorded.

**Steps.**

1. Read `src/history/transcripts.ts` in full first; it was not surveyed. Decide how to treat `.jsonl.zst` (see **Findings**): reading only `.jsonl` limits the fallback to sessions Codex has not yet compressed, and reading `.zst` needs a runtime check for `zlib.zstdDecompress`. The fallback needs the record with the latest `timestamp`, not the newest file: a session file can gain a later `mtime` from lines written after its last `rate_limits` event, and two sessions can run at once. Visit files newest first by `mtime`, take the last valid record in each, and stop once a file's `mtime` is older than the best record `timestamp` found so far, since no record in that file or an older one can be later. If `forEachTranscriptLine` cannot do that, add a small reader beside it using only `readdir`, `stat`, and `createReadStream`.
2. Add a parser that turns one `rate_limits` payload into `UsageWindow[]`: both windows, `kind` from `classifyWindow` on `window_minutes`, `usedPercent` from `used_percent`, `resetsAt` from `resets_at` through `validDate`, `windowMinutes` kept. Reuse the existing line filter and validators. Keep a window whose `resetsAt` has passed: `resolveWindows` (`src/ui/formatting.ts:16`) already shows a window past its reset as reset at 0%, for a held snapshot as much as a fresh one, and a fallback should look the same.
3. Add `codex-session-log` to `SnapshotSource`, to `snapshotSource` in `shared-state.ts`, and to `SOURCE_TITLES` ("Codex session logs").
4. Set the snapshot's `fetchedAt` to the record's `timestamp`. That makes the footer read "as of" the moment Codex wrote it and brings `$(history)` after ten minutes with no new code. `plan`, `credits`, and `blocked` are `null`.
5. In the Codex read path, on `unavailable`, try the fallback and return its snapshot together with the failure message. `ProviderResult` has no such shape today, so either add an optional `fallback` snapshot to the `unavailable` arm or let the provider return `ok` with the message carried separately; settle this in `usage-bar.ts`, where `mergeView` decides what is kept. Never let a log snapshot replace one with a later `fetchedAt`.
6. Leave `absent` exactly as it is. A missing binary with session logs on disk already keeps the item (`confirmAbsence`), and it should now show the log reading.
7. Setting: `agentUsageBar.codex.sessionLogFallback`, default `true`. It is independent of `showHistory`, and the README must say which one stops the files being opened for which purpose. Turning it off must also drop a `codex-session-log` snapshot already held: filter it out of the in-memory view and out of what `adopt` takes from shared state, since `mergeView` and other windows would otherwise keep showing it.
8. Account switches. The logs live under one home directory whichever account wrote them, so after a switch, a failed live read could show the previous account's quota. `session_meta` names `creator_account_id` (see **Findings**): skip records from a session whose account does not match the one the app server last reported, which needs the app server's account id kept alongside the snapshot.

**Docs.** Rewrite README line 178 and the Codex row at lines 248-255 to say the fallback reads `used_percent`, `window_minutes`, and `resets_at` of the newest record, for the status item, only after a failed live read; qualify lines 5 and 174. CHANGELOG comes from a `feat(codex): ...` subject.

**Tests.**

- Parser: both payload shapes, a passed `resets_at`, out-of-range values, a line with `rate_limits: null`.
- Record selection: the latest `timestamp` wins across files; a file with a newer `mtime` but an older record loses to an older file with a newer record; files older than the best record found are not opened.
- `usage-bar`: a failed live read with logs present shows the log snapshot and the failure message; a later live success replaces it; a log record older than the held snapshot is ignored; the setting off restores today's behaviour, including when switched off after a fallback is already shown, in this window and one that adopted it.
- `shared-state`: a `codex-session-log` snapshot round-trips between windows.
- Tooltip: the footer names the source and the record's time.

**Done when** `npm run verify` passes, `npm run package:local` (which runs the audit) passes unchanged, and in a VS Code window with the Codex binary renamed away the Codex item shows the logged percentages with "From Codex session logs" and the right age.

## Phase 2: Claude Code status line feed

Implemented in `src/providers/claude/claude-fallback.ts`, with the fallback port in `src/core/usage-bar.ts` and the scripts in the README under **When the usage service fails**. Unlike steps 5-7, a reading from disk never enters shared state: each window reads the disk itself, on a failed read, a file change, a settings change, or adopting another window's failure, and `paint` decides whether to show it, so a live reading that ages past ten minutes gives way on the next tick. Claude Code's status line input names no account, so the scripts copy `oauthAccount.accountUuid` from `~/.claude.json` into the file, and the extension shows the file only while that id matches the account signed in now. Decided on 2026-12-03: `cachedUsageUtilization` in `~/.claude.json` is read as well, behind `agentUsageBar.claude.usageCacheFallback` (default on), so people who only use the VS Code extension get a reading too. Still open: step 1 on one Unix, and the end-to-end check under **Done when**.

**Behaviour.** Claude Code already gives a status line script the account's 5-hour and weekly percentages after each reply. A user who opts in installs a small script, shipped as documentation, that writes the `rate_limits` object and the current time to a file; the extension reads that file when the usage endpoint fails, and shows it with its own source and age.

**Why this before phase 3.** It makes no request at all, it is data Claude Code hands to the user's own script, and it needs no new network target.

**Steps.**

1. Done on Windows (see **Findings**): the terminal CLI passes `rate_limits`, on a Team plan too; the VS Code extension does not run `statusLine`, so this phase only helps people who also use the terminal CLI. Still to check: one Unix.
2. Fix the file: a path under the user's home, for example `~/.claude/agent-usage-bar/rate-limits.json`, holding `{ "writtenAt": <epoch s>, "rate_limits": { ... } }`. The script owns every write; the extension stays read-only, so README line 267 still holds.
3. Write the script in two forms, POSIX shell and PowerShell, that write the file atomically (temporary file, then rename) and then print the user's existing status line, so it can wrap one they already have. Document it in the README; the extension never edits Claude Code's `settings.json`.
4. Read the file with `readFile`. Watch its parent directory for the file's name, not the file itself: on Linux and macOS `fs.watch` on a file follows its inode, which the atomic rename replaces, and a file watch cannot start before the file exists. Validate every field with the existing validators and treat anything malformed as absent.
5. Add `claude-status-line` to `SnapshotSource`, `snapshotSource`, and `SOURCE_TITLES`. Keep windows past `resets_at`, as in phase 1.
6. `writtenAt` is when the script last ran, not when the figures were measured: the script also runs on events such as a permission-mode change, with the session's last figures, and nothing in the input says when they arrived. So `writtenAt` alone must never decide precedence over a live reading. A status line snapshot may replace a held `claude-account-api` snapshot only once that snapshot is past `STALE_AFTER_MS` and the endpoint is failing, and the tooltip says "written by Claude Code's status line at <time>", not "as of".
7. Use it only while the endpoint read fails. A file that changes during a refusal hold must still be shown: today `refreshProvider` returns at `holdOff` before reading anything (`src/core/usage-bar.ts:189`), so the file watcher needs its own local-only path that reads the file and updates the view without clearing the hold or making a request.
8. Setting: `agentUsageBar.claude.statusLineFile`, a path, empty by default (off), with `"scope": "machine"` (or `application`) in `package.json` so that a workspace's settings cannot set it. The extension declares `untrustedWorkspaces.supported: true` and no setting declares a scope today, so a window-scoped path would let any checkout point the extension at a file of its choosing.

**Docs.** A new README subsection under Claude Code: what the script receives, what it writes, that the file is only read, and the plan and session limits quoted above. The audit needs no change.

**Tests.** File parsing and validation; a malformed or missing file; the file created after the watch starts, then replaced atomically twice; a file older than the held snapshot; a file with a later `writtenAt` than a live snapshot that is not yet stale (live wins); a file that appears during a refusal hold (shown, hold unchanged, no request); a workspace-level value for the setting (ignored); shared-state round trip; tooltip source line.

**Done when** `npm run verify` and packaging pass, and with the endpoint blocked (for example by pointing the request at an unroutable address in a debug build) the Claude item shows the status line figures with their age.

## Phase 3: Messages API probe (Haiku)

**Behaviour.** As a last resort, after the endpoint has refused and no status line file is fresh, send one `POST /v1/messages` with `max_tokens: 1` to the cheapest model, signed with the Claude Code OAuth token, and read the `anthropic-ratelimit-unified-*` headers into a snapshot.

**Do not start this phase until the terms question is answered.** Anthropic's Claude Code legal page (https://code.claude.com/docs/en/legal-and-compliance, read 2026-12-03) forbids third-party developers to "route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users", and the Consumer Terms (https://www.anthropic.com/legal/consumer-terms, section 3, item 7) forbid access "through automated or non-human means" except by API key or where explicitly permitted. A model request sent by this extension with the user's subscription token, on a timer, is closer to that than the usage read, and could put the user's account at risk. Anthropic has tightened these rules several times in 2026; read both pages again before deciding.

If it goes ahead anyway:

- Off by default, behind an explicit setting whose description states that each probe is a model request counted against the plan and names the terms risk.
- One probe at most every 15 minutes across all windows, and only while the endpoint is in a refusal wait. Keep the probe's own next-allowed time as a separate shared field: the shared `retryAt` belongs to the endpoint, and stretching it to 15 minutes would delay ordinary reads, while reusing a 60-second `Retry-After` would not enforce the floor.
- Add `https://api.anthropic.com/v1/messages` to `ALLOWED_URLS` in `scripts/audit-bundle.mjs` with its comment, and update README line 267, the Claude Code token paragraph (lines 211-217, "uses it for one request"), and SECURITY.md if it describes the network boundary, in the same change, as CONTRIBUTING.md requires for any change to the boundary.
- New source `claude-messages-probe`; parse the headers with the same validators as the endpoint; treat a missing header as an absent window.
- Tests: header parsing, a 429 from the probe itself, the 15-minute floor shared across windows, the setting off.

## Not covered

- **Antigravity.** Every read starts `agy --hub` (`src/providers/antigravity/antigravity.ts`); nothing under `~/.gemini` was found to hold quota without the hub. Antigravity's terms (section 6, https://antigravity.google/terms) also forbid using its OAuth tokens directly in third-party software, which rules out an equivalent of phase 3. Revisit only if Antigravity starts writing quota to a file.
- **Claude transcripts.** They hold no percentages; estimating quota from token counts would be a guess, which the README rightly refuses.

## Open questions

1. Fork or upstream. The README presents "no inference from local files" as a deliberate choice. Phase 1 contradicts it, phase 2 less so, phase 3 widens the network boundary. Open an issue upstream with phases 1 and 2 before writing code meant for a pull request; keep phase 3 fork-only if it happens at all.
2. Answered 2026-12-03: on. Should phase 1's setting default to on? On keeps the item useful for people who only have the Codex desktop app or a broken CLI; off keeps today's promise for anyone who relies on it.
3. Should a fresh status line file (phase 2) be allowed to replace a scheduled endpoint read, not only back up a failed one? It would cut requests, but it is only as fresh as the last Claude Code reply in a terminal.
4. Answered: the VS Code Claude Code extension does not run `statusLine`, so `cachedUsageUtilization` in `~/.claude.json` now backs up phase 2; see its note.
5. Phase 3: go or drop, after re-reading the terms.
6. Answered: `session_meta` names `creator_account_id`. Phase 1 also has to settle `.jsonl.zst` support, step 1.
