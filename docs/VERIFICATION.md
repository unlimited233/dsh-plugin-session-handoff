# Verification

This document records what was tested for **dsh-plugin-session-handoff 1.0.x** on **DSH 0.3.0-rc.4**, and where the evidence stops. It is written for a public audience: host/session identifiers and machine-specific paths are intentionally omitted. (Version 1.0.1 is a license-only update of the verified 1.0.0 code.)

## Automated checks

Environment: DSH 0.3.0-rc.4 desktop profile on Windows, Electron 44.11.5 / Node 24.22.3, TypeScript 5.9.3.

```sh
pnpm run typecheck   # tsc -p tsconfig.json --noEmit
pnpm run build       # tsc -p tsconfig.json -> lib/
pnpm test            # 21 node:test cases
```

Results:

- **Type check:** pass.
- **Build:** pass; `lib/index.js`, `lib/core.js`, `lib/store.js`, and declarations are committed.
- **Tests:** **21/21 pass** (14 pure-logic tests + 7 in-memory DSH contract-flow tests), ~0.6 s. No LLM calls are used.

DSH’s Desktop ASAR ships JavaScript for host packages without `lib/types/*.d.ts`; the plugin’s `types/runtime-modules.d.ts` and `src/host-types.ts` therefore declare the exact narrow contracts the plugin uses, transcribed from the shipping 0.3.0-rc.4 sources. The test resolver hook maps `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-llm`, and `@deepseek-ai/schemastery` to the installed host packages, so real `defineTool` argument validation and output-schema validation are exercised.

### Pure-logic coverage (14)

- Secret redaction: `sk-…`, `DEEPSEEK_API_KEY=…`, `Authorization: Bearer …`, `password=…`, quoted `api_key`, JWTs, PEM private-key blocks, URL userinfo; ordinary “token budget/usage” prose is not masked; second pass is stable.
- Input validation/defaults: required/blank/oversized/mistyped fields; `archive_previous` default `false`; `auto_start` default `true`; strict `agents_snapshot` shape; title/goal secret redaction and count.
- Config range validation and defaults.
- Handoff id generation (sortable timestamp + old session id; filesystem-safe).
- Clean-session prompt (<1800 chars), marker parsing, instructions include `pending[0]`, path, bounded lookup and “do not call handoff again immediately”; ignores malformed/runtime-context markers.
- Markdown structure: all ten sections plus coordination snapshot and lookup guidance.
- Transcript extraction: user messages only from human source, assistant text only (no reasoning/tool-call duplicates), tool calls/results, todo/team updates, abnormal turn ends; runtime context skipped; inline secrets masked.
- Strict readback pagination: 80 lines across multiple pages without duplicates or gaps under a 1400-char cap; keyword search; tail window; out-of-range offset; a single 100,000-character line cannot exceed a 1000-char output.

### Contract-flow coverage (7)

The fake Host implements the exact services the plugin calls, and the real compiled plugin’s `defineTool` definitions are executed with argument and output schema validation.

1. **Happy path** — `/handoff` command injects a user message; `session_handoff` creates a session, applies title and inherited model, sends exactly one queue prompt shorter than 1800 chars and at least 8× smaller than the simulated old event JSON; artifacts, `.gitignore`, and ledger are complete; secrets are absent from every artifact/return value; old events are byte-identical; a second call is idempotent; `session_read_previous` default target, keyword, paging, tail window and limit rejection work; `session_list_handoffs` reports the chain; a depth-1 session is refused by `maxDepth=1` without creating anything; after the old turn ends, the deferred archive runs and both JSON and ledger become archived; deleting `index.json` rebuilds from `.handoff.json`; disposing the plugin removes tools/command/guidance.
2. **`auto_start: false`** — status `created`, no prompt, prompt returned; new session blank, title set, JSON records `auto_start:false`.
3. **Prompt delivery failure** — status `start_failed`, prompt returned, old session not archived.
4. **Explicit model override** — validated and written only to the new Agent’s `model/selection`; old model and create request unchanged.
5. **Invalid model** — rejected before files or session creation.
6. **Session creation failure** — handoff files remain with status `failed`, no new session id, old session intact and unarchived.
7. **Long title** — simulated DSH 80-byte normalization yields warnings; stored title equals actual accepted title.

## Real DSH host verification

The plugin was installed as a linked local bundle in a desktop profile of DSH 0.3.0-rc.4. (The plugin-manager `install_bundle` path hit the profile’s pre-existing pnpm store mismatch — `ERR_PNPM_UNEXPECTED_STORE` — so the local directory was linked and selected via the manager’s `set_bundle` operation after backing up the profile manifests. This is environment-specific operational detail, not part of the plugin.)

Observed after load:

- `plugin_manager list_plugins` reported the plugin row (`include:session-handoff`) as `enabled:true, fiberPhase:"active"`.
- `cordis_inspect` read the plugin’s Config schema with defaults: `.dsh/handoffs`, `maxDepth: 10`, `maxReadChars: 6000`, `maxReadLines: 80`, `writeGitignore: true`.
- The live tool list included `session_handoff`, `session_read_previous`, and `session_list_handoffs` with the full schemas.
- The current session’s system prompt contained the Session handoff guidance.
- A real disable → re-enable cycle via `set_bundle`: disable produced the guidance retirement notice and removed the Config entry; re-enable restored guidance and tool schemas (`application: "applied"` both ways). Final state: enabled.

