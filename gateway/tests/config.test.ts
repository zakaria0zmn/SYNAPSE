import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { loadConfig, writeDefaultConfig } from "../src/config.ts";
import { defaultExecShell } from "../src/util/exec-shell.ts";
import { makeTempDir } from "./helpers.ts";

describe("config", () => {
  test("writes and reloads a default config", () => {
    const dir = makeTempDir("config-");
    const path = join(dir, "bridge.config.json");
    writeDefaultConfig(path, "secret-passphrase");
    const c = loadConfig(path);
    expect(c.publicUrl).toBe("http://127.0.0.1:8787");
    expect(c.exec.shell).toBe(defaultExecShell());
    expect(c.exec.maxConcurrent).toBeGreaterThan(0);
    expect(c.workspaces.scratch?.path).toContain("scratch");
  });

  test("applies env overrides", () => {
    const dir = makeTempDir("config-env-");
    const path = join(dir, "bridge.config.json");
    writeDefaultConfig(path, "secret-passphrase");
    const prev = { ...process.env };
    try {
      process.env.BRIDGE_PUBLIC_URL = "https://bridge.example.com";
      process.env.BRIDGE_PORT = "9999";
      const c = loadConfig(path);
      expect(c.publicUrl).toBe("https://bridge.example.com");
      expect(c.port).toBe(9999);
    } finally {
      process.env = prev as typeof process.env;
    }
  });

  test("large private downloads default off and explicit config wins over the fallback env", () => {
    const dir = makeTempDir("config-private-downloads-");
    const path = join(dir, "bridge.config.json");
    const fixture = writeDefaultConfig(path, "secret-passphrase");
    const env = { LOCAL_BRIDGE_LARGE_DOWNLOADS: "true" };
    expect(loadConfig(path, {}).largePrivateDownloads ?? false).toBe(false);
    expect(loadConfig(path, env).largePrivateDownloads).toBe(true);
    for (const largePrivateDownloads of [false, true]) {
      writeFileSync(path, JSON.stringify({ ...fixture, largePrivateDownloads }));
      expect(loadConfig(path, env).largePrivateDownloads).toBe(largePrivateDownloads);
      expect(loadConfig(path, {}).largePrivateDownloads).toBe(largePrivateDownloads);
    }
  });

  test("rejects an invalid port", () => {
    const dir = makeTempDir("config-bad-");
    const path = join(dir, "bridge.config.json");
    writeDefaultConfig(path, "secret-passphrase");
    const valid = loadConfig(path);
    for (const port of [1, 65535]) {
      writeFileSync(path, JSON.stringify({ ...valid, port }));
      expect(loadConfig(path).port).toBe(port);
    }
    for (const port of [0, 65536]) {
      writeFileSync(path, JSON.stringify({ ...valid, port }));
      expect(() => loadConfig(path)).toThrow(/"path":\s*\[\s*"port"/);
    }
  });

  test("new configs initialise a read-only workspace in lab mode", () => {
    const dir = makeTempDir("config-owner-");
    const path = join(dir, "bridge.config.json");
    writeDefaultConfig(path, "secret-passphrase");
    const c = loadConfig(path);
    expect(c.accessProfile).toBe("workspace");
    expect(c.lab).toBe(true);
    expect(c.workspaces.scratch).toMatchObject({readOnly:true,allowExec:false});
    expect(isAbsolute(c.defaultCwd)).toBe(true);
    expect(c.defaultCwd).toBe(resolve(dir));
  });

  test("an explicit workspace profile and default cwd are honoured", () => {
    const dir = makeTempDir("config-workspace-");
    const path = join(dir, "bridge.config.json");
    writeDefaultConfig(path, "secret-passphrase", { accessProfile: "workspace", defaultCwd: "./work" });
    const c = loadConfig(path);
    expect(c.accessProfile).toBe("workspace");
    expect(c.defaultCwd).toBe(resolve(dir, "work"));
  });

  test("configs written before the profile existed stay in the workspace profile", () => {
    const dir = makeTempDir("config-legacy-");
    const path = join(dir, "bridge.config.json");
    writeFileSync(
      path,
      JSON.stringify({
        publicUrl: "http://127.0.0.1:8787",
        ownerPassphrase: "secret-passphrase",
        dataDir: "./data",
        workspaces: {},
      }),
    );
    const c = loadConfig(path);
    expect(c.accessProfile).toBe("workspace");
    expect(c.defaultCwd).toBe(resolve(dir));
  });

  test("an absolute default cwd is kept", () => {
    const dir = makeTempDir("config-abs-");
    const path = join(dir, "bridge.config.json");
    const absolute = resolve(dir, "elsewhere");
    writeDefaultConfig(path, "secret-passphrase", { accessProfile: "owner", defaultCwd: absolute });
    expect(loadConfig(path).defaultCwd).toBe(absolute);
  });
});
