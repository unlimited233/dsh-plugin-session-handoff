# Session Handoff for DeepSeek Harness

[English](README.md) | [简体中文](README.zh-CN.md)

**A community Cordis plugin that lets a DeepSeek Harness (DSH) Agent hand a long-running task to a brand-new, clean session.** It carries a small structured handoff — goal, completed facts, ordered next steps, decisions, pitfalls, key files, and subagent/Agent Teams state — and starts the new session immediately. The old session is never deleted and stays available for audit; old history is only read back on demand in strict, bounded slices.

This is not an official DeepSeek product. Built and verified against **DSH 0.3.0-rc.4**.

## Why this exists

Long DSH sessions accumulate tool output, reasoning, and repeated history. Compaction helps, but it still leaves you in the same session, and a fork copies the old conversation into the child. Session Handoff instead gives the next session a **clean context plus a resumable breakpoint**:

- `session_handoff` writes `.handoff.md` + `.handoff.json` under the project, creates a fresh ordinary session, inherits its working directory/workspace and current model, sets its title, and sends one short “read the handoff file, start with `pending[0]`” prompt.
- `session_read_previous` is the only historical channel: read-only, keyword/tail-window paginated, secrets-redacted, and hard-capped at 6000 characters per call by default.
- `session_list_handoffs` shows the project’s handoff chain and archive state from a project-local ledger.
- `/handoff [optional note]` lets the user trigger the flow without leaving the old conversation.

The old session’s log, Session header, and workspace files are never rewritten or deleted by the plugin.

## Features

- **Clean continuation, not a log copy.** The new session’s initial user prompt is about 900 characters (plus DSH’s fixed system/tool baseline); old chat history is not carried over.
- **Structured artifacts.** Human/model-readable Markdown and machine-readable JSON with `previousSessionId`, `newSessionId`, `createdAt`, `cwd`, `handoffDepth`, `handoffPrompt`, `coordination`, and more.
- **Model / workspace / preset inheritance.** Uses `agent.model.select()` on the new Agent so the global default model is not changed. `model` can explicitly override with `<provider>/<model>` or a model accepted by the current provider.
- **Multi-agent state.** Auto-captures the calling session’s subagent tree (ids, paths, mode, activity, runtime status when loaded, capacity) and Agent Teams task board (status, owners, blockers, write scopes) alongside the model-authored `agents_snapshot`. DSH has no subagent re-parenting API, so the handoff records facts and asks the new session to verify and take over or rebuild.
- **Loop protection.** `handoffDepth` is persisted in the ledger, and also recoverable from a marker in the new session’s first prompt. Calls at or above `maxDepth` (default 10) are refused before any session or file is created; a second materialization looks for existing handoff artifacts. Repeated calls from a handed-off session return `already_handed_off`.
- **Safe archive, never delete.** `archive_previous: true` defers archiving until the old turn ends (`agent.whenIdle()`), then calls DSH’s `workspaceRegistry.archiveSession(oldId, { stopActivity: true })` and updates the ledger/JSON. Archiving hides the session and leaves its log intact; unarchiving is possible with DSH. Remaining old-session jobs/subagents may be stopped by DSH archive semantics.
- **Reversible registrations.** Tools, command, and system guidance are installed as Cordis effects and disappear when the plugin is disabled or unloaded. A real disable/re-enable cycle was verified.
- **Redaction by default.** Common token formats, auth headers, private-key blocks, env assignments, key/value secrets, and URL userinfo are replaced with `[REDACTED…]` before persistence or return. This is a safety net, not a secrets vault.

## Tools

| Name | Kind | What it does |
| --- | --- | --- |
| `session_handoff` | write, creates a session | Persists artifacts, creates a new ordinary session, applies title/model, sends the short prompt and starts its first turn (`auto_start`, default `true`). Inputs: required `title`, `goal`, `completed[]`, `pending[]`; optional `decisions_and_constraints[]`, `pitfalls[]`, `key_files[]`, `agents_snapshot[]`, `model`, `archive_previous` (default `false`), `auto_start` (default `true`). |
| `session_read_previous` | read-only | Bounded lookup for a missing detail. Inputs: `sessionId?` (defaults to the current chain predecessor), `keyword?`, `tailLines?` (default 300), `offset?`, `limit?` (default 20). |
| `session_list_handoffs` | read-only | Lists newest handoff entries for the current working directory: old → new session, artifacts, time, depth, status, archive state. |
| `/handoff [note]` | slash command | Injects a user-visible handoff request into the current session and starts a new turn that calls `session_handoff`, then ends the old turn. |

