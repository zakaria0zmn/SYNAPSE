import { afterEach, describe, expect, it } from "bun:test";
import { linkSync, mkdtempSync, mkdirSync, symlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { JobEngine } from "../src/jobs/engine.ts";
import { createAuthService } from "../src/auth/service.ts";
import { buildRegistry } from "../src/tools/index.ts";
import { createApp } from "../src/http/app.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function setupWorkspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), "synapse-p12-"));
  const wsDir = join(root, "ws");
  const dataDir = join(root, "data");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  writeFileSync(join(wsDir, "note.txt"), "phase12-preview-marker\nsecond line\n", "utf8");
  writeFileSync(join(wsDir, "dot.png"), PNG_1X1);

  const mockAgent = join(root, "mock-agent.ts");
  writeFileSync(
    mockAgent,
    `const prompt = process.argv[2] ?? "";
if (prompt === "FAIL") { console.error("mock-boom"); process.exit(7); }
if (prompt === "SLEEP") { setTimeout(() => process.exit(0), 30000); }
else {
  console.log(JSON.stringify({ ok: true, cwd: process.cwd(), prompt, hasBridgeEnv: Object.keys(process.env).some(k => k.startsWith("BRIDGE_")) }));
}`,
    "utf8",
  );

  const cfgPath = join(root, "config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      publicUrl: "https://p12-fixture.example.com",
      host: "127.0.0.1",
      port: 8799,
      ownerLabel: "SYNAPSE Phase 12 Fixture",
      ownerPassphrase: randomUUID(),
      accessProfile: "workspace",
      defaultCwd: wsDir,
      dataDir,
      workspaces: {
        fixture: { path: wsDir, readOnly: false, allowExec: true },
      },
      agents: {
        mock: {
          command: process.execPath,
          args: ["run", mockAgent, "{prompt}"],
          timeoutMs: 15_000,
        },
      },
      lab: false,
    }),
    "utf8",
  );

  const config = loadConfig(cfgPath, {});
  const db = openDb(config.dataDir);
  const engine = new JobEngine(db, config, () => {});
  const auth = createAuthService({
    db,
    publicUrl: config.publicUrl,
    ownerLabel: config.ownerLabel,
    ownerPassphrase: config.ownerPassphrase,
  });
  const tools = buildRegistry(config);
  const app = createApp({ config, db, engine, auth, tools });

  cleanups.push(async () => {
    await engine.shutdown?.();
    await Bun.sleep(150);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function mcp(token: string, method: string, params: Record<string, unknown> = {}) {
    const res = await app.fetch(
      new Request("https://p12-fixture.example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "MCP-Protocol-Version": "2025-11-25",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "p12", method, params }),
      }),
    );
    return (await res.json()) as {
      result?: {
        content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
        structuredContent?: Record<string, unknown>;
        isError?: boolean;
      };
    };
  }

  return { config, db, engine, auth, tools, mcp, wsDir };
}

