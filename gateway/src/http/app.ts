import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { Hono } from "hono";
import type { Database } from "bun:sqlite";
import type { AuthService, Principal } from "../auth/types.ts";
import { verifyPassphrase } from "../auth/service.ts";
import { createDashboardSessions, DASHBOARD_SESSION_TTL_SECONDS } from "../auth/dashboard-sessions.ts";
import type { BridgeConfig } from "../config.ts";
import type { JobEngine } from "../jobs/engine.ts";
import type { WorkflowEngine } from "../workflows/engine.ts";
import { executeTool } from "../tools/index.ts";
import type { ToolDef } from "../tools/types.ts";
import { handleMcpRequest } from "../mcp/server.ts";
import { appendAudit, readCounter } from "../db.ts";
import { privateFileEndpoint } from "./private-file.ts";

export interface AppDeps {
  config: BridgeConfig;
  db: Database;
  engine: JobEngine;
  auth: AuthService;
  tools: Map<string, ToolDef>;
  workflows?: WorkflowEngine;
  enablePrivateFiles?: boolean;
}

const MAX_BODY = 16 * 1024 * 1024;
const BRIDGE_TRACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function timingWindowOpen(dataDir: string, now: number): boolean {
  try {
    const raw = readFileSync(join(dataDir, "trace-until.txt"), "utf8").trim();
    if (!/^\d{13}$/.test(raw)) return false;
    const end = Number(raw);
    return end > now && end - now <= 30 * 60_000;
  } catch {
    return false;
  }
}

function escapeHtml(value: unknown): string {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function bearer(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function clientIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip") ??
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    req.headers.get("x-real-ip") ??
    "unknown"
  );
}