`session_handoff` returns:

```json
{
  "newSessionId": "session-…",
  "previousSessionId": "session-…",
  "handoffFile": ".../20261221T162408521Z-session-…-55a55e.handoff.md",
  "status": "started",
  "uiLinkOrHint": "…"
}
```

plus `handoffId`, `handoffJsonFile`, `handoffDepth`, `nextAction`, `archive`, `warnings`, and (when not auto-started) `handoffPrompt`.

`status` is one of:

- `started` — new session created, first prompt accepted and its first turn started;
- `created` — new session created with `auto_start: false`; paste `handoffPrompt` manually;
- `start_failed` — new session created but automatic start failed; `handoffPrompt` is returned for manual use; the old session is not archived;
- `already_handed_off` — this old session already has a handoff; existing details are returned and nothing is duplicated.

### Example call

```json
{
  "title": "Parser fix (continued)",
  "goal": "Get the parser test suite green without changing public APIs.",
  "completed": [
    "Reproduced the failure: src/parser.ts:42",
    "Added a regression test in test/parser.test.ts"
  ],
  "pending": [
    "Fix the bounds check in src/parser.ts:42, then run pnpm test",
    "Report the result and stop"
  ],
  "decisions_and_constraints": [
    "Keep the public tokenizer API unchanged",
    "Do not touch the generated fixtures"
  ],
  "pitfalls": ["The first attempt only handled ASCII whitespace."],
  "key_files": ["src/parser.ts — parser and bounds check"],
  "agents_snapshot": [],
  "archive_previous": false,
  "auto_start": true
}
```

The initial prompt sent to the new session looks like this (only the path and first pending item vary):

```text
[Session Handoff v1] from_session=<old-id> handoffDepth=1
You are a clean continuation session. First read the handoff file: `<abs path>`
Treat that file as the source of truth, then start immediately with pending item 1: <pending[0]>
...
Do not bulk-read the old session log. Only when a specific detail is missing, use session_read_previous ...
```

## What gets written

Default directory: `<current cwd>/.dsh/handoffs/` (configurable via `handoffDir`).

| File | Purpose |
| --- | --- |
| `<handoffId>.handoff.md` | Main human/model document: goal, start-here action, pending order, completed facts, decisions/constraints, pitfalls, key files, `agents_snapshot`, live coordination snapshot, old-session lookup notes |
| `<handoffId>.handoff.json` | Complete machine-readable state: session ids, timestamps, cwd, depth, prompt, model selection metadata, subagent tree, team tasks, warnings, archive state |
| `index.json` | Project-level ledger for idempotency, depth, association markers, and archive progress. Missing index data is rebuilt from `.handoff.json` files. |
| `.gitignore` | Created on first write in the handoff directory (`*` + `!.gitignore`) so generated artifacts stay untracked; opt out with `writeGitignore: false` |

Artifacts and ledger use atomic write-temp-fsync-rename. JSON is committed after Markdown. The old Session log and headers are read-only to this plugin; DSH has no first-party session-tag API, so association markers live in the plugin ledger.

`session_read_previous` extracts only human `user/message` text, assistant text blocks, tool calls/results, todo snapshots, team-task updates, and abnormal turn ends. Runtime context snapshots, skill catalogs, and reasoning blocks are skipped. Text is redacted, clipped to 700 characters per line, searched in the last `tailLines` window, and returned in pages. The complete output including headers and footer is strictly ≤ `maxReadChars`. The result reports `hasMore`, `nextOffset`, and `truncatedByCharLimit`.

## Configuration

The bundle inserts this row:

```yaml
- id: session-handoff
  name: dsh-plugin-session-handoff
  config:
    handoffDir: .dsh/handoffs   # relative to cwd or absolute
    maxDepth: 10                # 1–100; further handoffs at/above this depth are refused
    maxReadChars: 6000          # 1000–8000; hard per-call output cap for read_previous
    maxReadLines: 80            # 1–200; upper bound for the limit parameter
    writeGitignore: true        # create/keep .gitignore in handoffDir
```

Override the `session-handoff` row’s `config` in your DSH profile patch to tune these values. The runtime validates the ranges again.

## Installation

Requirements: **DSH 0.3.0-rc.4** (Desktop or Web profile with Session Controller, Session Query, Workspace Registry, and Agent Teams services). The package declares `engines.dsh: "^0.3.0-rc.4"` and peer dependencies on the host packages it imports.

1. Clone this repository into a persistent directory:

   ```sh
   git clone https://github.com/unlimited233/dsh-plugin-session-handoff.git
   cd dsh-plugin-session-handoff
   ```

   Prebuilt `lib/` is committed. To rebuild from TypeScript: `pnpm install && pnpm run build`.

2. Install the directory as a bundle:

   - In DSH, open **Plugins → Add plugin**, choose this directory; or
   - via the agent/host manager: `plugin_manager { action: "install_bundle", target: "/absolute/path/to/dsh-plugin-session-handoff", enabled: true }`.

   DSH links a local directory (`link:` + junction) and resolves host imports through this package’s `peerDependencies`; keep the directory in place. After editing the linked checkout, trigger a recomposition with `plugin_manager { action: "set_plugin", target: "<entry id>", enabled: true }` rather than re-installing.

3. Verify: DSH’s live tool list should include `session_handoff`, `session_read_previous`, and `session_list_handoffs`, and the system prompt should show the **Session handoff** guidance.

> If DSH reports `ERR_PNPM_UNEXPECTED_STORE` during installation, the profile’s `node_modules` was created by a different pnpm store version than the bundled pnpm. Repair the profile with the pnpm version that created it, or install the local directory using the profile’s normal plugin mechanism. This is a DSH/pnpm profile issue, not a build failure of this bundle.

## Usage

Once enabled:

1. Ask naturally: **“The context is getting full — transfer to a new session.”** or run **`/handoff [note]`**.
2. The old Agent summarizes and calls `session_handoff`.
3. The old Agent replies briefly with the new session id, handoff path, and first pending action, then ends its turn.
4. Click the new session in the DSH sidebar (titled with your `title`). It reads the handoff file first, verifies the working tree/agent state, and continues from `pending[0]`.

### UI and archive semantics

DSH 0.3.0-rc.4 has **no session URL deep link**, and a Host-only plugin cannot change the browser’s active view. The new session appears in the sidebar and `uiLinkOrHint` gives its title and id. A Client-side companion could auto-open it, but none is included.

`archive_previous: true` archives the old session only after its current turn ends. Archiving is DSH’s “hide, don’t delete” operation; the session log remains, and `unarchiveSession` restores it. DSH’s archive behavior may stop the old session’s remaining jobs, subagents, and schedules. With `auto_start: false`, the new session is blank and may need to be selected before it appears in a sidebar; paste the returned `handoffPrompt`.

The current main session is not touched when a disposable subagent invokes the tool; both the lead and subagents can call it. Typically the lead should call it and include the full coordination snapshot.

## Security and limits

- **Host-level capability.** The plugin runs in the DSH Host process with its filesystem permissions, writes inside the configured handoff directory, and creates/renames sessions via DSH services. It is not constrained by a per-session tool sandbox. Review the source before installing.
- **Local execution hosts only.** If `workingDirectory.host(session)` reports a remote execution host, the tool refuses rather than writing to the wrong filesystem.
- **No deletion of old sessions or workspace files.** Only handoff artifacts, ledger, and `.gitignore` are written; existing files are not overwritten because handoff ids are unique. Old log bytes are not modified (automated tests compare them).
- **Redaction is best effort.** Secret-looking values are masked, but no pattern list is complete. Do not place API keys, passwords, or tokens in a handoff.
- **Bounded readback.** Only the most recent `tailLines` window is searched; `keyword` is a literal case-insensitive filter, not full-text search. Output is hard-capped. Reasoning and runtime-only context are not indexed.
- **No subagent re-parenting.** Agent Teams are rooted at a lead session; a new ordinary session is a new root. The snapshot is factual input for verification/rebuild, not a claim that live children moved.
- **Depth limit.** `maxDepth` defaults to 10. At/above the limit the tool throws before creating files or a session. Repeated calls from an already handed-off session are idempotent.
- **Known DSH constraint.** `sessionController.create` has no initial model/title parameter. The plugin creates the session, then applies title and per-session model before sending the first prompt. If title normalization truncates, a warning is returned and the actual title is stored.
- **Not a general session history viewer.** Use DSH’s own session-search plugins for workspace-wide historical search; `session_read_previous` is intentionally narrow and local to a handoff chain.