describe("Phase 12 - artifact text preview & image delivery", () => {
  it("renders requested UTF-8 preview inside content[0].text and omits it when preview_bytes is 0", async () => {
    const { auth, mcp } = setupWorkspaceFixture();
    const ro = (await auth.mintBypass({ label: "ro", scopes: ["bridge.read"] })).token;

    const noPreview = await mcp(ro, "tools/call", {
      name: "artifact_inspect",
      arguments: { workspace: "fixture", items: [{ path: "note.txt" }] },
    });
    expect(noPreview.result?.isError).toBe(false);
    expect(noPreview.result?.content?.[0]?.text ?? "").not.toContain("phase12-preview-marker");

    const withPreview = await mcp(ro, "tools/call", {
      name: "artifact_inspect",
      arguments: { workspace: "fixture", items: [{ path: "note.txt" }], preview_bytes: 256 },
    });
    expect(withPreview.result?.isError).toBe(false);
    const text = withPreview.result?.content?.[0]?.text ?? "";
    expect(text).toContain("[untrusted text preview");
    expect(text).toContain("phase12-preview-marker");

    const binPreview = await mcp(ro, "tools/call", {
      name: "artifact_inspect",
      arguments: { workspace: "fixture", items: [{ path: "dot.png" }], preview_bytes: 256 },
    });
    expect(binPreview.result?.isError).toBe(false);
    expect(binPreview.result?.content?.[0]?.text ?? "").not.toContain("[untrusted text preview");
  });

  it("decodes valid UTF-16 BOMs without treating malformed UTF-16 or a known binary format as text", async () => {
    const { auth, mcp, wsDir } = setupWorkspaceFixture();
    const ro = (await auth.mintBypass({label: "reader", scopes: ["bridge.read"]})).token;
    const line = "AΩ text";
    const little = Buffer.from(line, "utf16le");
    for (const [name, data, eligible] of [
      ["little.txt", Buffer.concat([Buffer.from([255, 254]), little]), true],
      ["big.txt", Buffer.concat([Buffer.from([254, 255]), Buffer.from(little).swap16()]), true],
      ["malformed.txt", Buffer.from([255, 254, 0x41]), false],
      ["nul.txt", Buffer.from([255, 254, 0x41, 0, 0, 0]), false],
      ["program.exe", Buffer.from("MZfixture"), false],
    ] as const) {
      writeFileSync(join(wsDir, name), data);
      const out = await mcp(ro, "tools/call", {name: "artifact_inspect", arguments: {
        workspace: "fixture", items: [{path: name}], preview_bytes: 256,
      }});
      expect(out.result?.isError).toBe(false);
      if (eligible) {
        expect(out.result?.content?.[0]?.text).toContain("text/plain");
        expect(out.result?.content?.[0]?.text).toContain(line);
      }
      else expect(out.result?.content?.[0]?.text).not.toContain("[untrusted text preview");
    }
  });

  it("exposes bounded workspace_image_read while keeping visual_image_read owner-only", async () => {
    const { config, auth, mcp, tools } = setupWorkspaceFixture();
    expect(tools.has("visual_image_read")).toBe(false);
    expect(tools.has("workspace_image_read")).toBe(true);
    expect(tools.size).toBe(51);

    const ownerTools = buildRegistry({ ...config, accessProfile: "owner" });
    expect(ownerTools.size).toBe(73);
    expect(ownerTools.has("workspace_image_read")).toBe(false);
    expect(ownerTools.has("visual_image_read")).toBe(true);

    const ro = (await auth.mintBypass({ label: "ro", scopes: ["bridge.read"] })).token;
    const imgRes = await mcp(ro, "tools/call", {
      name: "workspace_image_read",
      arguments: { workspace: "fixture", path: "dot.png" },
    });
    expect(imgRes.result?.isError).toBe(false);
    expect(imgRes.result?.content?.[0]?.type).toBe("image");
    expect(imgRes.result?.content?.[0]?.mimeType).toBe("image/png");
    expect(imgRes.result?.content?.[1]?.type).toBe("text");
    expect(imgRes.result?.content?.[1]?.text ?? "").toContain("dot.png image/png");
    expect((imgRes.result?.structuredContent as Record<string, unknown>).transport).toBe("mcp_image_block");

    const escRes = await mcp(ro, "tools/call", {
      name: "workspace_image_read",
      arguments: { workspace: "fixture", path: "C:\\Windows\\win.ini" },
    });
    expect(escRes.result?.isError).toBe(true);
  });
});

