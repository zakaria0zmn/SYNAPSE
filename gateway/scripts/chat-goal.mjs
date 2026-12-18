// Durable goal state for a ChatGPT-driven workflow. No Codex process or model calls.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";

const maxFile = 8 * 1024 * 1024;
const maxInput = 24_000;
const idFormat = /^[a-z0-9][a-z0-9-]{0,63}$/;
const shaFormat = /^[0-9a-f]{64}$/;

function validText(value, name, cap) {
  if (typeof value !== "string" || !value.trim() || value.length > cap || value.includes("\0"))
    throw new Error(name + " must be nonempty and at most " + cap + " characters.");
  return value.trim();
}

function validateChecks(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 16) throw new Error("Provide 1–16 file checks.");
  return items.map((check) => {
    if (!check || typeof check !== "object") throw new Error("Invalid file check.");
    const path = validText(check.path, "Check path", 450).replaceAll("\\", "/");
    if (path.split("/").some((part) => !part || part === "." || part === ".." || /[:\x00-\x1f]/u.test(part)))
      throw new Error("Use a file path relative to the goal workspace.");
    const sha256 = String(check.sha256 ?? "").toLowerCase();
    if (!shaFormat.test(sha256)) throw new Error("Each check needs an expected SHA-256 digest.");
    if (check.bytes !== undefined && (!Number.isSafeInteger(check.bytes) || check.bytes < 0 || check.bytes > maxFile))
      throw new Error("Invalid expected byte count.");
    return { path, sha256, ...(check.bytes === undefined ? {} : { bytes: check.bytes }) };
  });
}