## Verification

Validated on **DSH 0.3.0-rc.4** (Windows desktop profile) with TypeScript 5.9.3:

- Type check and build pass; 21/21 automated tests pass (14 pure-logic tests plus 7 in-memory contract-flow tests using the real DSH `defineTool`, `createUserMessage`, and Schemastery from the installed DSH packages).
- Real hot-load in a DSH desktop profile; three tools, Config schema, guidance, and `/handoff` command registered; a real disable → re-enable cycle cleaned up and restored guidance/tool schemas.
- Two real end-to-end smoke handoffs with live model turns: a new session read the handoff and replied, and `archive_previous: true` archived the old session only after its turn ended while keeping its log file.
- The first smoke’s initial prompt was **890 characters**; its old session’s decoded log was **185,789 bytes**. A simulated long-history test additionally asserts prompt length < 1800 and at least an 8× reduction from the old event JSON.

See [docs/VERIFICATION.md](docs/VERIFICATION.md) for details and scope, and [docs/DETAIL.en.md](docs/DETAIL.en.md) / [docs/DETAIL.md](docs/DETAIL.md) for the localized plugin-manager detail pages.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

The tests need a local DSH 0.3.0-rc.4 installation because they resolve the host packages from it. `DSH_INSTALL_DIR` must point to the `@deepseek-ai/dsh` package directory inside the DSH installation (the DSH shell environment provides this); tests do not call an LLM. In a DSH Desktop shell where `node`/`pnpm` are not on PATH, run the same commands with the bundled Electron-as-Node, as shown in the repository history/README of your DSH distribution:

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE 'node_modules/typescript/bin/tsc' -p tsconfig.json --noEmit
& $env:DSH_NODE_EXECUTABLE 'node_modules/typescript/bin/tsc' -p tsconfig.json
& $env:DSH_NODE_EXECUTABLE --import './test/register-host-hooks.mjs' --test 'test/core.test.mjs' 'test/flow.test.mjs'
```

The test-only hook maps `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-llm`, and `@deepseek-ai/schemastery` to the installed host packages. `test/fake-host.mjs` implements the exact service calls the plugin makes; it is not a substitute for the real-host smoke tests described in [docs/VERIFICATION.md](docs/VERIFICATION.md).

## Repository layout

```text
src/           TypeScript source (index, core, store, host contracts)
lib/           Built runtime (committed; entry point)
test/          21 node:test cases + fake host + host-package resolver hook
types/         Runtime module declarations for tsc (DSH ASAR ships JS only)
docs/          Plugin detail pages and public verification notes
locale/        English and Simplified Chinese plugin metadata
icon.svg       Plugin icon
cordis.patch.yml  Bundle row and default config
```

## License

Licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE): an MIT-style license that excludes Anthropic, PBC and its affiliates from the grant and reserves rights against them (including training, evaluation, and other uses). MITNC is a custom **source-available** license, not an OSI-approved open-source license; its SPDX custom reference is `LicenseRef-MITNC-1.0`. The canonical license template is [the-shop/mitnc](https://github.com/the-shop/mitnc). See [LICENSE](LICENSE) for the binding terms.

Versions up to and including **v1.0.0** were published under the MIT License; **v1.0.1 and later** are licensed under MITNC-1.0. This is an unofficial community project; DeepSeek Harness and its marks belong to their respective owners.
