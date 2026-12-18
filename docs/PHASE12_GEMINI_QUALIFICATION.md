# SYNAPSE Phase 12: Gemini Capability Expansion & Runtime Qualification

**Date:** 2026-12-18  
**Branch:** `qualification/phase12-gemini-expansion` (branched from `3601c9c`)  
**Scope:** Artifact text preview defect fix, image delivery evaluation, workspace security & isolation audit, bounded coding-agent (`agent_run` / `nativeAgents`) qualification, owner-only tool inventory, and concurrent dual-deployment health verification.  
**Sanitization:** Personal deployment hostnames, account identifiers, and credentials are intentionally omitted.

---

## 1. Campaign Ledger

| Objective | Status | Classification | Evidence |
| --- | --- | --- | --- |
| Artifact text preview absent in `content[0].text` | **COMPLETED** | Implemented + automated-tested | Fixed `render()` in `src/artifacts/inspect.ts`; regression tests pass (`tests/phase12-gemini.test.ts`, `tests/artifacts.test.ts`) |
| Native MCP image delivery evaluation | **COMPLETED** | Automated-tested (owner gate preserved) | `readImageForMcp` emits valid `{ type: "image", data, mimeType }` blocks (`transport: "mcp_image_block"`); `visual_image_read` remains owner-only pending explicit approval |
| Workspace security & process-isolation audit | **COMPLETED** | Source-verified | Documented exact server-side controls vs. missing OS process sandbox (see Section 3) |
| Coding-agent (`agent_run` / `nativeAgents`) qualification | **COMPLETED** | Automated-tested (mock agent) | Scope check, confined `cwd`, stripped `BRIDGE_*` env, `idempotency_key` dedup, conflict error, non-zero exit handling, and `job_cancel` verified in `tests/phase12-gemini.test.ts` |
| Owner-only tool inventory (23 tools) | **COMPLETED** | Source-verified | Exact 6-module inventory completed; only `pdf_edit_pages` uses `oneOf` (`z.discriminatedUnion`) |
| Concurrent dual-deployment stability | **COMPLETED** | Runtime-qualified | Both persistent gateways returned HTTP `200` on `/health` concurrently with separate ports, DBs, and Argon2id passphrases |
| Live `artifact_inspect` text preview on Gemini Web/Android | **PENDING** | Unverified (requires restart/deploy) | Running persistent gateway uses the prior release until updated/restarted with the fix |
| Workspace-scoped image-read tool (`visual_image_read` parity) | **APPROVAL REQUIRED** | Blocked on explicit approval | Deliberately did **not** expose `visual_image_read` in `workspace` profile without owner authorization |
| Live paid/external coding-agent runs (OpenCode / Codex / Antigravity) | **APPROVAL REQUIRED** | Blocked on explicit approval | CLIs detected locally (`opencode`, `codex`, `agy`, `gemini`); only deterministic mock agent executed |
| Owner-only live testing (`pdf_edit_pages`, Git, workflows) | **APPROVAL REQUIRED** | Blocked on explicit approval | Preserved strict `owner` vs. `workspace` profile separation |

---

## 2. Artifact Text Preview Defect & Image Delivery

### Root Causes Found (`src/artifacts/inspect.ts`)
1. **Compact `text` never included `preview` (PRIMARY):** `render()` (`src/artifacts/inspect.ts:604-625`) only returned one summary header line per file. Even when callers passed `preview_bytes > 0`, `value.preview` only lived in `structuredContent` — so clients displaying `content[0].text` (such as Gemini Android) never rendered the preview.
2. **Default `preview_bytes` is `0`:** Calling `artifact_inspect` without `preview_bytes` intentionally returns `preview: null`.
3. **8,192-byte per-item `structuredContent` cap:** Requesting very large `preview_bytes` (e.g., `~7500+`) causes `JSON.stringify(entry)` to exceed `8192` bytes, stripping `preview` and setting `preview_omitted: true` (`src/artifacts/inspect.ts:691-703`).
4. **NUL-byte check precedes UTF-16 BOM detection:** `textDetails()` (`src/artifacts/inspect.ts:407`) marks any prefix containing `0x00` (including UTF-16 text) as binary with `preview: null`.

### Fix Applied
Updated `render()` in `src/artifacts/inspect.ts` to append the bounded preview text directly inside `content[0].text` when `value.preview` is non-null:
```
[untrusted text preview (<bytes> B, <encoding>[, truncated])]
<preview text>
```
Binary files and `preview_bytes: 0` remain unchanged (no preview emitted).

### Native MCP Image Delivery
- `readImageForMcp` (`src/visual/image.ts:116-158`) enforces secret-file exclusion, regular single-link non-symlink validation, container/magic checks (`png`, `jpeg`, `gif`, still `webp`), size caps, and emits `{ type: "image", data, mimeType }` alongside `structuredContent.transport = "mcp_image_block"`.
- `src/mcp/server.ts:39-43` forwards `result.content` verbatim.
- `visual_image_read` remains **owner-only** (`src/tools/index.ts:54`). ChatGPT's `site-owner/` image delivery path is untouched.

