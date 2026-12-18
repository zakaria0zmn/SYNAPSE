# Gemini Chat (Connected Apps) Compatibility Qualification

**Date:** 2026-12-18  
**Source candidate:** `development/phase07-native-agents` (`37e1ac1`)  
**Scope:** Restricted **lab-mode** live qualification (`--lab`, 4 tools: `ping`, `echo`, `get_counter`, `increment_counter`) plus offline 73-tool owner schema audit.  
**Production status:** **Unchanged.** `LocalBridgeOwnerParityDec07` (`127.0.0.1:65256`, `lab: false`) and its owner config/database were not modified or exposed to Gemini.

---

## 1. Existing Infrastructure Audit

Before introducing any new service or account, the existing Windows host setup was inspected:

- **Scheduled tasks:** `LocalBridgeOwnerParityDec07` (port `65256`) and `LocalBridgeTunnelOwnerParityDec07` (both `Ready` at audit start; owner gateway later started locally by the owner on `127.0.0.1:65256`).
- **Existing transport:** Signed **ngrok** binary (`ngrok.exe`) with private `agent.yml`, bound to the static free-tier HTTPS origin `https://landmass-ranked-tingling.ngrok-free.dev`.
- **Cloudflare Quick Tunnel check (`trycloudflare.com`):** Two Quick Tunnels (default QUIC and `--protocol http2`) registered successfully on `mad05`, but both hostnames returned `NXDOMAIN` (`Status: 3`) even from `cloudflare-dns.com` and `dns.google`.
- **Isolation strategy:** Reused the existing signed ngrok binary and HTTPS origin to route **only** to an isolated lab gateway on `127.0.0.1:8788` (`lab: true`, separate scratch config and SQLite database, disposable lab passphrase), leaving `127.0.0.1:65256` completely isolated.

---

## 2. Live End-to-End Verification (`gemini.google.com`)

Verified on a personal **Google AI Pro** account via `https://gemini.google.com/customize/connectors` (**`+ Custom`** → **`Connect to an MCP server`**), leaving `Client ID` and `Client secret` blank (automatic OAuth DCR). No source code changes to SYNAPSE were required.

### Captured Protocol Matrix (97 logged requests, secrets redacted)

| Stage | Observed Wire Exchange | Result |
| --- | --- | --- |
| Protected resource discovery | `HEAD /mcp` (`user-agent: Google`) → `401` + `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"` | **PASS** |
| Metadata discovery | `GET /.well-known/oauth-protected-resource/mcp` → `200`; `GET /.well-known/oauth-authorization-server` → `200` | **PASS** |
| Dynamic Client Registration | `POST /oauth/register` (`user-agent: OpenAuth`, **6** `googleusercontent.com` redirect URIs, `token_endpoint_auth_method: "none"`) → `201` (`client_id: Qruc5rwFKhTaG1xcjoYhzA`) | **PASS** |
| Authorization & consent | `GET /oauth/authorize` (`response_type=code`, `code_challenge_method=S256`, `scope=bridge.read bridge.write bridge.exec bridge.agent`, `resource=.../mcp`) → `200`; `POST /oauth/authorize` → `302` with `code` + `state` | **PASS** |
| Token exchange | `POST /oauth/token` (`grant_type=authorization_code`, PKCE `S256`, `resource=.../mcp`) → `200` (HS256 Bearer JWT, `expires_in: 3600`, `refresh_token` issued) | **PASS** |
| MCP initialization | `POST /mcp` (`initialize`, `protocolVersion: "2025-11-25"`, `clientInfo.name: "mcp"` during link and `"Gemini"` during chat) → `200`; `notifications/initialized` → `202`; `GET /mcp` (`text/event-stream`) → `200` | **PASS** |
| Tool discovery | `POST /mcp` (`tools/list`) → `200` (all 4 lab tools discovered; displayed under **Read only (3)**: `Ping`, `Echo`, `Get counter`; **Write/Delete (1)**: `Increment counter`) | **PASS** |
| Tool execution | `tools/call(ping)` → `200`; `tools/call(echo)` (`"synapse-gemini-e2e-verified"`) → `200`; `tools/call(get_counter)` → `200` (`0`); `tools/call(increment_counter)` → `200` (`2` rendered) | **PASS** |
| Extra scopes | Gemini requested exact server-advertised scopes (`bridge.read bridge.write bridge.exec bridge.agent`); no `offline_access` mismatch | **PASS** |
| ngrok interstitial | Bypassed automatically on backend `Google` / `OpenAuth` User-Agents; browser-UA HTML requests show the free-tier interstitial once during OAuth consent | **PASS (caveat)** |
| Token refresh (`refresh_token`) | `20:09:37.574Z` `POST /oauth/token` (`OpenAuth`, `grant_type=refresh_token`, `client_id=Qruc5rwFKhTaG1xcjoYhzA`, `resource=.../mcp`) → `200` (rotated access + refresh tokens), followed immediately by `tools/list` (`200`) and `tools/call(ping)` (`200`, zero re-auth/confirmation prompt) | **PASS** |
| Revocation / disconnect | Clicking **`Disconnect`** in Gemini Connected Apps disconnected the UI immediately (no confirmation modal), **but did NOT send `POST /oauth/revoke` to SYNAPSE**. Tokens stay valid server-side until expiry or explicit server-side revocation (`token revoke-all`). | **PASS (security caveat)** |

