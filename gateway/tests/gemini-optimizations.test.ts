import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "../src/db.ts";
import { JobEngine } from "../src/jobs/engine.ts";
import { buildRegistry, executeTool } from "../src/tools/index.ts";
import { ALL_SCOPES, type BridgeConfig } from "../src/config.ts";
import { handleMcpRequest } from "../src/mcp/server.ts";

function makeConfig(root: string): BridgeConfig {
  return {
    publicUrl: "http://127.0.0.1:65257",
    host: "127.0.0.1",
    port: 65257,
    ownerLabel: "test",
    ownerPassphrase: "test-passphrase-1234",
    accessProfile: "owner",
    defaultCwd: root,
    dataDir: root,
    workspaces: {},
    exec: {
      shell: "powershell",
      maxTimeoutMs: 60_000,
      defaultTimeoutMs: 30_000,
      maxConcurrent: 3,
      maxOutputBytes: 1_048_576,
      denyPatterns: [],
      env: {},
    },
    agents: {},
    lab: false,
    retention: {
      enabled: false,
      jobMaxAgeDays: 30,
      jobMaxCount: 5000,
      auditMaxAgeDays: 90,
      maintenanceIntervalHours: 24,
      vacuumAfterPrune: false,
    },
  };
}

describe("Gemini SYNAPSE optimizations & expanded capabilities", () => {
  test("fs_edit matches LF old_text against CRLF Windows files and preserves CRLF", async () => {
    const root = mkdtempSync(join(tmpdir(), "synapse-crlf-"));
    const db = new Database(":memory:");
    migrate(db);
    const config = makeConfig(root);
    const engine = new JobEngine(db, config);
    const tools = buildRegistry(config);
    const ctx = { db, config, engine, principal: { sub: "owner", scopes: [...ALL_SCOPES], kind: "oauth" as const } };
    try {
      const file = join(root, "crlf.txt");
      writeFileSync(file, "line1\r\nline2\r\nline3\r\n", "utf8");
      const res = await executeTool(tools, "fs_edit", {
        path: file,
        old_text: "line1\nline2",
        new_text: "LINE1\nLINE2",
      }, ctx);
      expect(res.isError).toBeFalsy();
      expect(readFileSync(file, "utf8")).toBe("LINE1\r\nLINE2\r\nline3\r\n");
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fs_edit_many atomically validates all files before writing any", async () => {
    const root = mkdtempSync(join(tmpdir(), "synapse-edit-many-"));
    const db = new Database(":memory:");
    migrate(db);
    const config = makeConfig(root);
    const engine = new JobEngine(db, config);
    const tools = buildRegistry(config);
    const ctx = { db, config, engine, principal: { sub: "owner", scopes: [...ALL_SCOPES], kind: "oauth" as const } };
    try {
      const f1 = join(root, "a.txt");
      const f2 = join(root, "b.txt");
      writeFileSync(f1, "alpha\r\nbeta\r\n", "utf8");
      writeFileSync(f2, "gamma\r\ndelta\r\n", "utf8");

      // Failure on 2nd file must leave 1st file completely untouched.
      const failRes = await executeTool(tools, "fs_edit_many", {
        edits: [
          { path: f1, old_text: "alpha\nbeta", new_text: "ALPHA\nBETA" },
          { path: f2, old_text: "MISSING", new_text: "NOPE" },
        ],
      }, ctx);
      expect(failRes.isError).toBe(true);
      expect(readFileSync(f1, "utf8")).toBe("alpha\r\nbeta\r\n");

      // Valid multi-file batch succeeds in 1 call and preserves CRLF.
      const okRes = await executeTool(tools, "fs_edit_many", {
        edits: [
          { path: f1, old_text: "alpha\nbeta", new_text: "ALPHA\nBETA" },
          { path: f2, old_text: "gamma\ndelta", new_text: "GAMMA\nDELTA" },
        ],
      }, ctx);
      expect(okRes.isError).toBeFalsy();
      expect((okRes.structured as { count: number }).count).toBe(2);
      expect(readFileSync(f1, "utf8")).toBe("ALPHA\r\nBETA\r\n");
      expect(readFileSync(f2, "utf8")).toBe("GAMMA\r\nDELTA\r\n");
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("exec supports fast per-call shell='cmd' override", async () => {
    const root = mkdtempSync(join(tmpdir(), "synapse-cmd-"));
    const db = new Database(":memory:");
    migrate(db);
    const config = makeConfig(root);
    const engine = new JobEngine(db, config);
    const tools = buildRegistry(config);
    const ctx = { db, config, engine, principal: { sub: "owner", scopes: [...ALL_SCOPES], kind: "oauth" as const } };
    try {
      const res = await executeTool(tools, "exec", {
        command: "echo fast-cmd-ok",
        cwd: root,
        shell: "cmd",
      }, ctx);
      expect(res.isError).toBeFalsy();
      expect(res.text).toContain("fast-cmd-ok");
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("MCP project_list returns a record structuredContent (never an array)", async () => {
    const root = mkdtempSync(join(tmpdir(), "synapse-mcp-plist-"));
    const db = new Database(":memory:");
    migrate(db);
    const config = makeConfig(root);
    const engine = new JobEngine(db, config);
    const tools = buildRegistry(config);
    try {
      const req = new Request("http://127.0.0.1/mcp", {
        method: "POST",
        headers: { accept: "application/json, text/event-stream", "content-type": "application/json", "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "project_list", arguments: {} } }),
      });
      const res = await handleMcpRequest(req, {
        tools,
        principal: { sub: "owner", scopes: [...ALL_SCOPES], kind: "oauth" },
        baseContext: { db, config, engine },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { result?: { structuredContent?: unknown; isError?: boolean } };
      expect(body.result?.isError).toBeFalsy();
      expect(Array.isArray(body.result?.structuredContent)).toBe(false);
      expect(typeof body.result?.structuredContent).toBe("object");
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fs_glob finds matching files in one fast call", async () => {
    const root = mkdtempSync(join(tmpdir(), "synapse-glob-"));
    const db = new Database(":memory:");
    migrate(db);
    const config = makeConfig(root);
    const engine = new JobEngine(db, config);
    const tools = buildRegistry(config);
    const ctx = { db, config, engine, principal: { sub: "owner", scopes: [...ALL_SCOPES], kind: "oauth" as const } };
    try {
      writeFileSync(join(root, "alpha.ts"), "export const a = 1;\n", "utf8");
      writeFileSync(join(root, "beta.txt"), "hello\n", "utf8");
      const res = await executeTool(tools, "fs_glob", { path: root, pattern: "*.ts" }, ctx);
      expect(res.isError).toBeFalsy();
      const s = res.structured as { files: string[]; count: number };
      expect(s.count).toBe(1);
      expect(s.files[0]).toContain("alpha.ts");

      const batch = await executeTool(tools, "inspect_batch", {
        operations: [
          { id: "g1", op: "glob", path: root, pattern: "*.ts" },
          { id: "r1", op: "read", path: join(root, "alpha.ts") },
        ],
      }, ctx);
      expect(batch.isError).toBeFalsy();
      expect(batch.text).toContain("alpha.ts");
      expect(batch.text).toContain("export const a = 1;");
    } finally {
      engine.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