---

## 3. Workspace Security & Process Isolation Boundaries

- **Enforced server-side (verified):**
  - `workspace` profile `cwd` and file-tool paths reject absolute paths, `..` traversal, NUL bytes, and symlink/reparse escapes (`src/util/paths.ts`).
  - Scope checks (`bridge.read`, `bridge.write`, `bridge.exec`, `bridge.agent`) run centrally in `executeTool` (`src/tools/index.ts:92-103`).
  - `fs_delete` and `proc_kill` require explicit `confirm: true` regardless of client UI prompts.
  - `JobEngine.childEnv` uses a strict env allowlist (does **not** inherit `BRIDGE_*` vars unless explicitly configured in `exec.env`).
- **NOT enforced (do NOT claim full OS sandbox):**
  - `Bun.spawn` executes shells (`exec`) and coding agents (`agent_run`) directly under the **gateway's Windows user account**.
  - `cwd` confinement does **not** prevent an arbitrary shell command or agent from reading/writing files outside the workspace accessible to that Windows user.
  - `exec.denyPatterns` matches only raw command text (on `agent_run`, only the 160-char preview string, not the full prompt/argv).
  - No AppContainer, restricted token, CPU/memory quota, or Windows Job Object containment is enforced on child shells.

---

## 4. Coding-Agent Architecture (`agent_run` & `nativeAgents`)

- **`agent_run` (`src/tools/agents.ts`):** Requires `bridge.agent`; runs configured CLI commands as durable `JobEngine` jobs (`timeoutMs` clamped to `exec.maxTimeoutMs`, default `900_000`; `wait_ms` capped at `120_000`; shares `exec.maxConcurrent` and `exec.maxOutputBytes`).
- **Deduplication & conflict protection:** `idempotency_key` deduplicates exact replays (`deduplicated: true`, same `job_id`) and rejects mismatched prompts (`idempotency_conflict`).
- **Cancellation:** `job_cancel` cancels queued jobs or kills running process trees (`taskkill /PID <pid> /T /F` on Windows).
- **Recursion:** No explicit recursion-depth marker exists; protection relies on `JobEngine.childEnv` omitting `BRIDGE_*` auth material.
- **`nativeAgents` adapters:**
  - `opencode_session_status` (`src/tools/opencode.ts`, `src/agents/opencode-readonly.ts`): Wired owner-only read-only metadata observer pinned by `grantIdSha256` + `registrationSha256` + unrevoked bypass token check.
  - `src/agents/codex-readonly.ts`: Standalone read-only JSON-RPC metadata client (not yet wired to a tool or `config.ts`).
  - **Antigravity:** No native SYNAPSE adapter implemented yet.
- **Locally installed CLIs detected:** `opencode.exe`, `codex.ps1`, `agy.exe`, `gemini.ps1` (none executed against live APIs during this campaign).

---

## 5. Owner-Only Capability Inventory (23 Tools)

Registered only when `accessProfile === "owner"` (`src/tools/index.ts:54`):
- **`git` (6):** `git_repo_info`, `git_status`, `git_log`, `git_diff`, `git_worktrees`, `git_staged_summary`
- **`goals` (2):** `goal_exec`, `goal_stop`
- **`pdf` (1):** `pdf_read`
- **`pdf-edit` (1):** `pdf_edit_pages` *(only owner-only tool using `oneOf` via `z.discriminatedUnion`)*
- **`workflows` (7):** `workflow_validate`, `workflow_submit`, `workflow_get`, `workflow_list`, `workflow_events`, `workflow_cancel`, `workflow_resume`
- **`visual` (6):** `visual_session_open`, `visual_session_get`, `visual_session_list`, `visual_session_events`, `visual_session_close`, `visual_image_read`
- *(Conditional)* `opencode_session_status` when `accessProfile === "owner"` and `nativeAgents.opencode` is configured.

All 22 other owner-only tools compile without `oneOf`, `anyOf`, or `$ref`.

---

## 6. Verification Evidence

- `bun test tests/phase12-gemini.test.ts src/auth/service.test.ts` → **`54 pass, 0 fail, 221 expect() calls`**
- `bun test tests/artifacts.test.ts tests/workflow-artifact-recovery.test.ts` → **`23 pass, 0 fail, 389 expect() calls`**
- `bun run typecheck` → **`tsc --noEmit` exit 0**
- **Concurrent dual-gateway runtime check:** Both persistent gateways (`workspace` on Tailscale Funnel and `owner` on ngrok) returned `HTTP 200` (`lab: false`) simultaneously with zero cross-interference.
