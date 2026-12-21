# Session handoff

Move a long-running task into a **brand-new clean session** while carrying only facts and a resumable breakpoint. The old session, its log, and recoverable subagent/Agent Teams state stay intact.

## What it provides

- **`session_handoff`** — saves a structured Markdown + JSON handoff under `.dsh/handoffs/` (default), creates a new ordinary session that inherits the current cwd/project and current model, applies the title, and by default immediately sends one short prompt that tells the new session to read the handoff file and start with `pending[0]`.
- **`session_read_previous`** — read-only bounded lookup for a specific old detail. Supports `sessionId`, `keyword`, `tailLines`, `offset`, `limit`; defaults to the current chain's previous session; output is hard-capped by `maxReadChars` (default 6000, maximum 8000).
- **`session_list_handoffs`** — lists the recorded chain for the current working directory (old → new session, files, time, depth, archive state).
- **`/handoff [optional note]`** — human shortcut that injects a model-visible handoff request and starts a new turn in the old session.
- **Built-in prompt guidance** — when to hand off, what facts to include, never to copy logs/code/secrets, to stop the old session after success, and for the new session to read the handoff and verify the workspace first.

## Artifacts

Default directory: `<cwd>/.dsh/handoffs/` (configurable via `handoffDir`).

| File | Purpose |
| --- | --- |
| `<handoffId>.handoff.md` | Human/model-readable source of truth: goal, completed, ordered pending, constraints, pitfalls, key files, agent snapshot, live coordination snapshot and old-session lookup instructions |
| `<handoffId>.handoff.json` | Machine-readable state: `previousSessionId`, `newSessionId`, `createdAt`, `cwd`, `handoffDepth`, `handoffPrompt`, `coordination`, etc. |
| `index.json` | Project-local chain ledger for association, depth, idempotency and archive state |
| `.gitignore` | Created on first write so generated handoffs stay untracked; opt out with `writeGitignore: false` |

Artifacts and the ledger are written atomically (same-directory temp file → fsync → rename). Old session logs and existing workspace files are never modified or deleted.

## Quick use

1. Enable **Session handoff** in Settings → Plugins.
2. Say “the context is getting full — transfer to a new session” or run `/handoff check the smoke test result`.
3. After the tool returns, the old session gives the new session id, handoff path and first pending action, then ends its turn.
4. Click the new session in the sidebar. It reads the handoff first, verifies the tree/agent state, and continues from `pending[0]`.

DSH 0.3.0-rc.4 has no session URL deep link and a Host plugin cannot change the browser's active view. The new session appears in the sidebar and `uiLinkOrHint` tells the user what to click. With `auto_start=false` the new session is blank and may need to be selected before it is listed; paste `handoffPrompt` manually.

## Configuration

```yaml
- id: session-handoff
  name: dsh-plugin-session-handoff
  config:
    handoffDir: .dsh/handoffs   # relative to cwd or absolute
    maxDepth: 10                # 1–100; further automatic handoffs are refused at this depth
    maxReadChars: 6000          # 1000–8000; hard per-call output cap for session_read_previous
    maxReadLines: 80            # 1–200; upper bound for the limit argument
    writeGitignore: true
```

## Boundaries

- The old session is **never deleted**. `archive_previous: true` archives it only after its current turn ends (restorable with unarchiveSession); DSH archive semantics stop remaining old-session child agents/jobs/schedules. Logs remain.
- DSH has no first-party session tags. Association markers live in the plugin-owned JSON ledger; no unknown Session events or SessionHeader fields are written.
- Secrets are redacted before save/return (common token shapes, auth headers, private keys, env-style assignments, URL userinfo). Warnings report how many were masked. This is a safety net, not a secrets vault — do not put sensitive material in a handoff.
- Local execution hosts only. Remote-host sessions are refused.
- Depth is recovered from the ledger and from the `[Session Handoff v1]` marker in the new session's first prompt. The default limit is 10.
- Repeating the tool from an already handed-off session returns `already_handed_off` with the existing details; it never creates a second session.
- The new session's initial prompt contains no transcript. Old history is only fetched on demand in bounded pages; output reports `hasMore`, `nextOffset`, and `truncatedByCharLimit`.
- DSH cannot re-parent subagents. The handoff records subagent ids/paths/status and the Agent Teams board; the new session verifies and takes over or rebuilds them.
- Host-only: no custom Client UI. English/Chinese metadata and an icon are included for the Plugin Manager.

## Uninstall / rollback

1. Optionally list and preserve `.dsh/handoffs/`.
2. Disable or remove **Session handoff** in the Plugin Manager (`plugin_manager remove_bundle dsh-plugin-session-handoff`).
3. Unarchive an archived old session through the archive list or `unarchiveSession` if desired.
4. Generated `.dsh/handoffs/` may be deleted manually; this contains handoff artifacts only, not session logs.
5. Re-enabling later recovers the chain from `index.json` or by scanning `.handoff.json` files.
