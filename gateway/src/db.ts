import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

export class InitializedGatewayCloseUnconfirmed extends Error {
  constructor(cause: unknown) { super("Initialized gateway SQLite close was not confirmed", { cause }); }
}
function closeInitializedDb(db: Database) {
  try { db.close(true); } catch (error) { throw new InitializedGatewayCloseUnconfirmed(error); }
}
function requireInitializedGatewayDb(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size < 512n || realpathSync(path) !== path) {
    throw Error("An existing initialized gateway database is required");
  }
  const markers = { kv: ["key", "value"], jobs: ["id", "status"], workflows: ["id", "status"] };
  const reader = new Database(path, { readonly: true, create: false });
  try {
    for (const [table, fields] of Object.entries(markers)) {
      const present = reader.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
      const cols = reader.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!present || !fields.every(name => cols.some(col => col.name === name))) {
        throw Error("An existing initialized gateway database is required");
      }
    }
  } finally { closeInitializedDb(reader); }
  const seen = lstatSync(path, { bigint: true });
  if (!seen.isFile() || seen.dev !== info.dev || seen.ino !== info.ino || seen.birthtimeNs !== info.birthtimeNs ||
      seen.nlink !== 1n || realpathSync(path) !== path) throw Error("Existing gateway database identity changed");
}