### Real end-to-end smoke 1 — create and start

To avoid interrupting a main session, a disposable subagent session acted as the old session and called the real `session_handoff`. It used `auto_start:true`, `archive_previous:false`, and a pending item asking the new session to reply with one sentence and do nothing else.

- Result: `status: "started"`, `handoffDepth: 1`; a new ordinary session was created in the same workspace.
- Handoff files: `.handoff.md` (4,780 bytes) and `.handoff.json` (6,924 bytes), plus `.gitignore` and `index.json`.
- **Initial prompt: 890 characters.** It contained the `[Session Handoff v1] from_session=… handoffDepth=1` marker and the handoff path, and contained no old chat body.
- The new session’s first request: `request/header` lists the plugin tools; `model/selection` is the source session’s `{provider, model, reasoningEffort}` (inheritance verified); title is the requested title.
- The new session performed exactly: step 1, read the handoff file; step 2, reply with the requested confirmation; then `turn/end.reason.kind = "completed"`.
- Request usage: first step `inputTokens 19266 / outputTokens 239`, second `inputTokens 1649 / cacheReadTokens 19456 / outputTokens 9`. The 19k first-step matter is DSH’s fixed system prompt and tool definitions, not old history; new-session history contains only the ~890-char user prompt plus one handoff-file read.
- Old-session log file remained present; automated tests verify the plugin does not alter old event arrays. (The old session may append its own normal wrap-up events after the tool call; that is its own turn, not a plugin write.)
- **Size comparison:** the old session’s decoded log was **185,789 bytes** versus an **890-character** initial user prompt. The automated long-history fixture enforces prompt <1800 chars and at least 8× smaller than the old event JSON.
- Automatic coordination: `teamTasks` captured three completed Agent Teams tasks (owner, blockers, write scopes, descriptions), `capacity={running:1,limit:8}`; subagent tree was empty because the caller was a leaf; `warnings=[]`.

### Real end-to-end smoke 2 — deferred archive

A second disposable subagent called `session_handoff` with `archive_previous:true`, `auto_start:true`:

- Result when returned: `status: "started"`, `archive_state: "scheduled_after_turn_end"`, prompt 892 characters.
- After the old subagent turn ended, the deferred archive ran. Verified:
  - handoff JSON: `archive_state: "archived"`, `archived_previous: true`, `status: "started"`;
  - `index.json`: `archiveRequested:true, archivedPrevious:true, archiveState:"archived"`;
  - `session_list_handoffs`: entry showed `depth 1 | status started | archived=true`;
  - the old session’s log file still existed (64,960 bytes) — archive is not delete;
  - the new session read the handoff, replied with the requested confirmation, and completed its turn.

### Real bounded lookup calls

- `session_list_handoffs` returned both recorded chains with old/new ids, artifact paths, depth, status, and archive state.
- `session_read_previous` on the long main session with `keyword: "Session Handoff", tailLines: 5000, limit: 5` returned:
  - `17 candidate line(s)`, `returnedLines: 5`, `hasMore: true`, `nextOffset: 5`, `charLimited: false`, `secrets redacted during extraction: 23`;
  - envelope + text were ≤ 6000 characters.
- A bounded read of the new smoke session returned a 50-line window and 10 lines with `hasMore:true, nextOffset:10`.

## Not covered / limitations of this verification

- The **real-host** depth guard was configured at the default 10 and not driven to 10 links; depth refusal is covered by the controlled flow test with `maxDepth:1`. The guard reads the same ledger/marker data in both cases.
- Explicit model override, create failure, prompt delivery failure, and `auto_start:false` were exercised against the fake Host, not induced on a live model turn. The real smoke exercised inherited model, title, workspace creation, prompt start, deferred archive, and disable/re-enable.
- `/handoff` was registered through the real command service during load (otherwise plugin activation would report failure), and its handler was exercised with a realistic `CommandInvocation`; the slash command was not clicked through a browser UI in this verification.
- DSH has no subagent re-parent API; no attempt was made to move live children. Snapshots were captured and documented as facts for verification/rebuild.
- Plugin Manager icon/locale/detail rendering was checked structurally (valid JSON/XML, exported paths, schema-readable metadata) but not pixel-verified in a browser.
- Redaction is a best-effort pattern pass, not a guarantee. Do not put credentials in handoffs.

## Reproducing

1. Build and run `pnpm test` from a DSH 0.3.0-rc.4 shell (tests need `DSH_INSTALL_DIR`; they never call an LLM).
2. Install this directory as a DSH bundle, enable it, and ask an Agent to hand off; or call `/handoff`.
3. Inspect `.dsh/handoffs/` (artifacts, `index.json`, `.gitignore`) and the sidebar for the new session.