export function createApp(deps: AppDeps): Hono {
  const { config, db, engine, auth, tools, workflows } = deps;
  const startedAt = Date.now();
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    if (config.publicUrl.startsWith("https://")) {
      c.header("Strict-Transport-Security", "max-age=31536000");
    }
  });

  app.get("/health", (c) =>
    c.json({ ok: true, service: "local-bridge", lab: config.lab, uptime_s: Math.round((Date.now() - startedAt) / 1000) }),
  );

  // ---- OAuth 2.1 authorization server surface -------------------------------
  app.all("/.well-known/*", async (c) => (await auth.handle(c.req.raw)) ?? c.notFound());
  app.all("/oauth/*", async (c) => (await auth.handle(c.req.raw)) ?? c.notFound());

  async function requireAuth(c: Context, requiredScope?: string): Promise<Principal | Response> {
    const token = bearer(c.req.raw);
    const principal = token ? await auth.verify(token) : null;
    if (!principal || principal.scopes.length === 0) {
      c.header(
        "WWW-Authenticate",
        `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp"`,
      );
      return c.json({ error: "unauthorized", category: "authentication_failed" }, 401);
    }
    if (requiredScope && !principal.scopes.includes(requiredScope)) {
      return c.json({ error: "forbidden", category: "permission_denied", detail: `missing scope ${requiredScope}` }, 403);
    }
    return principal;
  }

  // ---- MCP ------------------------------------------------------------------
  app.all("/mcp", async (c) => {
    const authResult = await requireAuth(c);
    if (authResult instanceof Response) return authResult;
    const length = Number(c.req.header("content-length") ?? 0);
    if (Number.isFinite(length) && length > MAX_BODY) return c.json({ error: "body too large" }, 413);
    return handleMcpRequest(c.req.raw, {
      tools,
      principal: authResult,
      baseContext: { db, config, engine, workflows, remote: clientIp(c.req.raw) },
    });
  });

  // ---- plain JSON API (used by a ChatGPT Site backend and by curl) ----------
  const toolApi = async (c: Context): Promise<Response> => {
    const traceHeader = c.req.path.startsWith("/api/v1/") ? c.req.header("x-local-bridge-trace") : undefined;
    const entryTick = performance.now();
    const entryUnixMs = Date.now();
    const trace = traceHeader && BRIDGE_TRACE_ID.test(traceHeader)
      ? { id: traceHeader, entryUnixMs, entryTick }
      : undefined;
    const authResult = await requireAuth(c);
    if (authResult instanceof Response) {
      const totalMs = Math.max(0, Math.round(performance.now() - entryTick));
      authResult.headers.set("Server-Timing", `auth;dur=${totalMs}, total;dur=${totalMs}`);
      return authResult;
    }
    const authTick = performance.now();
    const length = Number(c.req.header("content-length") ?? 0);
    if (Number.isFinite(length) && length > MAX_BODY) return c.json({ error: "body_too_large" }, 413);
    const versioned = c.req.path.startsWith("/api/v1/");
    const body = (await c.req.json().catch(() => null)) as { args?: unknown; contract_version?: unknown } | null;
    const parseTick = performance.now();
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({
        ok: false,
        ...(versioned ? { contract_version: 1 } : {}),
        result: {
          text: "invalid_arguments: request body must be a JSON object",
          structured: {
            error: {
              code: "invalid_arguments",
              category: "invalid_arguments",
              message: "request body must be a JSON object",
            },
          },
          isError: true,
        },
      }, 400);
    }
    if (versioned && body.contract_version !== 1) {
      return c.json({
        ok: false,
        contract_version: 1,
        result: {
          text: "unsupported_contract: expected contract_version=1",
          structured: {
            error: {
              code: "unsupported_contract",
              category: "unsupported_contract",
              message: "expected contract_version=1",
            },
          },
          isError: true,
        },
      }, 400);
    }
    const activeTrace = trace && timingWindowOpen(config.dataDir, trace.entryUnixMs) ? trace : undefined;
    const toolTick = performance.now();
    const result = await executeTool(tools, c.req.param("name")!, body.args ?? {}, {
      principal: authResult,
      db,
      config,
      engine,
      workflows,
      remote: clientIp(c.req.raw),
    });
    const status = !result.isError ? 200 : result.text.startsWith("forbidden:") ? 403 : 400;
    const toolEndTick = performance.now();
    const payload = JSON.stringify({ ok: !result.isError, ...(versioned ? { contract_version: 1 } : {}), result });
    const encoded = new TextEncoder().encode(payload);
    const response = c.body(payload, status, { "content-type": "application/json" });
    const totalTick = performance.now();
    const delta = (start: number, end: number) => Math.max(0, Math.round(end - start));
    const authMs = delta(entryTick, authTick);
    const parseMs = delta(authTick, parseTick);
    const preToolMs = delta(entryTick, toolTick);
    const toolMs = delta(toolTick, toolEndTick);
    const encodeMs = delta(toolEndTick, totalTick);
    response.headers.set(
      "Server-Timing",
      `auth;dur=${authMs}, parse;dur=${parseMs}, tool;dur=${toolMs}, encode;dur=${encodeMs}, total;dur=${delta(entryTick, totalTick)}`,
    );
    response.headers.set("X-Local-Bridge-Request-Bytes", String(Number.isFinite(length) ? length : 0));
    response.headers.set("X-Local-Bridge-Response-Bytes", String(encoded.byteLength));
    if (activeTrace && timingWindowOpen(config.dataDir, Date.now())) {
      response.headers.set("X-Local-Bridge-Trace", activeTrace.id);
      response.headers.set("X-Local-Bridge-Timing", [activeTrace.entryUnixMs, preToolMs, toolMs, encodeMs].join(","));
      appendAudit(db, {
        ts: activeTrace.entryUnixMs, event: "http.trace", ok: !result.isError,
        durationMs: preToolMs + toolMs + encodeMs,
        detail: JSON.stringify({
          id: activeTrace.id, authMs, parseMs, preToolMs, toolMs, encodeMs, status,
          requestBytes: Number.isFinite(length) ? length : 0, responseBytes: encoded.byteLength,
        }),
      });
    }
    return response;
  };
  app.post("/api/tools/:name", toolApi);
  app.post("/api/v1/tools/:name", toolApi);

  const servePrivateFile = privateFileEndpoint();
  app.post("/api/v1/private-file", async (c) => {
    if (!(deps.enablePrivateFiles ?? config.largePrivateDownloads ?? false) ||
        config.accessProfile !== "owner") return c.notFound();
    const principal = await requireAuth(c, "bridge.read");
    if (principal instanceof Response) return principal;
    const started = Date.now();
    const result = await servePrivateFile(c.req.raw, { db, engine, config, principal, remote: clientIp(c.req.raw) },
      bearer(c.req.raw)!);
    appendAudit(db, { ts: started, event: "private_file.read", subject: principal.sub,
      ok: result.response.ok, durationMs: Date.now() - started, detail: result.code });
    return result.response;
  });

  app.get("/api/info", async (c) => {
    const authResult = await requireAuth(c, "bridge.read");
    if (authResult instanceof Response) return authResult;
    return c.json({
      ok: true,
      lab: config.lab,
      access_profile: config.accessProfile,
      default_cwd: config.accessProfile === "owner" ? config.defaultCwd : null,
      workspaces: Object.entries(config.workspaces).map(([name, w]) => ({
        name,
        description: w.description ?? null,
        readOnly: Boolean(w.readOnly),
      })),
      tools: [...tools.keys()],
      jobs: engine.stats(),
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
    });
  });

  app.get("/api/jobs/:id", async (c) => {
    const authResult = await requireAuth(c, "bridge.exec");
    if (authResult instanceof Response) return authResult;
    const job = engine.get(c.req.param("id"));
    if (!job) return c.json({ error: "unknown job" }, 404);
    return c.json({ ok: true, job, output: engine.output(job.id, 0, 16_000) });
  });

  // ---- owner dashboard ------------------------------------------------------
  const dashboardSessions = createDashboardSessions(db, config.ownerPassphrase);
  const secureAttr = config.publicUrl.startsWith("https://") ? "; Secure" : "";
  const sessionCookie = (token: string, maxAge: number) =>
    `bridge_session=${token}; HttpOnly; SameSite=Strict; Path=/dashboard; Max-Age=${maxAge}${secureAttr}`;
  const dashboardHeaders = (c: Context) => {
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
    c.header("Cache-Control", "no-store");
    if (cookieValue(c.req.raw, "bridge_key") !== null) {
      c.header("Set-Cookie", `bridge_key=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`, { append: true });
    }
  };
  app.get("/dashboard", (c) => {
    dashboardHeaders(c);
    return dashboardSessions.verify(cookieValue(c.req.raw, "bridge_session"))
      ? c.html(dashboardPage(deps))
      : c.html(loginPage(), 401);
  });
  app.post("/dashboard", async (c) => {
    dashboardHeaders(c);
    const body = await c.req.parseBody();
    const key = typeof body.key === "string" ? body.key : "";
    if (!key || !(await verifyPassphrase(key, config.ownerPassphrase))) return c.html(loginPage(true), 401);
    dashboardSessions.revoke(cookieValue(c.req.raw, "bridge_session"));
    c.header("Set-Cookie", sessionCookie(dashboardSessions.mint(), DASHBOARD_SESSION_TTL_SECONDS), { append: true });
    return c.redirect("/dashboard", 303);
  });
  app.post("/dashboard/logout", (c) => {
    dashboardHeaders(c);
    dashboardSessions.revoke(cookieValue(c.req.raw, "bridge_session"));
    c.header("Set-Cookie", sessionCookie("", 0), { append: true });
    return c.redirect("/dashboard", 303);
  });

  app.get("/", (c) => {
    if (config.lab) return c.redirect("/dashboard");
    return c.json({ service: "local-bridge", mcp: `${config.publicUrl}/mcp`, health: "/health" });
  });

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((error, c) => {
    appendAudit(db, { ts: Date.now(), event: "http.error", ok: false, detail: String(error).slice(0, 500) });
    return c.json({ error: "internal error" }, 500);
  });

  return app;
}