export function openDb(dataDir: string, options?: { requireInitialized: true }): Database {
  const path = join(dataDir, "bridge.db");
  if (options?.requireInitialized) requireInitializedGatewayDb(path);
  else mkdirSync(dataDir, { recursive: true });
  const db = new Database(path, options?.requireInitialized ? { readwrite: true, create: false } : { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    migrate(db);
    return db;
  } catch (error) {
    if (options?.requireInitialized) closeInitializedDb(db);
    throw error;
  }
}

export function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      workspace TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT,
      command TEXT NOT NULL,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL,
      exit_code INTEGER,
      pid INTEGER,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER,
      idem_key TEXT,
      timeout_ms INTEGER NOT NULL,
      output_bytes INTEGER NOT NULL DEFAULT 0,
      truncated INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      meta_json TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS jobs_idem ON jobs(workspace, idem_key);
    CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created_at DESC);
    CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
    CREATE INDEX IF NOT EXISTS jobs_status_created ON jobs(status, created_at);

    CREATE TABLE IF NOT EXISTS job_receipt_refs (
      job_id TEXT PRIMARY KEY,
      receipt_key TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS job_output (
      job_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      stream TEXT NOT NULL,
      data TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (job_id, seq)
    );

    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      subject TEXT,
      client_id TEXT,
      event TEXT NOT NULL,
      tool TEXT,
      workspace TEXT,
      ok INTEGER,
      duration_ms INTEGER,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts DESC);

    CREATE TABLE IF NOT EXISTS lab_invocations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      tool TEXT NOT NULL,
      args_json TEXT,
      result_preview TEXT,
      ok INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      remote TEXT
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root TEXT NOT NULL,
      root_key TEXT NOT NULL UNIQUE,
      workspace TEXT,
      access_profile TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS projects_name ON projects(name);
    CREATE INDEX IF NOT EXISTS projects_workspace ON projects(workspace);

    CREATE TABLE IF NOT EXISTS project_files (
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      language TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      indexed_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, path)
    );
    CREATE INDEX IF NOT EXISTS project_files_project ON project_files(project_id);

    CREATE TABLE IF NOT EXISTS project_symbols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      line INTEGER NOT NULL,
      column INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      container TEXT,
      signature TEXT NOT NULL,
      exported INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS project_symbols_name ON project_symbols(project_id, name);
    CREATE INDEX IF NOT EXISTS project_symbols_path ON project_symbols(project_id, path);

    CREATE VIRTUAL TABLE IF NOT EXISTS project_symbols_fts USING fts5(
      name, path, signature, kind, container, project_id UNINDEXED
    );

    CREATE TABLE IF NOT EXISTS project_imports (
      project_id TEXT NOT NULL,
      path TEXT NOT NULL,
      module TEXT NOT NULL,
      line INTEGER NOT NULL,
      symbols_json TEXT,
      PRIMARY KEY (project_id, path, module, line)
    );
    CREATE INDEX IF NOT EXISTS project_imports_project ON project_imports(project_id);

    CREATE TABLE IF NOT EXISTS artifacts (
      artifact_id TEXT PRIMARY KEY,
      owner_sub TEXT NOT NULL,
      access_profile TEXT NOT NULL,
      workspace TEXT,
      display_name TEXT NOT NULL,
      display_path TEXT NOT NULL,
      source_path TEXT NOT NULL,
      source_path_key TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      media_type TEXT,
      format TEXT,
      sha256 TEXT,
      version_token TEXT NOT NULL,
      verification_status TEXT NOT NULL,
      registered_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      verified_at INTEGER,
      originating_job_id TEXT,
      project_id TEXT,
      delivery_status TEXT,
      UNIQUE(owner_sub, source_path_key)
    );
    CREATE INDEX IF NOT EXISTS artifacts_owner_registered ON artifacts(owner_sub, registered_at DESC, artifact_id);
    CREATE INDEX IF NOT EXISTS artifacts_project ON artifacts(project_id);

    CREATE TABLE IF NOT EXISTS workflows (
      id TEXT PRIMARY KEY,
      owner_sub TEXT NOT NULL,
      access_profile TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      token_id TEXT,
      client_id TEXT,
      token_kind TEXT NOT NULL,
      workspace TEXT,
      workspace_root TEXT,
      cwd_input TEXT,
      display_name TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      status TEXT NOT NULL,
      failure_policy TEXT NOT NULL,
      deadline_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      ended_at INTEGER,
      cancel_requested_at INTEGER,
      idem_hash TEXT NOT NULL,
      meta_json TEXT,
      UNIQUE(owner_sub, idem_hash)
    );
    CREATE INDEX IF NOT EXISTS workflows_owner_created ON workflows(owner_sub, created_at DESC, id);
    CREATE INDEX IF NOT EXISTS workflows_status ON workflows(status, created_at);

    CREATE TABLE IF NOT EXISTS workflow_steps (
      workflow_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      op TEXT NOT NULL,
      args_json TEXT NOT NULL,
      depends_json TEXT NOT NULL,
      verify_json TEXT NOT NULL,
      retry_json TEXT NOT NULL,
      timeout_ms INTEGER,
      status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      job_id TEXT,
      result_json TEXT,
      error_json TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      deadline_at INTEGER,
      started_at INTEGER,
      ended_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (workflow_id, step_id)
    );
    CREATE INDEX IF NOT EXISTS workflow_steps_status ON workflow_steps(workflow_id, status);
    CREATE INDEX IF NOT EXISTS workflow_steps_job ON workflow_steps(job_id);

    CREATE TABLE IF NOT EXISTS workflow_attempts (
      workflow_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      job_id TEXT,
      status TEXT NOT NULL,
      result_json TEXT,
      error_json TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      PRIMARY KEY (workflow_id, step_id, attempt)
    );
    CREATE INDEX IF NOT EXISTS workflow_attempts_workflow ON workflow_attempts(workflow_id, step_id);
    CREATE INDEX IF NOT EXISTS workflow_attempts_job ON workflow_attempts(job_id);

    CREATE TABLE IF NOT EXISTS workflow_events (
      workflow_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      step_id TEXT,
      detail_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (workflow_id, seq)
    );
    CREATE INDEX IF NOT EXISTS workflow_events_workflow ON workflow_events(workflow_id, seq);

    CREATE TABLE IF NOT EXISTS workflow_job_refs (
      job_id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workflow_job_refs_workflow ON workflow_job_refs(workflow_id);
    CREATE INDEX IF NOT EXISTS workflow_job_refs_tuple ON workflow_job_refs(workflow_id,step_id,attempt);
    CREATE INDEX IF NOT EXISTS workflow_events_job ON workflow_events(
      CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.job_id') END);
    CREATE INDEX IF NOT EXISTS workflow_steps_result_job ON workflow_steps(
      CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.job_id') END) WHERE op='exec';
    CREATE INDEX IF NOT EXISTS workflow_steps_result_adopted_job ON workflow_steps(
      CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.adopted_job_id') END) WHERE op='exec';

    -- Mirror legacy receipt fields checked by workflowJobOwner. The explicit
    -- TEXT affinity also allows indexed seeks against jobs.id in correlated holds.
    CREATE INDEX IF NOT EXISTS workflow_events_adopted_job ON workflow_events(
      CAST(CASE WHEN json_valid(detail_json) THEN json_extract(detail_json,'$.adopted_job_id') END AS TEXT))
      WHERE detail_json IS NOT NULL;
    CREATE INDEX IF NOT EXISTS workflow_attempts_result_job ON workflow_attempts(
      CAST(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.job_id') END AS TEXT))
      WHERE result_json IS NOT NULL;
    CREATE INDEX IF NOT EXISTS workflow_attempts_result_adopted_job ON workflow_attempts(
      CAST(CASE WHEN json_valid(result_json) THEN json_extract(result_json,'$.adopted_job_id') END AS TEXT))
      WHERE result_json IS NOT NULL;

    CREATE TABLE IF NOT EXISTS visual_sessions (
      id TEXT PRIMARY KEY,
      owner_sub TEXT NOT NULL,
      access_profile TEXT NOT NULL,
      generation INTEGER NOT NULL,
      gateway_id TEXT,
      worker_id TEXT,
      worker_pid INTEGER,
      capabilities_json TEXT NOT NULL,
      target_json TEXT NOT NULL,
      label TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      closed_at INTEGER,
      revoked_at INTEGER,
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS visual_sessions_owner_created ON visual_sessions(owner_sub, created_at DESC, id);
    CREATE INDEX IF NOT EXISTS visual_sessions_status ON visual_sessions(status, expires_at);

    -- Additive only. Never reconstruct a pin from a path after a restart.
    -- Holds may precede a session row and must survive loss of launch metadata.
    CREATE TABLE IF NOT EXISTS visual_storage_pins (
      session_id TEXT PRIMARY KEY NOT NULL,
      identity TEXT NOT NULL,
      profile TEXT
    );
    CREATE TABLE IF NOT EXISTS visual_native_cleanup_holds (
      session_id TEXT PRIMARY KEY NOT NULL,
      attempt TEXT NOT NULL UNIQUE,
      identity TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS visual_native_launches (
      session_id TEXT PRIMARY KEY,
      session_generation INTEGER NOT NULL,
      gateway_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('admitted','verified')),
      admitted_at INTEGER NOT NULL,
      verified_at INTEGER,
      cleaned_at INTEGER,
      checked_at INTEGER,
      FOREIGN KEY(session_id) REFERENCES visual_sessions(id)
    );
    CREATE INDEX IF NOT EXISTS visual_native_launches_state ON visual_native_launches(state,admitted_at);

    CREATE TABLE IF NOT EXISTS visual_session_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      detail_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS visual_session_events_session ON visual_session_events(session_id, seq);
  `);

  // Preserve launch records from intermediate Phase 06 development databases.
  for(const name of ["cleaned_at","checked_at"] as const){
    if (!(db.query("PRAGMA table_info(visual_native_launches)").all() as Array<{name:string}>).some(c=>c.name===name))
      db.run("ALTER TABLE visual_native_launches ADD COLUMN "+name+" INTEGER");
  }

  // Earlier Phase 06 research databases did not separate gateway and worker identity.
  // Existing research sessions remain stale; never reinterpret a host as a worker.
  if (!(db.query("PRAGMA table_info(visual_sessions)").all() as Array<{name:string}>).some(c=>c.name==="gateway_id")) {
    db.run("ALTER TABLE visual_sessions ADD COLUMN gateway_id TEXT");
  }

  // One-time backfill: turn legacy exec_batch JSON receipts into a compact
  // job-id index so pruning does not have to scan every receipt for every job.
  const backfilled = db.query("SELECT value FROM kv WHERE key = 'migration:job_receipt_refs'").get() as
    | { value: string }
    | null;
  if (!backfilled) {
    db.exec(`
      INSERT OR IGNORE INTO job_receipt_refs (job_id, receipt_key, created_at)
      SELECT member.value, kv.key, 0
      FROM kv JOIN json_each(CASE WHEN json_valid(kv.value) THEN json_extract(kv.value, '$.ids') ELSE NULL END) AS member
      WHERE kv.key LIKE 'exec_batch:%' AND member.value IS NOT NULL;
      INSERT INTO kv (key, value) VALUES ('migration:job_receipt_refs', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value;
    `);
  }
}

export function getKv(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

export function setKv(db: Database, key: string, value: string): void {
  db.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
    key,
    value,
  ]);
}

/** Reserve a durable key without replacing an existing receipt or reservation. */
export function claimKv(db: Database, key: string, value: string): boolean {
  return db.run("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", [key, value]).changes === 1;
}

export function clearKvIfValue(db: Database, key: string, value: string): void {
  db.run("DELETE FROM kv WHERE key = ? AND value = ?", [key, value]);
}

export function nextCounter(db: Database, key = "counter"): number {
  const tx = db.transaction(() => {
    const cur = Number(getKv(db, key) ?? "0");
    const next = cur + 1;
    setKv(db, key, String(next));
    return next;
  });
  return tx();
}

export function readCounter(db: Database, key = "counter"): number {
  return Number(getKv(db, key) ?? "0");
}

export interface AuditRow {
  ts: number;
  subject?: string;
  clientId?: string;
  event: string;
  tool?: string;
  workspace?: string;
  ok?: boolean;
  durationMs?: number;
  detail?: string;
}

export function appendAudit(db: Database, row: AuditRow): void {
  try {
    db.run(
      `INSERT INTO audit (ts, subject, client_id, event, tool, workspace, ok, duration_ms, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.ts,
        row.subject ?? null,
        row.clientId ?? null,
        row.event,
        row.tool ?? null,
        row.workspace ?? null,
        row.ok === undefined ? null : row.ok ? 1 : 0,
        row.durationMs ?? null,
        row.detail ?? null,
      ],
    );
  } catch {
    /* auditing must never break a request */
  }
}