---

## 3. Evidence-Backed Findings & Edge Cases

1. **Duplicate DCR race across concurrent tabs/retries (`400 invalid_grant: Client/redirect mismatch`)**  
   During initial linking across two browser contexts, `POST /oauth/register` was called three times with identical `client_name` (`"Google"`) and identical `redirect_uris`, and SYNAPSE minted a new random `client_id` each time (`02kiU6pW...`, `P6N__2kN...`, `Mv4hK8j6...`). Submitting the consent page bound to `P6N__2kN...` while Google's backend used `Mv4hK8j6...` failed with `400 Client/redirect mismatch`. Retrying from a single tab succeeded immediately.  
   *Future client-independent improvement:* consider optional deterministic/idempotent client matching on identical `(client_name, sorted redirect_uris)` or shorter stale-session tolerance without weakening redirect URI validation.

2. **UI error ≠ backend failure (validates SYNAPSE idempotency contract)**  
   At `19:43:13.674Z`, `POST /mcp tools/call(increment_counter)` (`id: "eaab3dd5-2"`) returned `HTTP 200` with clean JSON (`{"result":{"content":[{"type":"text","text":"{\n  \"ok\": true,\n  \"counter\": 1\n}"}],"structuredContent":{"ok":true,"counter":1},"isError":false},"jsonrpc":"2.0","id":"eaab3dd5-2"}`), yet Gemini's chat UI displayed a generic error (*"I'm having a hard time fulfilling your request"*). A subsequent retry at `19:49:16.078Z` returned `counter: 2`. The discrepancy occurred on the Gemini web client/streaming layer (browser observed `net::ERR_ABORTED` / `ERR_QUIC_PROTOCOL_ERROR.QUIC_TOO_MANY_RTOS` on `processSession`), not on SYNAPSE.  
   *Implication:* Never relax SYNAPSE's `idempotency_key` / `job_get` polling guidance for Gemini; clients must treat chat-UI errors on mutating calls as **unknown outcome**.

3. **Confirmation prompts do NOT enforce per-tool write protection**  
   Although Gemini's connector detail page lists all 4 tools as **`Always ask`** (with `Increment counter` under **Write/Delete (1)**), in practice:
   - The **first** tool invocation per chat (`ping`, read-only) showed an inline `Allow` / `Deny` prompt.
   - After `Allow` was clicked once in that chat, subsequent calls — **including `increment_counter`** — executed **without** a separate write confirmation dialog.  
   *Security implication:* Do **not** rely on Gemini's confirmation UI to gate destructive tools. SYNAPSE's server-side scopes, `accessProfile` boundaries, and explicit `confirm: true` parameters (`fs_delete`, `proc_kill`) remain mandatory.

4. **Cosmetic & UX observations**
   - Gemini displayed the app name as **`Local Bridge`** (from `serverInfo.name: "local-bridge"` in `src/mcp/server.ts`).
   - The `@Local Bridge` autocomplete entry rendered a broken icon placeholder (no icon metadata published).
   - Asking Gemini in Turn 1 to call three tools at once before the initial `Allow` caused a spurious *"tools aren't available in this session"* reply; single-tool turns succeeded cleanly.
   - `GET /mcp` with `Accept: text/event-stream` is sent immediately after `notifications/initialized` and returned `200` under the stateless transport.

