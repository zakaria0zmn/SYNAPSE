import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnerConfig, makeTempDir } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

async function doctor(path: string, ...options: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SYSTEMROOT|TEMP|TMP|WINDIR|PATHEXT)$/i.test(key)));
  const child = Bun.spawn([process.execPath, cli, "doctor", "--config", path, ...options], {
    // No real tunnel tools, no owner settings. --config-only must ignore the invalid port.
    cwd: dirname(path), env: { ...env, PATH: dirname(path), BRIDGE_PORT: "0" },
    stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr, text: stdout + stderr };
}

test("connection doctor distinguishes loopback health from remote acceptance without touching the database", async () => {
  const root = makeTempDir("bridge-doctor-");
  const path = join(root, "owner.json");
  const calls: string[] = [];
  let state = "healthy";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    calls.push([request.method, new URL(request.url).pathname, request.headers.has("authorization")].join(" "));
    if (state === "unavailable") return new Response(null, { status: 503 });
    return Response.json({ ok: true, service: "local-bridge", lab: state === "lab" });
  } });
  try {
    const config = makeOwnerConfig(root, { port: server.port, publicUrl: "https://fixture.invalid" });
    writeFileSync(path, JSON.stringify(config));
    const check = () => doctor(path, "--connection", "--config-only");
    const healthy = await check();
    expect(healthy.code).toBe(0);
    expect(healthy.text).toContain("Local gateway responded");
    expect(healthy.text).toContain("not tested");
    expect(healthy.text).not.toContain(config.ownerPassphrase);
    expect(healthy.text).not.toContain(config.publicUrl);
    state = "lab";
    const wrong = await check();
    expect(wrong.code).toBe(1);
    expect(wrong.text).toContain("unexpected service");
    state = "unavailable";
    const offline = await check();
    expect(offline.code).toBe(1);
    expect(offline.text).toContain("No healthy response");
    expect(offline.text).toContain("outcome");
    writeFileSync(path + ".owner-stopped", "owner stop requested");
    const stopped = await check();
    expect(stopped.code).toBe(1);
    expect(stopped.text).toContain("Owner stop");
    expect(readFileSync(path + ".owner-stopped", "utf8")).toBe("owner stop requested");
    expect(calls).toEqual(Array(3).fill("GET /health false"));
    expect(existsSync(config.dataDir)).toBe(false);
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);

test("connection doctor diagnoses missing or unsafe settings without printing their values", async () => {
  const root = makeTempDir("bridge-doctor-");
  const path = join(root, "owner.json");
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return new Response("unexpected probe", { status: 503 });
  } });
  try {
    const check = () => doctor(path, "--connection", "--config-only");
    const missing = await check();
    expect(missing.code).toBe(1);
    expect(missing.text).toContain("No configuration");
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, '{"ownerPassphrase": "private-fixture", bad}');
    const invalid = await check();
    expect(invalid.code).toBe(1);
    expect(invalid.text).not.toContain("private-fixture");
    const config = makeOwnerConfig(root, { publicUrl: "https://fixture.invalid", port: server.port });
    for (const [override, reason] of [
      [{ lab: true }, "lab"],
      [{ host: "fixture.invalid" }, "loopback"],
      [{ publicUrl: "https://127.0.0.2" }, "local only"],
      [{ publicUrl: "https://[::1]" }, "local only"],
      [{ publicUrl: "https://0.0.0.0" }, "local only"],
      [{ publicUrl: "https://private-fixture@example.invalid/" }, "HTTPS"],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...config, ...override }));
      const result = await check();
      expect(result.code).toBe(1);
      expect(result.text).toContain(reason);
      expect(result.text).not.toContain("private-fixture");
    }
    writeFileSync(path, JSON.stringify(config));
    const typo = await doctor(path, "--connecton", "--config-only");
    expect(typo.code).toBe(1);
    expect(typo.text).toContain("Usage:");
    expect(requests).toBe(0);
    expect(existsSync(config.dataDir)).toBe(false);
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 25_000);

test("setup doctor does not report missing workspaces or local-only public URLs as OK", async () => {
  const root = makeTempDir("bridge-doctor-");
  const path = join(root, "owner.json");
  try {
    const config = makeOwnerConfig(root, { workspaces: { missing: { path: "not-created" } } });
    writeFileSync(path, JSON.stringify(config));
    const result = await doctor(path, "--config-only");
    expect(result.code).toBe(0);
    expect(result.text).toMatch(/WARN +workspaces/);
    expect(result.text).toMatch(/WARN +public url/);
    expect(result.text).toMatch(/WARN +cloudflared +Unavailable/);
    expect(existsSync(join(config.dataDir, "bridge.db"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test("connection JSON emits one redacted v1 result, never hosted acceptance or setup", async () => {
  const root = makeTempDir("bridge-doctor-json-");
  const path = join(root, "private-config.json");
  const calls: string[] = [];
  let state = "healthy";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    calls.push([request.method, new URL(request.url).pathname, request.headers.has("authorization")].join(" "));
    if (state === "unavailable") return new Response("private-error", { status: 503 });
    if (state === "redirect") return new Response(null, { status: 302, headers: { Location: "/private-target" } });
    return Response.json({ ok: true, service: "local-bridge", lab: false, detail: "private-response" });
  } });
  const check = async (code: string, local_health = "not_tested", flags = ["--connection"]) => {
    const result = await doctor(path, "--config-only", "--json", ...flags);
    expect(result.code).toBe(code === "local_healthy" ? 0 : 1);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual({ schema_version: 1, code, local_health, hosted_access: "not_tested" });
  };
  try {
    const config = makeOwnerConfig(root, { port: server.port, publicUrl: "https://private-host.invalid" });
    await check("config_missing");
    writeFileSync(path, '{"ownerPassphrase":"private-data", bad}');
    await check("config_invalid");
    for (const [code, override] of [
      ["lab_config", { lab: true }],
      ["non_loopback", { host: "private-host.invalid" }],
      ["public_url_local", { publicUrl: "https://localhost" }],
      ["public_url_invalid", { publicUrl: "https://private-data@fixture.invalid" }],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...config, ...override }));
      await check(code);
    }
    writeFileSync(path, JSON.stringify(config));
    await check("invalid_arguments", "not_tested", []);
    await check("invalid_arguments", "not_tested", ["--connecton"]);
    await check("invalid_arguments", "not_tested", ["--connection=false"]);
    expect(calls).toEqual([]);
    await check("local_healthy", "healthy");
    state = "unavailable";
    await check("unavailable", "unavailable");
    state = "redirect";
    await check("wrong_service", "wrong_service");
    writeFileSync(path + ".owner-stopped", "owner stop requested");
    await check("owner_stopped");
    expect(readFileSync(path + ".owner-stopped", "utf8")).toBe("owner stop requested");
    expect(calls).toEqual(Array(3).fill("GET /health false"));
    expect(existsSync(config.dataDir)).toBe(false);
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
