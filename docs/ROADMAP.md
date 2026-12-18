# SYNAPSE engineering roadmap

This tracker preserves the phase sequence from the December 8, 2026 Local Bridge Engineering Master Plan. It separates historical reports from fresh evidence. It does not change release scope or authorize deployment.

| Phase | Original objective | Current checkpoint |
| --- | --- | --- |
| 00 | Baseline reconciliation | The private source baseline was imported at f0bcb3d. The Windows development checkout and its prior Git history were preserved separately. |
| 01 | Performance optimization | Historical short-operation comparisons exist. Repeat matched baseline measurements before claiming a current speed advantage. |
| 02 | Reliability and recovery | The late-receipt recovery regression passed on Windows: 30 focused tests, 349 assertions, with native workers enabled. |
| 03 | Developer intelligence | Foundational source is present in the imported baseline. No fresh full-phase acceptance asserted here. |
| 04 | Artifact management | Foundational source is present in the imported baseline. No fresh full-phase acceptance asserted here. |
| 05 | Durable workflows | Foundational source is present in the imported baseline. Hosted compatibility stays a separate gate. |
| 06 | Visual, browser and desktop interaction | [Combined source](../research/phase06c/acceptance-matrix.md) passed 125 selected offline tests. The changed Windows kit, concurrency and fresh owner-visible Windows and Android trials are unqualified. |
| 07 | Coding-agent delegation | Durable receipts and allowlisted typed artifact handoffs now pass offline. Provider session integration and real usage evidence remain open. |
| 08 | User experience | Read-only local health diagnostics and runbook improved; seven local tests passed. Hosted UX acceptance remains open. |
| 09 | Advanced infrastructure | Display-only identity fixture passed 41 assertions. Actual device enrollment, routing and controls were not added. |
| 10 | Final release qualification | Synthetic Windows baseline passed 102 observations with 206 native scans and verified cleanup. Matched multi-browser load, installed recovery, and hosted PC/Android acceptance remain separate gates. |
| 11 | Multi-client MCP compatibility (Gemini Chat) | **Qualified for scoped `workspace`-profile daily use.** Lab-mode (4 tools), live 50-tool `workspace` web (`tools/list` 47,160 B / 5–8 ms warm / 0 warnings, `inspect_batch` `oneOf`, `artifact_inspect` SHA-256, `fs_write`, `exec`, confinement block, live `refresh_token`), **persistent dual-integration deployment** (Tailscale Funnel `zakaya.tail6f9e6b.ts.net` + ChatGPT ngrok), and **owner-reported Gemini Android `9/9` workspace acceptance** passed. Client caveats: UI stream drops after HTTP `200`, inconsistent write prompts, `Disconnect` not calling `/oauth/revoke`, reconnect caching `client_id`. Missing inline artifact preview root cause confirmed (`artifact_inspect` is text/metadata-only; `visual_image_read` is owner-only). See [Gemini compatibility](GEMINI_COMPATIBILITY.md). |
| 12 | Coding-agent & owner-profile Gemini qualification | **Web + Android workspace qualification complete.** Redeployed persistent `workspace` gateway (51 tools, ChatGPT production untouched): **both Gemini Web and Android** stayed authenticated across restart, **live-verified `artifact_inspect` full 96 B UTF-8 text preview**, and **live-verified `workspace_image_read` metadata fallback** (`image/png`, `188 B`, SHA-256) while confirming both consumer surfaces strip native MCP `type: "image"` blocks. Official alternatives noted (`MCP Apps` SEP-1865 is Enterprise-only; short-lived signed HTTPS URL/`resource_link` is future consumer path). Host isolation audit: WSL2 (`Ubuntu`) & `icacls.exe` available (no Docker/Podman); CLIs present: `opencode v2.4.2`, `codex-cli 0.172.0`, `agy 1.5.25`. Tests: `28/28`, `54/54`, `sync-owner-catalog.ts --check` `73 tools`, `tsc --noEmit` exit 0. External agent runs and owner-only live checks remain approval-gated. See [Phase 12 report](PHASE12_GEMINI_QUALIFICATION.md). |
| 13 | Image delivery, OS isolation, reliability & parity | **Prototypes & 84/84 regression suite passing.** Implemented standalone opt-in `src/visual/signed-preview.ts` (HMAC-SHA256, TTL, revocation, `nosniff`, `no-store`; not live-exposed yet); proved non-root WSL2 `unshare --user --map-root-user --net` & `--pid --fork --mount` isolation (`mnt_c=EXPOSED` baseline documented); fixed `docs/ARCHITECTURE.md` `workspace 51` count; expanded `tests/phase13-reliability.test.ts` (interrupted running job recovery, stale `client_id`, `revokeAll()`, `timeoutMs`/`maxOutputBytes` resource limits distinct from financial spend caps). Suite: `84/84` (`510 expect()`), `sync-owner-catalog.ts --check` `73 tools`, `tsc --noEmit` exit 0. Both persistent deployments untouched. See [Phase 13 report](PHASE13_GEMINI_QUALIFICATION.md). |

The private fixture's raw-input checks passed offline. Rebuild and verify the Windows candidate separately from the private connector's operator, consent and revocation controls. Neither grants production access. Independent offline work in phases 07–10 can proceed without expanding scope. See [release gates](RELEASE_GATES.md).

Each verified milestone gets its own commit and verified push to a private branch. Do not deploy, merge the qualification branch, or copy runtime secrets as part of roadmap work.

## Phase 08 follow-up

### Live worker status

**Planned.** Add a read-only, owner-only SYNAPSE view that updates when work is
assigned, starts, blocks, finishes or is interrupted. Show the active count,
each worker's assigned task and state, and the last confirmed update, on both
phone and desktop. Status reporting must not delay task handoffs.

Use authenticated status events from SYNAPSE-managed workers or explicitly
supported integrations. Do not claim that external Dot or Codex subagents are
visible unless an authorized status source is available. Distinguish zero active
workers from stale or unavailable status. Do not expose prompts, secrets, job
output, or execution controls in this view.

Acceptance: observe count and task changes without a manual refresh; test
disconnect, reconnect and delayed events; confirm stale or inaccessible data
cannot look live and an unauthorized viewer cannot read the view.