---

## 4. Catalog Size, `oneOf` Schema Audit & Profile Matrix

### Catalog Token Footprint (`tools/list` JSON)

| Profile | Tools | Serialized Bytes | Approx. Tokens | `oneOf` Tools |
| --- | --- | --- | --- | --- |
| `lab` | `4` | `1,523` B | ~`381` | *(none)* |
| `workspace` | `50` | `48,048` B | ~`12,012` | `inspect_batch` |
| `owner` | `73` | `65,889` B | ~`16,473` | `inspect_batch`, `pdf_edit_pages` |

Moving from `lab` (4 tools) to `workspace` (50 tools) is a **31x** increase (~12k tokens per discovery turn), and `owner` (73 tools) is **43x** (~16.5k tokens). An optional client-independent tool-subset filter (e.g., core `fs` + `exec`/`job` + `git`) would provide a measurable token reduction without duplicating gateways.

### Exact `oneOf` Schema Findings (MCP SDK `tools/list` & Zod v4)

- `inspect_batch` (`2,570` B, read-only) and `pdf_edit_pages` (`1,166` B, destructive) emit JSON Schema **`draft-07`** via the MCP SDK with **`oneOf`**, **`const`** discriminators (`"read"`, `"stat"`, `"list"`, `"grep"`, `"git"`, `"remove"`, `"insert"`), and **`additionalProperties: false`** inside every branch.
- `inspect_batch` also emits `maximum: 9007199254740991` (`Number.MAX_SAFE_INTEGER`) on `offset`.
- **71 / 73** owner tools are flat JSON Schema with zero `anyOf`, `oneOf`, `$ref`, `patternProperties`, or >1,000-char descriptions.
- Both `oneOf` tools should be validated live against Gemini's Connected Apps schema parser before enabling them in production; if Gemini rejects `oneOf`/`const`, prefer a client-independent schema simplification over a Gemini-only adapter.

### Isolated Workspace-Profile Matrix (`MCP-Protocol-Version: 2025-11-25`)

Verified locally against disposable `workspace`-profile fixtures (no owner access):

| Check | Result |
| --- | --- |
| `tools/list` (`workspace` profile) | **PASS** (50 tools, HTTP `200`, `draft-07` + `oneOf` + `const` confirmed) |
| `bridge_info`, `fs_list`, `fs_read`, `fs_write`, `fs_edit`, `grep` | **PASS** |
| `inspect_batch` (`stat` + `grep` `operations`) | **PASS** |
| `artifact_inspect` (`compute_sha256: true`), `artifact_register`, `artifact_list` | **PASS** (underlying file preserved) |
| `exec` `idempotency_key` deduplication (replayed twice) | **PASS** (returned identical `job_id`: `ac516a72-4800-4ce1-8149-69ea9682e115`) |
| `job_get` polling after fresh `initialize` (simulated reconnect) | **PASS** (`status: "succeeded"`) |
| Read-only token calling `fs_write` / `exec` | **BLOCKED** (`isError: true`) |
| `fs_delete` without `confirm: true` | **BLOCKED** (`isError: true`) |
| `fs_delete` with `confirm: true` | **PASS** |
| Absolute path escape (`C:\Windows\win.ini`) | **BLOCKED** (`isError: true`) |

### Regression Coverage

Added `Auth service - multi-redirect public DCR compatibility (Gemini Connected Apps)` in `src/auth/service.test.ts` covering 6-URI public DCR (`token_endpoint_auth_method: "none"`), PKCE `S256` authorization with exact SYNAPSE scopes and `/mcp` resource binding, `authorization_code` exchange, `refresh_token` rotation (invalidating the prior access token), and RFC 7009 `/oauth/revoke` denial. Verified with:

- `bun test src/auth/service.test.ts` → **`51 pass, 0 fail, 197 expect() calls`**
- `bun run typecheck` → **`tsc --noEmit` exit 0**

---

## 5. Architectural Decisions & Integration Limitations

