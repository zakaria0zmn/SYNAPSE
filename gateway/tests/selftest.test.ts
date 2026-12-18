import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, readCounter, setKv } from "../src/db.ts";
import { makeOwnerConfig, makeTempDir } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

// An empty agent registry and no agent name make the dummy jobs inert even on
// a regressed CLI that mistakenly runs startup recovery against this database.
for (const mode of ["default", "explicit", "environment", "data override", "invalid override", "unconfigured", "proxy"] as const) {
  test(`selftest isolates installation state: ${mode}`, async () => {
    const root = makeTempDir("bridge-selftest-check-");
    let proxyRequests = 0;
    const proxy = mode === "proxy" ? Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch() { proxyRequests++; return new Response("No proxy expected", { status: 502 }); },
    }) : undefined;
    try {
      const temp = join(root, "temp");
      mkdirSync(temp);
      const config = makeOwnerConfig(root, { ownerPassphrase: "synthetic-selftest-only" });
      const path = join(root, mode === "default" ? "bridge.config.json" : "sentinel.json");
      const saved = JSON.stringify(config);
      writeFileSync(path, saved);
      const db = openDb(config.dataDir);
      try {
        setKv(db, "lab_counter", "77");
        for (const status of ["running", "queued"]) {
          db.run("INSERT INTO jobs (id, workspace, kind, command, cwd, status, created_at, timeout_ms) " +
            "VALUES (?, 'scratch', 'agent', '', ?, ?, 1, 1000)", [status, root, status]);
        }
      } finally { db.close(); }

      const dbPath = join(config.dataDir, "bridge.db");
      const before = readFileSync(dbPath);
      const files = readdirSync(config.dataDir).sort();
      const env: Record<string, string> = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SYSTEMROOT|WINDIR|PATHEXT)$/i.test(key))),
        PATH: root, TEMP: temp, TMP: temp, TMPDIR: temp,
      };
      if (proxy) env.HTTP_PROXY = env.ALL_PROXY = "http://127.0.0.1:" + proxy.port;
      const args = [process.execPath, cli, "selftest"];
      if (mode === "explicit") args.push("--config", path);
      if (mode === "environment") env.BRIDGE_CONFIG = path;
      if (mode === "data override") {
        env.BRIDGE_CONFIG = join(root, "missing.json");
        env.BRIDGE_DATA_DIR = config.dataDir;
      }
      if (mode === "invalid override") env.BRIDGE_PORT = "0"; // invalid override must not affect the fixture
      const child = Bun.spawn(args, { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      const unchanged = before.equals(readFileSync(dbPath));
      expect(readdirSync(config.dataDir).sort()).toEqual(files);
      const check = openDb(config.dataDir);
      try {
        expect(check.query("SELECT id, status FROM jobs ORDER BY id").all()).toEqual([
          { id: "queued", status: "queued" }, { id: "running", status: "running" },
        ]);
        expect(readCounter(check, "lab_counter")).toBe(77);
      } finally { check.close(); }
      expect(unchanged).toBe(true);
      expect(readFileSync(path, "utf8")).toBe(saved);
      expect(existsSync(join(root, "bridge.config.json"))).toBe(mode === "default");
      expect(readdirSync(temp).filter(name => name.startsWith("local-bridge-selftest-"))).toEqual([]);
      expect(proxyRequests).toBe(0);
      expect(code).toBe(0);
      expect(stderr).toBe("");
      expect(stdout.match(/^PASS  /gm)).toHaveLength(6);
      expect(stdout).toContain('"counter":1');
      expect(stdout).not.toContain(config.ownerPassphrase);
      expect(stdout).not.toContain(root);
      expect(stdout).not.toContain("job.start");
    } finally {
      proxy?.stop(true);
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }, 20_000);
}
