# Agent Usage Bar

A VS Code extension that shows the usage windows of Claude Code, Codex and Antigravity accounts in the status bar. This file holds the rules for every change here, made by a person or by an agent.

| Page | What it holds |
| --- | --- |
| [README.md](README.md) | What the extension shows, its settings, and what data it reads and sends. It is also the Marketplace page. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Setup, the architecture, the tests, the scripts, the bundle audit, the failure messages, the icon font and the release. |
| [.github/commit-instructions.md](.github/commit-instructions.md) | How a commit message is written. |
| [CHANGELOG.md](CHANGELOG.md) | The release notes, which Release Please writes from the commit subjects. |

## Working

- Commit messages follow [.github/commit-instructions.md](.github/commit-instructions.md). Release Please takes the version and the changelog from the subjects on `main` and skips a subject it cannot parse without an error. The `commit-msg` hook, the pull request title check and CI check every subject with `scripts/check-commit-subject.mjs`.
- A pull request title follows the same instructions, because a squash merge makes the title the subject on `main`.
- `git revert` writes a `Revert "…"` subject, which the check refuses. Rewrite it as `revert: …`.
- `CHANGELOG.md`, the version in `package.json` and `package-lock.json`, and `.release-please-manifest.json` change only through the release pull request. The wording of a changelog entry is fixed in the commit subject before it lands.
- A rule or a decision about the project goes into this file or into CONTRIBUTING. Only a preference of one person stays in an agent's memory, because other people and agents read only the repository.
- A change in behaviour that the README or CONTRIBUTING describes updates that page in the same change. A new, renamed or removed setting is such a change.

## Before a change is done

- `npm run verify` passes. It runs the type check, lint, the format check and the tests.
- A change to what the extension reads, starts or reaches over the network, and a new import, also pass `npm run bundle` and `npm run audit:bundle`. "The bundle audit" in CONTRIBUTING lists every check. An allowlist there is widened only together with the README's Data access section, because the audit holds the promises of that section.
- A file that ships is allowed in `.vscodeignore`, which denies everything else.
- A fix of risky behaviour gets a regression test. Confirm that the test fails without the fix.
- A change of what the status bar or the tooltip draws is looked at in the Extension Development Host (`F5`), because the tests check the text and not how VS Code renders it. An agent that cannot open it asks the person to look.

## Code

- A module that the tests reach imports nothing that needs the extension host. Only `extension.ts` builds the real providers. "Architecture" in CONTRIBUTING has the layout.
- The extension has no runtime dependency. The bundle audit fails on any entry under `dependencies`.
- A provider sets `absent` only on a failure that means the agent is not on the machine, because an absent agent's item is hidden. "Tests" in CONTRIBUTING gives the bar.
- A read failure message follows "Failure messages" in CONTRIBUTING.
- An icon id holds only lowercase letters and hyphens. "Provider marks" in CONTRIBUTING says why.
- `npm run font` runs only when the person asks, because it sends the font configuration to the Fontello API.
- `@types/vscode` stays at or below the version in `engines.vscode`, and `@types/node` stays on major 20, the Node of the extension host.

## Writing

These rules hold for comments, for the docs and for every text that people or models read.

- Plain sentences in normal order. One fact per sentence. Claim first, reason after. "Because" over a causal "since". No `;`, no metaphors, no noun chains.

## Comments

- Most code needs no comment. A comment says only why: a constraint, an invariant, a workaround or a tradeoff that the code cannot show. No comment says what the code does.
- A comment is short and literal.

## Reviews

A review covers one scope: a file, a folder, a provider or a flow. One review applies every rule in this file to its scope.

- A review reads and reports. It leaves the working tree as it found it. Fixes start only after the person who asked picked from the report.
- The report is short, sorted by severity, and says what the review did not cover. It goes to the person who asked, not into the repository.
- A finding names a file and line. A defect also names the input or the sequence that leads to the wrong result. A defect is checked by a test or a run before it goes into the report, because a defect read from the code alone is often wrong. A defect that could not be checked is marked as unchecked.
- P1 breaks a promise of the README's Data access section, exposes a token, changes a file or a database of an agent, or hides the item of an agent that is on the machine. These are P1 under any input. A wrong reading in the status bar or the tooltip is P1, or P2 when it needs a race or a rare input. Text that misleads is P2. P3 is quality.
- Simplification goes both ways. The same rule coded in two places is a finding. A helper used once and an abstraction with one user are findings when the code reads as well without them.
- Behaviour that no test reaches is a finding, and so is a test of behaviour that no longer exists.
