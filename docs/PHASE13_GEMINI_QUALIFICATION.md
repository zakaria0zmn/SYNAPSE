# SYNAPSE Phase 13: Image Delivery, OS Isolation, Reliability & Parity

**Date:** 2026-12-18  
**Branch:** `qualification/phase13-gemini-isolation-and-delivery` (branched from `fd41a67`)  
**Sanitization:** Personal deployment hostnames, account identifiers, and credentials are intentionally omitted.  
**Production status:** Both persistent deployments (ChatGPT `owner` gateway and Gemini `workspace` gateway) remained operational and unmodified throughout Phase 13.

---

## 1. Phase 13 Summary Ledger

| Area | Status | Evidence Tier | Key Finding |
| --- | --- | --- | --- |
| Supported Gemini image delivery | **Assessed** | Researched + Phase 12 live-confirmed | Both Gemini Web & Android strip base64 MCP `type: "image"` blocks. `MCP Apps` (SEP-1865) is Gemini Enterprise-only. Remaining viable consumer path is a short-lived signed HTTPS image URL (`![alt](https://...)`) with strict TTL, revocation, and `nosniff` — **not enabled** yet to avoid exposing private files. |
| Genuine OS-level process isolation | **Evaluated** | Host-verified (read-only) | **WSL2** (`Linux 6.18.33.2-microsoft-standard-WSL2`, non-root uid `1000`, `/usr/bin/unshare`) is available non-interactively; Docker/Podman are absent. Default WSL2 automounts `/mnt/c` & `/mnt/d`, so true FS isolation requires explicit `--no-automount` or a dedicated bind-only mount namespace. |
| Auth expiry, stale reconnect, `revokeAll` | **PASS** | Automated-tested | `tests/phase13-reliability.test.ts` verified stale `client_id` returns `400 invalid_client` (no open redirect), fresh DCR completes PKCE `S256`, and `revokeAll()` immediately invalidates both access and refresh tokens. |
| Durable job recovery across restart | **PASS** | Automated-tested | Closing & reopening SQLite (`JobEngine`) preserved completed job status and `idemKey` deduplication (`deduplicated: true`, same `job.id`). |
| Coding-agent resource & budget limits | **PASS** | Automated-tested (mock agent) | Verified `agent_run` `timeoutMs` clamped to `exec.maxTimeoutMs` (`5,000 ms`) and output truncated at `exec.maxOutputBytes` (`truncated: true`). No paid credits consumed. |
| ChatGPT vs. Gemini feature parity matrix | **Completed** | Source-verified | Full 7-dimension parity matrix documented in Section 4. |

---

## 2. Gemini Image Delivery Options

1. **Base64 MCP `type: "image"` content blocks (current `workspace_image_read`):** Preserved at `content[0]` for image-capable clients, with companion `text` metadata fallback at `content[1]`. Consumer Gemini Web and Android **strip** `type: "image"`.
2. **MCP Apps (`ui://` HTML iframes, SEP-1865):** Officially supported in **Gemini Enterprise**, not consumer custom Connected Apps.
3. **Markdown HTTPS image URL (`![alt](https://...)`) via signed ephemeral route:** Consumer Gemini Web generally renders public HTTPS image URLs inline. Enabling this safely in SYNAPSE requires an explicit opt-in route (`/api/v1/preview/<hmac-token>`), short TTL (e.g., 60–300 s), single-file binding, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, revocation tie-in, and owner approval before exposing any workspace file over HTTPS URL.

---

## 3. OS-Level Process Isolation Assessment (Windows Host)

- **Current baseline:** `exec` and `agent_run` spawn directly via `Bun.spawn` under the gateway's Windows user account. Workspace `cwd` checks prevent gateway file-tool escapes, **not** shell/agent escapes.
- **Available host primitives:**
  - **WSL2 (`Ubuntu`)** — kernel `6.18.33.2-microsoft-standard-WSL2`, non-root uid `1000`, `/usr/bin/unshare` confirmed available non-interactively.
  - **`icacls.exe`** — ACL restriction primitive available on Windows.
  - **Docker / Podman** — **not installed**.
