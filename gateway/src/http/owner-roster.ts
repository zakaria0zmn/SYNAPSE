// Explicit, loopback-only opt-in for a dedicated owner gateway. Never a shared
// workspace: jobs have no principal column. No default mount, login or worker RPC.
import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { createDashboardSessions } from "../auth/dashboard-sessions.ts";
import type { Principal } from "../auth/types.ts";
import { ALL_SCOPES } from "../config.ts";
import type { AppDeps } from "./app.ts";
import { ownerRosterPage } from "./owner-roster-page.ts";

type Gateway = Pick<AppDeps, "auth" | "config" | "db" | "engine">;
type Binding = {
  dedicatedOwnerGateway: true;
  principal: Principal;
  readonly approvedHistorySha256?: string;
  // Peer from the direct listener, never a client-provided forwarding header.
  peer: (request: Request) => string | undefined;
};
const path = "/dashboard/roster", unknown = { state: "unknown" } as const;
const pageSize = 8, lastPage = 15, freshness = 15_000;

// Only a fixed adapter category, not a provider execution attestation. Never
// read commands, metadata, prompts, output contents, paths or free-form labels.
const columns = `CASE kind WHEN 'agent' THEN 'agent' WHEN 'exec' THEN 'command'
    WHEN 'interactive' THEN 'interactive' ELSE 'other' END task,
  CASE WHEN kind='agent' AND label='codex' THEN 'codex'
       WHEN kind='agent' AND label='opencode' THEN 'opencode' END adapter,
  CASE WHEN status IN ('queued','running','succeeded','failed','cancelled','interrupted','timed_out')
    THEN status END lifecycle,
  created_at created, started_at started, ended_at ended, output_bytes bytes, truncated`;
type Row = {
  task: string; adapter: string | null; lifecycle: string | null;
  created: number; started: number | null; ended: number | null; bytes: number; truncated: number;
};
type Running = Row & { identity: string | null; activity: number | null };
const natural = (x: number) => Number.isSafeInteger(x) && x >= 0;

// Private composition only: a separately reviewed digest covers a fixed,
// immutable scalar tuple and this exact destination grant. The approver pins
// it out of band; a provider reply cannot supply its own approval. No route
// receives a proof or exposes the source digest, grant revision or approvals.
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
type PairFacts = Readonly<{ model: string; reportedCost: number }>;
function history(tokenId: string, approval?: string, proof?: string, facts?: PairFacts) {
  if (typeof proof !== "string" || proof.length > 192 || typeof approval !== "string") return null;
  try {
    const tuple = JSON.parse(proof);
    if (!Array.isArray(tuple) || JSON.stringify(tuple) !== proof) return null;
    // Keep the six-scalar V2 contract intact. A pair is one turn under a
    // distinct review authority, not two charges or a reusable V2 approval.
    const pair = tuple.length === 7 && tuple[6] === "opencode-v3-pair";
    if (!pair && tuple.length !== 6) return null;
    // The approved V3 domain fixes both the model and the zero-only
    // proposal contract. Only the verified adapter may supply the report.
    if (pair ? facts?.model !== "deepseek-v4.1-flash-free" || facts.reportedCost !== 0 : facts !== undefined) return null;
    const domain = pair ? "opencode-v3-pair" : "opencode-v2";
    if (approval !== hash("SYNAPSE:display_completed_turn:" + domain + "\n" + hash(tokenId) + "\n" + proof)) return null;
    const [source, completed, observed, expires, input, output] = tuple;
    const at = Date.now(), tick = performance.now();
    if (typeof source !== "string" || !/^[a-f0-9]{64}$/.test(source) ||
        ![completed, observed, expires, input, output].every(natural) ||
        input >= 100_000 || output >= 100_000 || !completed || completed > observed || observed > at ||
        expires <= at || expires - observed > 60_000 || expires - completed > 86_400_000) return null;
    return Object.freeze({ at, tick, expires, turn: Object.freeze({
      source: "opencode", kind: "historical", completed, observed, input, output,
      total: null, providerCost: null,
      ...(pair && facts ? { model: facts.model, reportedCost: facts.reportedCost, currency: null } : {}),
    }) });
  } catch { return null; }
}