### Explicit Client Integration Limitations (NOT Security Qualifications)
The following three observed Gemini Chat behaviors must be treated as client limitations:
1. **UI error ≠ backend failure:** Gemini displayed an error after `increment_counter` returned `HTTP 200`. Mutating operations must always use `idempotency_key` and `job_get` verification.
2. **Inconsistent write confirmation:** `Always ask` on `Write/Delete` tools was bypassed after allowing `ping` once in the chat. Server-side scopes, `accessProfile` confinement, and `confirm: true` remain mandatory.
3. **Disconnect does not revoke server-side:** Clicking `Disconnect` in Gemini never calls `POST /oauth/revoke`. Revoke tokens server-side (`token revoke-all`) when ending access.

### Architectural Decisions
- **No ChatGPT-style Worker adapter or separate Gemini gateway needed:** Gemini connects directly to the gateway's standard `/mcp` + OAuth 2.1 surface. `site-owner/` remains ChatGPT-only.
- **Keep client-specific logic minimal:** No Gemini-specific branches were added to `src/auth/`, `src/mcp/`, or `src/tools/`.
- **Coordination:** `README.md` is left untouched to avoid conflicting with Izak's independent README, onboarding, and visual presentation work.

## 6. Live 50-Tool `workspace`-Profile Qualification (Authorized Window)

Executed against an isolated `workspace`-profile gateway (`127.0.0.1:8789`, separate SQLite DB, disposable `fixture` workspace; production `127.0.0.1:65256` kept untouched) via the existing signed ngrok origin (`https://landmass-ranked-tingling.ngrok-free.dev`). **78 requests logged** (secrets redacted).

### Discovery, Reconnection & `oneOf` Results
- **Reconnection finding:** Clicking **`Connect`** on a disconnected custom app entry in Gemini **reuses the cached `client_id` (`Qruc5rwFKhTaG1xcjoYhzA`) without re-running DCR**, returning `400 {"error":"invalid_client","error_description":"Unknown client"}` against a fresh database. Deleting and re-adding the custom app triggered a fresh DCR (`client_id: 7lqBl_4jPgla0xVKq3ddNg`) and succeeded immediately.
- **50-tool catalog accepted cleanly:** `POST /mcp tools/list` (`47,160` B) completed in **`46 ms` cold / `5–8 ms` warm**. Gemini accepted all **50 tools** with **0 schema warnings** (`Read only: 26`, `Write/Delete: 24`), including **`inspect_batch`** (`draft-07` + `oneOf` + `const`).

### Live Tool Executions in Gemini Chat

| Tool | Latency | Confirmation Prompt | Result |
| --- | --- | --- | --- |
| `bridge_info` | `2–11 ms` | None | **PASS** (`access_profile: "workspace"`, `fixture` workspace) |
| `fs_read` (`README-fixture.txt`) | `21 ms` | None | **PASS** (`GEMINI-WS-ALPHA-2026`) |
| `inspect_batch` (**`oneOf` live test**: `stat` + `grep`) | `228–429 ms` | None | **PASS** (first attempt, both ops returned) |
| `artifact_inspect` (`sample.png`, `compute_sha256: true`) | `8 ms` | None | **PASS** (`image/png (99%)`, SHA-256 verified) |
| `fs_write` (`gemini-live.txt`, `"phase11-live-ok"`) | `17 ms` | Per-tool `Allow` prompt | **PASS** (15 B written & verified on disk) |
| `exec` (`Write-Output 'gemini-ws-live-ok'`) | `265 ms` | `Allow once` prompt | **PASS** (`job 2d29b221-…`, `status=succeeded exit=0`) |
| `fs_read` (`C:\Windows\win.ini`) | `4 ms` | None | **BLOCKED** (`"absolute paths are not allowed; use a path relative to the workspace"`) |

### Tool-Filtering Evaluation
**Not warranted at 50 tools.** Gemini accepted the entire 47,160 B catalog with zero warnings, selected the intended tool on every prompt, and completed `tools/list` in 5–8 ms warm. Defer optional tool filtering unless owner mode (73 tools) or future growth demonstrates a concrete selection or latency regression.

### Cleanup & Production Restoration Proof
- Temporary workspace OAuth credentials revoked (`auth.revokeAll()`).
- Test gateway (`127.0.0.1:8789`) and temporary ngrok stopped (`8789 listener count: 0`).
- `LocalBridgeTunnelOwnerParityDec07` restarted (`State=4 Enabled=True`); `LocalBridgeOwnerParityDec07` stayed running (`State=4 Enabled=True`).
- Public `GET /health` confirmed original production gateway: `{"ok":true,"service":"local-bridge","lab":false,"uptime_s":9552}`.