describe("Phase 12 - workspace read boundaries", () => {
  it("returns only relative image metadata and refuses invalid or protected targets without path disclosure", async () => {
    const { auth, mcp, wsDir } = setupWorkspaceFixture();
    const ro = (await auth.mintBypass({ label: "ro", scopes: ["bridge.read"] })).token;
    const image = (path: string, options = {}) => mcp(ro, "tools/call", {
      name: "workspace_image_read", arguments: { workspace: "fixture", path, ...options },
    });
    const good = await image("dot.png");
    expect(good.result?.structuredContent?.path).toBe("dot.png");
    expect(good.result?.structuredContent).not.toHaveProperty("absolute_path");
    expect(good.result?.content?.[0]?.data).toBe(PNG_1X1.toString("base64"));
    expect(good.result?.content?.[1]?.text).toContain(String(good.result?.structuredContent?.sha256));
    expect(JSON.stringify(good.result)).not.toContain(wsDir);
    mkdirSync(join(wsDir, "secrets"));
    writeFileSync(join(wsDir, "secrets", "sample.png"), PNG_1X1);
    writeFileSync(join(wsDir, "picture.svg"), "<svg/>");
    for (const [path, options, code] of [
      ["dot.png", { max_bytes: 1 }, "image_too_large"],
      ["missing.png", {}, "path_not_found"],
      ["picture.svg", {}, "unsupported_image_format"],
      ["secrets/sample.png", {}, "protected_file"],
      ["dot.png", { workspace: "nonexistent" }, "unknown_workspace"],
    ] as const) {
      const out = await image(path, options);
      expect(out.result?.isError).toBe(true);
      expect(out.result?.structuredContent).toMatchObject({ error: { code } });
      expect(JSON.stringify(out.result)).not.toContain(wsDir);
    }
    const noRead = (await auth.mintBypass({label: "no-read", scopes: ["bridge.write"]})).token;
    const denied = await mcp(noRead, "tools/call", { name: "workspace_image_read", arguments: { workspace: "fixture", path: "dot.png" } });
    expect(denied.result?.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain(PNG_1X1.toString("base64"));
  });

  it("does not echo protected or multiply-linked text, or trust a marker inside ordinary text", async () => {
    const { auth, mcp, wsDir } = setupWorkspaceFixture();
    const ro = (await auth.mintBypass({ label: "reader", scopes: ["bridge.read"] })).token;
    const marker = "fixture-protected-content";
    writeFileSync(join(wsDir, ".env.fixture"), marker);
    linkSync(join(wsDir, ".env.fixture"), join(wsDir, "alias.txt"));
    for (const path of [".env.fixture", "alias.txt"]) {
      const inspect = await mcp(ro, "tools/call", { name: "artifact_inspect", arguments: {
        workspace: "fixture", items: [{path}], preview_bytes: 256,
      } });
      expect(inspect.result?.isError).toBe(false);
      expect(JSON.stringify(inspect.result)).not.toContain(marker);
    }
    writeFileSync(join(wsDir, "ordinary.txt"), "[text truncated; ordinary fixture text]");
    const ordinary = await mcp(ro, "tools/call", { name: "artifact_inspect", arguments: {
      workspace: "fixture", items: [{path: "ordinary.txt"}], preview_bytes: 128,
    } });
    expect(ordinary.result?.structuredContent?.text_truncated).toBe(false);
    expect(ordinary.result?.content?.[0]?.text).toContain("[text truncated; ordinary fixture text]");
  });

  // File symlinks can require elevated privileges on Windows. Do not assume them.
  it.skipIf(process.platform === "win32")("rejects a symlink even when the leaf target is another valid image in the same workspace", async () => {
    const { auth, mcp, wsDir } = setupWorkspaceFixture();
    symlinkSync("dot.png", join(wsDir, "alias.png"));
    const ro = (await auth.mintBypass({ label: "reader", scopes: ["bridge.read"] })).token;
    const out = await mcp(ro, "tools/call", {name: "workspace_image_read", arguments: {workspace: "fixture", path: "alias.png"}});
    expect(out.result?.isError).toBe(true);
    expect(out.result?.structuredContent).toMatchObject({error: {code: "unsupported_operation"}});
    expect(JSON.stringify(out.result)).not.toContain(PNG_1X1.toString("base64"));
  });
});

describe("Phase 12 - bounded coding-agent (agent_run) lifecycle", () => {
  it("enforces scope, runs a local mock in the requested cwd without BRIDGE_* env, deduplicates, handles conflict, failure, and cancel", async () => {
    // Seed a non-secret parent value; absence in the child must not be vacuous.
    const previousSentinel = process.env.BRIDGE_P12_TEST_SENTINEL;
    process.env.BRIDGE_P12_TEST_SENTINEL = "fixture";
    cleanups.push(() => {
      if (previousSentinel === undefined) delete process.env.BRIDGE_P12_TEST_SENTINEL;
      else process.env.BRIDGE_P12_TEST_SENTINEL = previousSentinel;
    });
    const { auth, mcp, wsDir } = setupWorkspaceFixture();
    const ro = (await auth.mintBypass({ label: "ro", scopes: ["bridge.read"] })).token;
    const agent = (await auth.mintBypass({ label: "agent", scopes: ["bridge.read", "bridge.exec", "bridge.agent"] })).token;

    // agent_list allowed for read-only; agent_run blocked
    const listRes = await mcp(ro, "tools/call", { name: "agent_list", arguments: {} });
    expect(listRes.result?.isError).toBe(false);
    expect(JSON.stringify(listRes.result)).toContain("mock");

    const roRun = await mcp(ro, "tools/call", {
      name: "agent_run",
      arguments: { agent: "mock", workspace: "fixture", prompt: "hello", wait_ms: 5000 },
    });
    expect(roRun.result?.isError).toBe(true);

    // Bounded run with idempotency_key
    const run1 = await mcp(agent, "tools/call", {
      name: "agent_run",
      arguments: { agent: "mock", workspace: "fixture", prompt: "hello-p12", idempotency_key: "p12-agent-001", wait_ms: 5000 },
    });
    expect(run1.result?.isError).toBe(false);
    const s1 = run1.result?.structuredContent as { job_id: string; status: string; output?: string };
    expect(s1.status).toBe("succeeded");
    expect(s1.job_id).toBeTruthy();
    const parsedOut = JSON.parse((run1.result?.content?.[0]?.text ?? "").split("\n").find((l) => l.startsWith("{")) ?? "{}");
    expect(parsedOut.hasBridgeEnv).toBe(false);
    expect(String(parsedOut.cwd).toLowerCase()).toBe(wsDir.toLowerCase());

    // Exact replay deduplicates to same job_id
    const runDup = await mcp(agent, "tools/call", {
      name: "agent_run",
      arguments: { agent: "mock", workspace: "fixture", prompt: "hello-p12", idempotency_key: "p12-agent-001", wait_ms: 5000 },
    });
    const sDup = runDup.result?.structuredContent as { job_id: string; deduplicated?: boolean };
    expect(sDup.job_id).toBe(s1.job_id);
    expect(sDup.deduplicated).toBe(true);

    // Conflicting prompt with same idempotency_key is refused
    const runConflict = await mcp(agent, "tools/call", {
      name: "agent_run",
      arguments: { agent: "mock", workspace: "fixture", prompt: "different-prompt", idempotency_key: "p12-agent-001", wait_ms: 1000 },
    });
    expect(runConflict.result?.isError).toBe(true);
    expect(runConflict.result?.structuredContent).toMatchObject({ error: { code: "idempotency_conflict" } });

    // Non-zero exit surfaced as failed
    const runFail = await mcp(agent, "tools/call", {
      name: "agent_run",
      arguments: { agent: "mock", workspace: "fixture", prompt: "FAIL", wait_ms: 5000 },
    });
    expect((runFail.result?.structuredContent as { status: string }).status).toBe("failed");

    // Long-running job cancelled cleanly via job_cancel
    const runSleep = await mcp(agent, "tools/call", {
      name: "agent_run",
      arguments: { agent: "mock", workspace: "fixture", prompt: "SLEEP", wait_ms: 0 },
    });
    const sleepJobId = (runSleep.result?.structuredContent as { job_id: string }).job_id;
    const cancelRes = await mcp(agent, "tools/call", { name: "job_cancel", arguments: { job_id: sleepJobId } });
    expect(cancelRes.result?.isError).toBe(false);
    expect(cancelRes.result?.structuredContent).toMatchObject({ job_id: sleepJobId, status: "cancelled" });
    const terminal = await mcp(agent, "tools/call", { name: "job_get", arguments: { job_id: sleepJobId, wait_ms: 1000 } });
    expect(terminal.result?.structuredContent).toMatchObject({ job_id: sleepJobId, status: "cancelled" });
  });
});