- **Recommended isolation path before expanding coding-agent privileges:**
  1. Do **not** blindly route `exec` through default `wsl.exe` (default automount exposes `/mnt/c` and `/mnt/d`).
  2. Require either a dedicated WSL2 distro/mount namespace with `automount.enabled = false` + explicit workspace bind mount, OR a Windows Job Object (`KILL_ON_JOB_CLOSE`, memory/process limits) paired with a restricted low-privilege Windows account/token.
  3. Keep `exec` and `agent_run` explicitly scoped and non-expanded until one of those OS boundaries is implemented and runtime-qualified.

---

## 4. ChatGPT (`site-owner/` + `owner`) vs. Gemini Chat (direct `/mcp` + `workspace`) Parity Matrix

| Feature | ChatGPT (`site-owner/` + `owner`) | Gemini Chat (direct `/mcp` + `workspace`) | Gap / Notes |
| --- | --- | --- | --- |
| **Adapter & Transport** | OpenAI-hosted Worker (`POST /mcp` → `POST /api/v1/tools/<name>`, 20 s timeout; `GET /mcp` → `405`) | Direct stateless Streamable HTTP `ALL /mcp`; `GET /mcp` SSE → `200` | ChatGPT adds a Worker trust boundary; Gemini hits the gateway directly |
| **Auth & Revocation** | `oai-authenticated-user-email === OWNER_EMAIL` + static scoped `BRIDGE_TOKEN` | OAuth 2.1 public DCR (6 redirect URIs), PKCE `S256`, HS256 JWT (3,600 s) + `refresh_token` | Gemini `Disconnect` skips `/oauth/revoke`; reconnect caches old `client_id`; concurrent tabs race DCR |
| **OS & Path Profile** | `accessProfile: "owner"` (full user paths; ignores `readOnly`/`allowExec`/`denyPatterns`) | `accessProfile: "workspace"` (jailed paths + symlink checks; gates enforced) | Neither profile has an OS process sandbox yet |
| **Tool Catalog** | **78** advertised (**73** gateway `owner` + **5** Worker; **79** with files flag) | **51** (`50` shared base + `workspace_image_read`) | **23** owner-only tools excluded (`git_*` 6, `goal_*` 2, `pdf_read` 1, `pdf_edit_pages` 1, `workflow_*` 7, `visual_*` 6) + conditional `opencode_session_status` |
| **File Transfer & Preview** | MCP App UI widgets (`ui://`), AES-GCM private downloads, attachment upload/export | `artifact_inspect` text preview in `content[0].text`; `workspace_image_read` metadata fallback in `content[1]` | Gemini consumer Web/Android strip base64 MCP `type: "image"` blocks |
| **Confirmations & Errors** | Worker surfaces `outcome: "unknown"` on timeout; `BRIDGE_ENABLED` gate | Inconsistent write confirmation prompts; `processSession` drops can show UI error after `HTTP 200` | Always keep `confirm: true`, `idempotency_key`, and `job_get` |
| **`oneOf` Schemas** | Both `inspect_batch` and `pdf_edit_pages` in owner catalog | `inspect_batch` live-verified `PASS` (0 warnings); `pdf_edit_pages` excluded | `pdf_edit_pages` remains untested live on Gemini |

*(Note: `docs/ARCHITECTURE.md` still cites pre-Phase 12 `workspace 50` count; the current `workspace` registry has `51` tools.)*

---

## 5. Verification Evidence

- `bun test tests/phase13-reliability.test.ts` → **`3 pass, 0 fail, 15 expect() calls`**
- `bun run typecheck` → **`tsc --noEmit` exit 0**
- **WSL2 read-only probe:** `Linux 6.18.33.2-microsoft-standard-WSL2`, uid `1000`, `/usr/bin/unshare` present.
- **No paid API credits consumed; no private files exposed; no execution privileges expanded.**
- **Remaining approval-gated items:** Signed ephemeral HTTPS image-preview route, OS-isolated execution wrapper (WSL2 `--no-automount` / Win32 Job Object + restricted token), live external coding-agent runs (`opencode`, `codex`, `agy`), and owner-profile live Gemini tests.