function snapshot({ db, engine, config }: Gateway, page: number, deadline: number,
  reviewed: ReturnType<typeof history>) {
  const registered = engine.rosterRunning(db, config);
  if (!registered) return unknown;
  const active = db.query(`SELECT ${columns},
      CASE WHEN octet_length(id)=36 AND typeof(pid)='integer' AND pid>0 THEN id END identity,
      (SELECT created_at FROM job_output WHERE job_id=j.id ORDER BY seq DESC LIMIT 1) activity
    FROM jobs j INDEXED BY jobs_status_created WHERE status='running'
    ORDER BY created_at DESC, rowid DESC LIMIT 65`).all() as Running[];
  const ids = new Set(registered);
  if (active.length !== ids.size || active.some(r => !r.identity || !ids.delete(r.identity))) return unknown;
  // At most 64 active records are skipped in this bounded indexed history scan.
  const recent = db.query(`SELECT ${columns} FROM jobs INDEXED BY jobs_created
    WHERE status<>'running' ORDER BY created_at DESC, rowid ASC LIMIT ? OFFSET ?`)
    .all(pageSize + 1, page * pageSize) as Row[];
  const checked = Date.now();
  for (const r of [...active, ...recent]) {
    if (!r.lifecycle || !natural(r.created) || r.created > checked || !natural(r.bytes) ||
        ![0, 1].includes(r.truncated) ||
        (r.started !== null && (!natural(r.started) || r.started < r.created || r.started > checked)) ||
        (r.ended !== null && (!natural(r.ended) || r.ended < (r.started ?? r.created) || r.ended > checked)) ||
        (r.lifecycle === "queued" && r.started !== null) ||
        (["running","succeeded","timed_out"].includes(r.lifecycle) && r.started === null) ||
        (["running","queued"].includes(r.lifecycle) !== (r.ended === null))) return unknown;
  }
  // A refresh is not progress. Bound busy evidence by the last real lifecycle
  // event/output timestamp; never promote a database row to a live process.
  for (const r of active) {
    const last = r.activity ?? r.started!;
    if (!natural(last) || last < r.started! || last > checked) return unknown;
    deadline = Math.min(deadline, last + freshness);
  }
  const left = Math.min(freshness, deadline - checked);
  if (left <= 0) return { state: "stale" } as const;
  function describe(r: Row) {
    return {
      task: r.task, adapter: r.adapter && Object.hasOwn(config.agents, r.adapter) ? r.adapter : null,
      lifecycle: r.lifecycle, created: r.created, started: r.started, ended: r.ended,
      retainedOutput: { source: "gateway", observedAt: checked, bytes: r.bytes, truncated: r.truncated === 1 },
      // A command, exit or digest is not telemetry. Only an independent verifier
      // may project counters bound to this owner revision, job and attempt at
      // verifier observation time. Provider cost also requires an explicit unit;
      // neither is an account-plan snapshot. No ad hoc receipt input here.
      providerTokens: null, providerCost: null,
    };
  }
  const more = recent.length > pageSize;
  // A completed turn belongs to a separate execution gateway. It must
  // never affect this scheduler's running count, activity or freshness.
  const remaining = reviewed && checked >= reviewed.at ? Math.floor(Math.min(
    reviewed.expires - checked, reviewed.expires - reviewed.at - (performance.now() - reviewed.tick),
  )) : 0;
  return {
    state: "ready", checked, left, running: active.map(describe),
    completedTurn: reviewed && remaining > 0 ? { ...reviewed.turn, left: Math.min(left, remaining) } : null,
    page, recent: recent.slice(0, pageSize).map(describe),
    next: more && page < lastPage ? page + 1 : null, capped: more && page === lastPage,
    subscriptionUsage: null,
  };
}