### Remaining Items Requiring Separate Device / Authorization
- **Owner-mode `pdf_edit_pages` (`oneOf`) & native MCP image (`visual_image_read`) in-chat rendering:** Both are owner-only tools in `src/tools/index.ts`; deferred to **Phase 12** under explicit authorization (unrestricted owner access was not exposed during Phase 11).
- **Note on Gemini web UI streaming:** `processSession` still occasionally drops (`net::ERR_ABORTED`), requiring a page reload to display completed server responses — treat UI errors on mutating calls as unknown outcomes.

---

## 7. Persistent Dual-Integration Deployment & Android 9/9 Acceptance

### Dual Persistent Integrations (Verified Coexisting Live)

| Integration | Public HTTPS Origin | Local Gateway | Profile / Isolation | Verified Live State |
| --- | --- | --- | --- | --- |
| **Gemini Workspace** | `https://zakaya.tail6f9e6b.ts.net/mcp` (Tailscale Funnel, no interstitial) | `127.0.0.1:65257` (`SYNAPSE Gemini.lnk`, `SYNAPSE.ico`) | `workspace` (`gemini` root, 50 tools, separate DB & Argon2id passphrase) | `GET /health` `200` (`uptime_s: 690`), `POST /mcp` unauth `401` |
| **ChatGPT Production** | `https://landmass-ranked-tingling.ngrok-free.dev/mcp` (ngrok) | `127.0.0.1:65256` (`LocalBridgeOwnerParityDec07`) | `owner` (unchanged, separate DB & Argon2id passphrase) | `GET /health` `200` (`uptime_s: 12366`), `POST /mcp` unauth `401` |

Cross-gateway isolation was verified directly: tokens minted by the Gemini workspace gateway (`65257`) are rejected with `401` by the ChatGPT production gateway (`65256`).

### Gemini Android Workspace Acceptance (Owner-Reported: `9 / 9 PASS`)
- **Result:** Owner reported **`9 / 9`** workspace acceptance checks passed on the **Gemini Android app** connected to the persistent `workspace` gateway (`https://zakaya.tail6f9e6b.ts.net/mcp`).
- **Observed gap:** Missing inline **artifact image preview** in Gemini Chat responses.

### Missing Artifact Preview Root Cause (Source-Verified)
1. `artifact_inspect` (`src/artifacts/inspect.ts`) returns **metadata + bounded text preview only** (`preview: { text, bytes, truncated, encoding, untrusted: true } | null`). For binary/image files such as PNGs, `preview` is always `null` — no MCP `image` content block is emitted.
2. `visual_image_read` (`src/tools/visual.ts`, `src/tools/index.ts`) emits native MCP image content, but is restricted to **`accessProfile === "owner"`**, so the 50-tool `workspace` profile does not expose any image-returning tool.
3. `visual_image_preview` exists only inside the ChatGPT `site-owner/` Worker plugin, which direct `/mcp` Gemini connections do not use.

---

## 8. Phase 12 Preparation (Next Qualification Phase)

Planned scope preserving existing authorization and profile boundaries:

1. **Workspace-safe artifact image preview evaluation:** Determine whether a bounded, read-only, workspace-confined image-read tool (returning native MCP `content: [{ type: "image", data, mimeType }]` with magic/size/symlink checks) renders inline in both Gemini Web and Gemini Android without granting owner access.
2. **Coding-agent integration (`agent_run` / `nativeAgents`):** Qualify durable job lifecycle, `idempotency_key` replay protection, output paging (`job_get`), and error/cancellation handling through Gemini Chat with strict workspace confinement.
3. **Owner-profile capability qualification (explicit approval required):** Test `pdf_edit_pages` (`oneOf`), `visual_image_read`, Git inspection, and workflow tools against disposable fixtures under explicit scoped authorization — keeping `confirm: true`, server-side scopes, and explicit revocation mandatory.
4. **Git reconciliation note:** GitHub `main` (`5891efb`) tracks the public/self-hosted SYNAPSE edition without `docs/ROADMAP.md` or `src/auth/service.test.ts`; Phase 11 docs are reconciled onto branch `qualification/phase11-gemini-android-reconciled` off `5891efb` with `README.md` untouched to preserve Izak's work.