function cookieValue(req: Request, name: string): string | null {
  const cookie = req.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

const synapseCss = "/* SYNAPSE / Satin Bronze. Local fonts; no remote assets, scripts or CSP changes. */\n:root{color-scheme:dark;--carbon:#0f0f10;--surface:#191919;--ink:#ede6db;--muted:#bdb5a9;--bronze:#b67b55;--metal:linear-gradient(100deg,#795035 0%,#bd8b62 23%,#e0b28a 42%,#a36b47 72%,#795035 100%);--rule:#48413a;--display:\"Bodoni MT\",Didot,\"Times New Roman\",serif;--body:system-ui,-apple-system,\"Segoe UI\",sans-serif}\n*{box-sizing:border-box}body{margin:0;background:var(--carbon);color:var(--ink);font:15px/1.6 var(--body);overflow-wrap:anywhere}button,input{font:inherit}button{cursor:pointer}button:disabled{cursor:default;opacity:.6}button:focus-visible,input:focus-visible,a:focus-visible,[tabindex]:focus-visible{outline:2px solid #e4b38c;outline-offset:4px}\n.brand{display:flex;align-items:center;gap:12px;min-width:0}.mark{width:39px;height:39px;flex:none;color:var(--bronze)}.wordmark{font-family:var(--display);font-weight:400;letter-spacing:.13em;font-size:clamp(1.15rem,3.5vw,1.65rem);line-height:1.1}.eyebrow{font:600 .68rem/1.4 var(--body);letter-spacing:.19em;text-transform:uppercase;color:var(--muted)}\nh1,h2,p{margin:0}h1,h2{font-family:var(--display);font-weight:400}h1{font-size:clamp(2.6rem,7vw,5rem);line-height:1.02;letter-spacing:-.045em}h2{font-size:clamp(1.4rem,3vw,2rem);line-height:1.2}.muted{color:var(--muted)}code{font:.85em/1.5 ui-monospace,Consolas,monospace;overflow-wrap:anywhere}.seam{height:13px;background:repeating-linear-gradient(0deg,#ffffff0a 0 1px,#0000000a 1px 3px),var(--metal);clip-path:polygon(0 0,68% 0,73% 65%,100% 65%,100% 100%,72% 100%,67% 35%,0 35%);margin-block:24px}\n.action{border:1px solid #c39675;background:#ede6db;color:#171614;padding:.72rem 1.1rem;min-height:44px;border-radius:2px;font-weight:650}.action:hover{background:#dec6af}.secondary{background:transparent;color:var(--ink);border:1px solid #786755;min-height:44px;padding:.55rem 1rem;border-radius:2px}.secondary:hover{background:#292520}\n@media(prefers-reduced-motion:no-preference){button{transition:background-color 130ms ease,color 130ms ease}}";

function loginPage(rejected = false): string {
  const notice = rejected ? '<p class="notice" id="owner-error" role="alert">Sign-in failed. Check your passphrase and try again.</p>' : "";
  const invalid = rejected ? ' aria-invalid="true" aria-describedby="owner-error" autofocus' : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SYNAPSE — Owner access</title><style>${synapseCss}.login-shell{min-height:100svh;display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr);max-width:1200px;margin:auto;padding:clamp(20px,5vw,72px);align-items:center;gap:clamp(28px,6vw,90px)}.identity{background:#ede6db;color:#0f0f10;padding:clamp(25px,5vw,60px);position:relative;min-height:390px;display:flex;flex-direction:column;justify-content:space-between;background-image:repeating-linear-gradient(0deg,#00000003 0 1px,transparent 1px 4px)}.identity .eyebrow{color:#67594d}.identity .wordmark{font-size:clamp(1rem,3vw,1.8rem)}.identity .tagline{font-family:var(--display);font-size:clamp(1.9rem,4vw,3.6rem);line-height:1.1}.identity .mark{color:#95613f}.identity .seam{margin:26px 0 0}.access{min-width:0}.access h1{font-size:clamp(2rem,5vw,3.8rem);margin:14px 0 10px}.access form{margin-top:28px}.access label{display:block;margin-bottom:8px;font-weight:600}.access input{width:100%;min-height:48px;border:1px solid #786755;border-radius:2px;background:#191919;color:var(--ink);padding:12px 14px;margin-bottom:16px}.access button{width:100%}.access .hint{font-size:.8rem;margin-top:16px}.access .notice{font-size:.9rem;margin-top:8px;color:#f1bd98}@media(max-width:720px){.login-shell{grid-template-columns:1fr;gap:24px;padding:20px}.identity{min-height:215px;padding:24px}.identity .tagline{margin-top:30px}.access{padding:8px 0 24px}}</style></head><body>
<main class="login-shell"><section class="identity" aria-label="SYNAPSE identity"><div class="brand"><svg class="mark" viewBox="0 0 96 80" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 8H39L87 72H70L33 19H5Z"/><path d="M39 32L47 44L23 72H9Z"/></svg><span class="wordmark">SYNAPSE</span></div><div><p class="tagline">Intelligence,<br>connected.</p><div class="seam" aria-hidden="true"></div></div><p class="eyebrow">Local execution infrastructure</p></section>
<section class="access"><p class="eyebrow">Private gateway / Owner access</p><h1>Authenticate.</h1><p class="muted">Open the private lab dashboard with your owner passphrase.</p>
${notice}<form method="post" action="/dashboard"><label for="owner-key">Owner passphrase</label><input id="owner-key" type="password" name="key" autocomplete="current-password" required${invalid}><button class="action" type="submit">Open dashboard</button><p class="muted hint">Passphrase is configured in <code>bridge.config.json</code>.</p></form></section></main></body></html>`;
}

function dashboardTime(ms: number): string {
  // Keep the fixed-width UTC display within years 1970–9999. A bad row must not break the ledger.
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 253_402_300_799_999) return "Unknown";
  const iso = new Date(ms).toISOString();
  return `<time datetime="${iso}">${iso.slice(0, 10)} ${iso.slice(11, 19)}</time>`;
}

function dashboardPage(deps: AppDeps): string {
  const rows = deps.db
    .query("SELECT ts, tool, args_json, result_preview, ok, duration_ms, remote FROM lab_invocations ORDER BY id DESC LIMIT 50")
    .all() as Array<{ ts: number; tool: string; args_json: string; result_preview: string; ok: number; duration_ms: number; remote: string | null }>;
  const counter = readCounter(deps.db, "lab_counter");
  const total = (deps.db.query("SELECT COUNT(*) AS n FROM lab_invocations").get() as { n: number }).n;
  const table = rows.length
    ? `<table aria-labelledby="ledger-title"><thead><tr><th>Time (UTC)</th><th>Tool / status</th><th>Args</th><th>Result</th><th>ms</th><th>From</th></tr></thead><tbody>${rows
        .map(
          (r) =>
            `<tr><td>${dashboardTime(r.ts)}</td><td><code>${escapeHtml(r.tool)}</code><br><strong>${r.ok === 1 ? "Success" : r.ok === 0 ? "Failure" : "Unknown"}</strong></td><td><code>${escapeHtml(r.args_json)}</code></td><td><code>${escapeHtml(r.result_preview)}</code></td><td>${Number.isFinite(r.duration_ms) && r.duration_ms >= 0 ? r.duration_ms : "Unknown"}</td><td><code>${escapeHtml(r.remote ?? "-")}</code></td></tr>`,
        )
        .join("")}</tbody></table>`
    : "<p class=\"empty\">No lab invocations recorded.</p>";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SYNAPSE — Lab console</title><style>${synapseCss}.shell{max-width:1440px;margin:auto;padding:clamp(16px,4vw,56px)}.mast{display:flex;align-items:center;justify-content:space-between;gap:18px;flex-wrap:wrap}.hero{margin:36px 0 16px}.hero h1{margin:8px 0 12px}.endpoint{font-size:.86rem}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-block:1px solid var(--rule);background:repeating-linear-gradient(0deg,#ffffff02 0 1px,transparent 1px 4px),var(--surface);margin:24px 0 34px}.metric{padding:clamp(16px,3vw,28px);min-width:0}.metric+.metric{border-left:1px solid var(--rule)}.metric dt{color:var(--muted);font-size:.8rem}.metric dd{margin:4px 0 0;font:400 clamp(2rem,5vw,3.8rem)/1.1 var(--display);font-variant-numeric:tabular-nums}.ledger-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:16px}.table-scroll{overflow:auto;max-width:100%;border-top:1px solid var(--rule)}table{border-collapse:collapse;width:100%;min-width:760px;table-layout:fixed;font-size:.875rem;text-align:left}th,td{padding:12px 10px;border-bottom:1px solid var(--rule);vertical-align:top}th{color:var(--muted);font-weight:600}th:nth-child(1){width:14%}th:nth-child(2){width:17%}th:nth-child(3){width:24%}th:nth-child(4){width:28%}th:nth-child(5){width:7%}tbody tr:hover{background:#211e1b}.endpoints{margin-top:32px;border-top:1px solid var(--rule);padding-top:20px}.endpoints p{margin-top:10px}.empty{padding:24px 0;color:var(--muted)}@media(max-width:520px){.hero{margin-top:24px}.metrics{grid-template-columns:1fr}.metric+.metric{border-left:0;border-top:1px solid var(--rule)}.metric{display:flex;justify-content:space-between;align-items:baseline;gap:12px}.metric dd{font-size:2rem}.seam{margin-block:16px}}
.snapshot{margin-bottom:8px}time{font-variant-numeric:tabular-nums}td code{font-size:1em}
.ledger{container-type:inline-size}.ledger-help{display:none;margin-bottom:12px}
@container (width < 760px){.ledger-help{display:block}}
</style></head><body><main class="shell">
<header class="mast"><div class="brand"><svg class="mark" viewBox="0 0 96 80" fill="currentColor" aria-hidden="true" focusable="false"><path d="M5 8H39L87 72H70L33 19H5Z"/><path d="M39 32L47 44L23 72H9Z"/></svg><span class="wordmark">SYNAPSE</span></div><form method="post" action="/dashboard/logout"><button class="secondary" type="submit">Sign out</button></form></header>
<section class="hero"><p class="eyebrow">Private gateway / Laboratory</p><h1>Execution ledger.</h1>
<p class="snapshot">Local gateway responded at ${dashboardTime(Date.now())} UTC. <strong>Hosted access: unknown</strong> (not tested).</p>
<p class="muted">If disconnected, check the tunnel and confirm the last outcome before retrying.</p>
<p class="muted endpoint">MCP endpoint <code>${escapeHtml(deps.config.publicUrl)}/mcp</code></p></section>
<div class="seam" aria-hidden="true"></div><dl class="metrics">
<div class="metric"><dt>Test counter</dt><dd>${counter}</dd></div><div class="metric"><dt>Lab invocations</dt><dd>${total}</dd></div><div class="metric"><dt>Mode</dt><dd>${deps.config.lab ? "Lab" : "Full"}</dd></div></dl>
<section class="ledger" aria-labelledby="ledger-title"><div class="ledger-head"><h2 id="ledger-title">Recent invocations</h2><p class="eyebrow">Latest 50 lab records</p></div>
${rows.length ? '<p class="muted ledger-help" id="ledger-help">For offscreen columns, scroll sideways or use the left and right arrow keys.</p>' : ""}
<div class="table-scroll" role="region" aria-label="Recent invocation records"${rows.length ? ' tabindex="0" aria-describedby="ledger-help"' : ""}>${table}</div></section>
<section class="endpoints"><h2>Endpoints</h2><p class="muted">JSON API: <code>POST ${escapeHtml(deps.config.publicUrl)}/api/tools/&lt;name&gt;</code> with <code>Authorization: Bearer &lt;token&gt;</code> and <code>{"args":{}}</code>.</p></section>
</main></body></html>`;
}