export function ownerRoster(gateway: Gateway, binding: Binding, completedProof?: string, facts?: PairFacts) {
  const { config, db, engine, auth } = gateway;
  const grant = { ...binding.principal, scopes: [...binding.principal.scopes] };
  const { tokenId, expiresAt } = grant;
  const port = config.port, host = "127.0.0.1", authority = host + ":" + port, origin = "http://" + authority;
  const passphrase = config.ownerPassphrase;
  const local = () => binding.dedicatedOwnerGateway === true && config.host === host &&
    config.publicUrl === origin && config.port === port &&
    !!passphrase && config.ownerPassphrase === passphrase && config.accessProfile === "owner" && !config.lab;
  if (!local() || grant.kind !== "bypass" || !tokenId || !expiresAt || !natural(expiresAt) ||
      grant.scopes.length !== ALL_SCOPES.length || !ALL_SCOPES.every(s => grant.scopes.includes(s)))
    throw Error("Dedicated owner roster unavailable");
  const reviewed = history(tokenId, binding.approvedHistorySha256, completedProof, facts);
  const sessions = createDashboardSessions(db, passphrase);
  const app = new Hono();
  for (const route of [path, path + "/state"]) {
    app.get(route, async c => {
      const nonce = randomBytes(18).toString("base64");
      c.header("Cache-Control", "private, no-store");
      c.header("Referrer-Policy", "no-referrer");
      c.header("X-Content-Type-Options", "nosniff");
      c.header("X-Frame-Options", "DENY");
      c.header("Content-Security-Policy", `default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'`);
      try {
        const req = c.req.raw, h = req.headers, url = new URL(req.url);
        const page = url.search === "" ? 0 : Number(url.search.slice(6));
        let forbidden = false;
        h.forEach((_, k) => {
          if (/^(?:authorization|forwarded|x-forwarded-.*|x-real-ip|cf-connecting-ip|upgrade)$/.test(k)) forbidden = true;
        });
        if (forbidden || binding.peer(req) !== host || req.method !== "GET" || h.get("host") !== authority ||
            (h.has("origin") && h.get("origin") !== origin) ||
            (h.has("sec-fetch-site") && !["same-origin","none"].includes(h.get("sec-fetch-site")!)) ||
            !natural(page) || page > lastPage || req.url !== origin + route +
              (route !== path && page ? "?page=" + page : "")) return c.json(unknown, 403);
        const cookie = /^bridge_session=([A-Za-z0-9_-]{43})$/.exec(h.get("cookie") ?? "")?.[1] ?? null;
        const allowed = () => local() && !req.signal.aborted && !db.inTransaction && sessions.verify(cookie);
        if (!allowed()) return c.json(unknown, 401);
        if (!await auth.isPrincipalActive(grant, "bridge.read") || !allowed()) return c.json(unknown, 403);
        // One synchronous read snapshot. Also reject historical/multiple grants,
        // OAuth stores, older jobs and changes to the exact prebound authority.
        const data = db.transaction(() => {
          const limit = db.query(`SELECT (SELECT MIN(expires_at) FROM dashboard_sessions) until
            FROM auth_bypass_tokens t WHERE t.token_hash=? AND 'bypass:'||t.label=? AND t.scopes=?
              AND t.last_used_at IS NOT NULL AND t.revoked_at IS NULL AND t.expires_at=? AND t.expires_at>unixepoch()
              AND NOT EXISTS (SELECT 1 FROM auth_bypass_tokens LIMIT 1 OFFSET 1)
              AND NOT EXISTS (SELECT 1 FROM oauth_access_tokens)
              AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens)
              AND NOT EXISTS (SELECT 1 FROM jobs WHERE created_at<t.created_at*1000)`)
            .get(tokenId, grant.sub, JSON.stringify(grant.scopes), expiresAt) as { until: number } | null;
          if (!limit || !natural(limit.until) || !sessions.verify(cookie)) return null;
          return route === path ? unknown : snapshot({ db, engine, config, auth }, page,
            Math.min(expiresAt, limit.until) * 1000, reviewed);
        })();
        if (!data || !allowed() || Date.now() >= expiresAt * 1000) return c.json(unknown, 403);
        return route === path ? c.html(ownerRosterPage(nonce)) : c.json(data);
      } catch { return c.json(unknown, 503); }
    });
  }
  return app;
}
