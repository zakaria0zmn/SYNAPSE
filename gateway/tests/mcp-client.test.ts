import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/http/app.ts";
import { buildRegistry } from "../src/tools/index.ts";
import { JobEngine } from "../src/jobs/engine.ts";
import { fakeAuth, makeConfig, makeTempDir, memoryDb } from "./helpers.ts";

const root = makeTempDir("mcp-client-");
const config = makeConfig(root, { lab: true });
const db = memoryDb();
const engine = new JobEngine(db, config);
const app = createApp({ config, db, engine, auth: fakeAuth("good-token"), tools: buildRegistry(config) });
let server: ReturnType<typeof Bun.serve>;
let client: Client;

beforeAll(async () => {
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
    requestInit: { headers: { Authorization: "Bearer good-token" } },
  });
  client = new Client({ name: "bridge-test", version: "1.0.0" });
  await client.connect(transport);
});

afterAll(async () => {
  await client?.close().catch(() => {});
  server?.stop(true);
  engine.shutdown();
  await Bun.sleep(200);
  db.close();
});

describe("official MCP client", () => {
  test("connects, lists tools and calls one", async () => {
    const list = await client.listTools();
    expect(list.tools.map((t) => t.name).sort()).toEqual(["echo", "get_counter", "increment_counter", "ping"]);

    const result = await client.callTool({ name: "echo", arguments: { text: "hello from the SDK" } });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("hello from the SDK");
  });

  test("reads structured results and rejects bad input", async () => {
    const ping = await client.callTool({ name: "ping", arguments: {} });
    expect(JSON.stringify(ping.structuredContent ?? ping.content)).toContain("pong");

    const bad = await client.callTool({ name: "echo", arguments: { text: "x".repeat(2000) } });
    expect(bad.isError).toBe(true);
  });
});