function inside(root, filename) {
  const rel = relative(root, filename);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

function unchanged(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function inspect(root, check) {
  const failed = (reason, extra = {}) => ({ path: check.path, pass: false, reason, ...extra });
  const file = resolve(root, check.path);
  let fd;
  try {
    if (!inside(root, file)) return failed("outside_workspace");
    const real = realpathSync(file);
    if (!inside(root, real)) return failed("outside_workspace");
    const pathStat = lstatSync(real);
    if (!pathStat.isFile() || pathStat.size > maxFile) return failed("not_a_bounded_regular_file");
    fd = openSync(real, "r");
    const before = fstatSync(fd);
    if (!before.isFile() || !unchanged(pathStat, before) || before.size > maxFile)
      return failed("file_changed");
    const buffer = Buffer.alloc(before.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const n = readSync(fd, buffer, total, buffer.length - total, total);
      if (n === 0) break;
      total += n;
    }
    if (total !== before.size || !unchanged(before, fstatSync(fd)) || realpathSync(file) !== real ||
        !unchanged(before, statSync(real))) return failed("file_changed");
    const sha256 = createHash("sha256").update(buffer.subarray(0, total)).digest("hex");
    const ok = sha256 === check.sha256 && (check.bytes === undefined || total === check.bytes);
    return { path: check.path, pass: ok, sha256, bytes: total, ...(ok ? {} : { reason: "expected_bytes_do_not_match" }) };
  } catch (error) {
    return failed(error.code === "ENOENT" ? "file_missing" : "file_unavailable");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function openGoals(filename) {
  if (filename !== ":memory:") mkdirSync(dirname(resolve(filename)), { recursive: true });
  const db = new Database(filename, { strict: true });
  db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
  db.exec(
    "CREATE TABLE IF NOT EXISTS chat_goals (id TEXT PRIMARY KEY, objective TEXT NOT NULL, workspace TEXT NOT NULL, checks TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL, updated TEXT NOT NULL);" +
    "CREATE TABLE IF NOT EXISTS chat_goal_events (goal_id TEXT NOT NULL REFERENCES chat_goals(id), revision INTEGER NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(goal_id, revision));"
  );
  const pick = db.prepare("SELECT * FROM chat_goals WHERE id = ?");
  const insert = db.prepare("INSERT INTO chat_goals VALUES (?, ?, ?, ?, 'active', 1, ?)");
  const change = db.prepare("UPDATE chat_goals SET state = ?, revision = ?, updated = ? WHERE id = ?");
  const record = db.prepare("INSERT INTO chat_goal_events VALUES (?, ?, ?, ?, ?)");
  const history = db.prepare("SELECT revision, kind, payload, at FROM chat_goal_events WHERE goal_id = ? ORDER BY revision DESC LIMIT 12");
  const listActive = db.prepare("SELECT id, objective, state, revision, updated FROM chat_goals WHERE state IN ('active','paused') ORDER BY updated DESC LIMIT 30");
  const get = (id) => {
    const row = pick.get(id);
    if (!row) throw new Error("Goal not found.");
    return {
      ...row, checks: JSON.parse(row.checks),
      events: history.all(id).reverse().map((e) => ({ ...e, payload: JSON.parse(e.payload) }))
    };
  };
  const apply = db.transaction((op, params) => {
    const { id } = params;
    let row = pick.get(id);
    const at = new Date().toISOString();
    if (op === "create") {
      const objective = validText(params.objective, "Objective", 2000);
      if (typeof params.workspace !== "string" || !isAbsolute(params.workspace)) throw new Error("Use an absolute workspace directory.");
      const workspace = realpathSync(params.workspace);
      if (!statSync(workspace).isDirectory()) throw new Error("Workspace must be a directory.");
      const checks = JSON.stringify(validateChecks(params.checks));
      if (row) {
        if (row.objective === objective && row.workspace === workspace && row.checks === checks) return get(id);
        throw new Error("That goal ID already has a different contract.");
      }
      insert.run(id, objective, workspace, checks, at);
      record.run(id, 1, "created", "{}", at);
      return get(id);
    }
    if (!row) throw new Error("Goal not found.");
    if (!Number.isSafeInteger(params.revision) || params.revision !== row.revision)
      throw new Error("Goal revision changed; reload status instead of retrying blindly.");
    const rev = row.revision + 1;
    let state = row.state;
    let payload;
    let kind = op;
    if (row.state === "verified" || row.state === "stopped") throw new Error("Goal is terminal; start a new goal for new work.");
    switch (op) {
      case "pause":
        if (state !== "active") throw new Error("Goal is not active.");
        state = "paused";
        break;
      case "resume":
        if (state !== "paused") throw new Error("Goal is not paused.");
        state = "active";
        break;
      case "stop":
        state = "stopped";
        break;
      case "checkpoint":
        if (state !== "active") throw new Error("Resume before recording work.");
        payload = { evidence: validText(params.evidence, "Evidence", 1000), next: validText(params.next, "Next step", 500) };
        break;
      case "verify": {
        if (state !== "active") throw new Error("Resume before verifying.");
        const root = realpathSync(row.workspace);
        if (root !== row.workspace) throw new Error("Workspace identity changed.");
        const results = JSON.parse(row.checks).map((test) => inspect(root, test));
        const verified = results.every((r) => r.pass);
        if (verified) state = "verified";
        kind = verified ? "verified" : "verification_failed";
        payload = { results };
        break;
      }
      default:
        throw new Error("Unknown goal operation.");
    }
    change.run(state, rev, at, id);
    record.run(id, rev, kind, JSON.stringify(payload ?? {}), at);
    return get(id);
  });
  return {
    close() {
      for (const statement of [pick, insert, change, record, history, listActive]) statement.finalize();
      db.close();
    },
    run(op, data) {
      if (op === "list") return listActive.all();
      if (!data || typeof data !== "object" || typeof data.id !== "string" || !idFormat.test(data.id))
        throw new Error("Use a goal ID with 1–64 lowercase letters, digits or hyphens.");
      if (op === "status") return get(data.id);
      return apply.immediate(op, data);
    }
  };
}

if (import.meta.main) {
  try {
    const [op, encoded, explicitDb, ...rest] = process.argv.slice(2);
    if (!op || rest.length || (encoded && (encoded.length > maxInput || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))))
      throw new Error("Usage: bun scripts/chat-goal.mjs <operation> <base64-json> [database]");
    if (explicitDb && !isAbsolute(explicitDb)) throw new Error("Use an absolute goal database path.");
    const base = process.env.LOCALAPPDATA ?? join(homedir(), ".local", "state");
    const store = openGoals(explicitDb ?? join(base, "LocalBridge", "chat-goals.db"));
    try {
      const data = encoded ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) : {};
      console.log(JSON.stringify(store.run(op, data)));
    } finally { store.close(); }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
