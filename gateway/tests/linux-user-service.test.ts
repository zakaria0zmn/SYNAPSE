import { test, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeDefaultConfig } from "../src/config.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const linuxTest = process.platform === "linux" ? test : test.skip;
const marker = "synthetic-private-marker-not-for-service-stdout";

function start(root: string, cfgFile: string, args: string[] = [], guarded = true) {
  const proc = Bun.spawn([process.execPath, cli, "serve",
    ...(guarded ? ["--loopback-only", "--config-only", "--config", cfgFile] : []), ...args], {
    cwd: root, stdout: "pipe", stderr: "pipe", stdin: "ignore",
    env: {...process.env, BRIDGE_CONFIG: join(root, "must-not-open.json"), BRIDGE_HOST: "0.0.0.0",
      BRIDGE_PUBLIC_URL: `https://example.invalid/${marker}`, BRIDGE_PASSPHRASE: marker},
  });
  return { proc, stdout: new Response(proc.stdout).text(), stderr: new Response(proc.stderr).text() };
}

async function finish(child: ReturnType<typeof start>) {
  let kill: ReturnType<typeof setTimeout> | undefined;
  try {
    kill = setTimeout(() => child.proc.kill("SIGKILL"), 5000);
    const code = await child.proc.exited;
    return { code, logs: await child.stdout + await child.stderr };
  } finally {
    clearTimeout(kill);
  }
}

async function expectHealthy(child: ReturnType<typeof start>, port: number) {
  for (let i = 0; i < 100 && child.proc.exitCode === null; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(250) });
      if (response.ok) return;
    } catch { /* wait for the exact foreground process */ }
    await Bun.sleep(25);
  }
  throw new Error("Local service health never became ready");
}

linuxTest("guarded startup rejects malformed, misplaced and public configs without exposing them", async () => {
  const root = mkdtempSync(join(tmpdir(), "synapse-service-guard-"));
  try {
    const cfgFile = join(root, "gateway.json");
    writeFileSync(cfgFile, `{"ownerPassphrase":"${marker}"`);
    const malformed = await finish(start(root, cfgFile));
    expect(malformed.code).not.toBe(0);
    expect(malformed.logs).toContain("Could not load loopback service configuration");
    expect(malformed.logs).not.toContain(marker);

    const config = writeDefaultConfig(cfgFile, Bun.password.hashSync(marker));
    config.host = "0.0.0.0";
    config.dataDir = join(root, "must-not-create");
    writeFileSync(cfgFile, JSON.stringify(config));
    const exposed = await finish(start(root, cfgFile));
    expect(exposed.code).not.toBe(0);
    expect(exposed.logs).toContain("Loopback service requires host 127.0.0.1");
    expect(existsSync(config.dataDir)).toBe(false);

    config.host = "127.0.0.1";
    config.publicUrl = `http://127.0.0.1:8787/?token=${marker}`;
    writeFileSync(cfgFile, JSON.stringify(config));
    const wrongOrigin = await finish(start(root, cfgFile));
    expect(wrongOrigin.code).not.toBe(0);
    expect(wrongOrigin.logs).not.toContain(marker);
    expect(existsSync(config.dataDir)).toBe(false);

    config.publicUrl = `https://test.example/?token=${marker}`;
    writeFileSync(cfgFile, JSON.stringify(config));
    const unsafeTls = await finish(start(root, cfgFile));
    expect(unsafeTls.code).not.toBe(0);
    expect(unsafeTls.logs).not.toContain(marker);
    expect(existsSync(config.dataDir)).toBe(false);

    const portOverride = await finish(start(root, cfgFile, ["--port", "0"]));
    expect(portOverride.code).not.toBe(0);
    expect(portOverride.logs).toContain("Loopback-only startup needs");

    const unsafeArgs = await finish(start(root, cfgFile, ["--loopback-only", "--config", cfgFile], false));
    expect(unsafeArgs.code).not.toBe(0);
    expect(unsafeArgs.logs).toContain("needs --config-only");
  } finally { rmSync(root, {recursive: true, force: true}); }
}, 25000);

linuxTest("guarded foreground service fails on an occupied port; later TERM and relaunch preserve state", async () => {
  const root = mkdtempSync(join(tmpdir(), "synapse service % "));
  const cfgFile = join(root, "gateway.json");
  let listener: Bun.Server<undefined> | undefined;
  let child: ReturnType<typeof start> | undefined;
  try {
    const config = writeDefaultConfig(cfgFile, Bun.password.hashSync(marker));
    listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("occupied", {status: 418}) });
    const port = listener.port!;
    config.port = port;
    config.publicUrl = `http://127.0.0.1:${port}`;
    const localOrigin = config.publicUrl;
    config.dataDir = join(root, "guarded-service-state");
    writeFileSync(cfgFile, JSON.stringify(config));
    const occupied = await finish(start(root, cfgFile));
    expect(occupied.code).not.toBe(0);
    expect(occupied.logs).not.toContain(marker);
    expect(existsSync(config.dataDir)).toBe(false);
    expect(await (await fetch(config.publicUrl)).text()).toBe("occupied");
    await listener.stop(true);
    listener = undefined;

    for (const advertisedOrigin of [localOrigin, "https://gateway.example.invalid"]) {
      config.publicUrl = advertisedOrigin;
      writeFileSync(cfgFile, JSON.stringify(config));
      const original = readFileSync(cfgFile, "utf8");
      child = start(root, cfgFile);
      await expectHealthy(child, port);
      const denied = await fetch(`${localOrigin}/mcp`, { method: "POST", body: "{}" });
      expect(denied.status).toBe(401);
      child.proc.kill("SIGTERM");
      const stopped = await finish(child);
      child = undefined;
      expect(stopped.code).toBe(0);
      expect(stopped.logs).toContain("serve.stop");
      expect(stopped.logs).not.toContain(marker);
      expect(stopped.logs).not.toContain("$argon2");
      expect(stopped.logs).not.toContain("gateway.example.invalid");
      expect(readFileSync(cfgFile, "utf8")).toBe(original);
    }
  } finally {
    await listener?.stop(true);
    if (child) { child.proc.kill("SIGTERM"); await finish(child); }
    rmSync(root, {recursive: true, force: true});
  }
}, 25000);
