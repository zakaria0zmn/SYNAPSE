import { readFile, writeFile } from "node:fs/promises";
import { ALL_SCOPES, type BridgeConfig } from "../src/config.ts";
import { handleMcpRequest } from "../src/mcp/server.ts";
import { buildRegistry } from "../src/tools/index.ts";
import { makeWorkerSource } from "../site-owner/build.mjs";

if (!process.argv.slice(2).every(arg => arg === "--check"))
  throw Error("Usage: bun scripts/report-tool-catalog.ts [--check]");

const assert = (ok: unknown, message: string) => { if (!ok) throw Error(message); };
const eq = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b);
const order = (a: string, b: string) => a.localeCompare(b, 'en');
const names = (d: Array<{ name: string }>) => d.map(item => item.name).sort(order);
const path = new URL("../docs/TOOL_CATALOG.md", import.meta.url);
function request() {
  return new Request("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      "accept": "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}
async function list(response: Response) {
  if (!response.ok) throw Error("In-process discovery rejected: " + response.status);
  const out = await response.json() as { result?: { tools?: Array<{ name: string }> } };
  if (!Array.isArray(out.result?.tools)) throw Error("In-process discovery did not return a catalog");
  return names(out.result.tools);
}
const profile = async (accessProfile: "workspace" | "owner", lab: boolean = false) => {
  // buildRegistry uses only these two fields. tools/list invokes no tool handler,
  // so no database, socket, credentials, or local machine access is needed.
  const config = { accessProfile, lab } as BridgeConfig;
  const registry = buildRegistry(config);
  const actual = await list(await handleMcpRequest(request(), {
    tools: registry,
    principal: { kind: "bypass", sub: "synthetic-catalog-verification", scopes: [...ALL_SCOPES] },
    baseContext: { config } as Parameters<typeof handleMcpRequest>[1]["baseContext"],
  }));
  assert(eq(actual, [...registry.keys()].sort(order)), "Direct descriptor drift");
  return { actual, registry };
};
const lab = await profile("workspace", true);
const workspace = await profile("workspace");
const owner = await profile("owner");
const baked = JSON.parse(await readFile(new URL("../site-owner/worker/catalog.json", import.meta.url), "utf8"));
assert(eq(names(baked), owner.actual), "Hosted baked catalog doesn't match the owner gateway names");

const worker = (await import("data:text/javascript;base64," +
  Buffer.from(makeWorkerSource()).toString("base64"))).default;
const standard = await list(await worker.fetch(request(), {}));
const legacy = await list(await worker.fetch(request(), { BRIDGE_FILES_ENABLED: "true" }));
const workspaceExtras = workspace.actual.filter(name => !owner.registry.has(name));
assert(eq(workspaceExtras, ["workspace_image_read"]), "Unexpected workspace-only tool");
assert(owner.actual.every(name => standard.includes(name)), "Hosted catalog missing an owner descriptor");
const added = standard.filter(name => !owner.registry.has(name));
const optional = legacy.filter(name => !standard.includes(name));
assert(lab.actual.length === 4 && workspace.actual.length === 51 && owner.actual.length === 73 &&
  standard.length === 78 && added.length === 5 && legacy.length === 79 && optional.length === 1,
  "Catalog changed; update the release evidence and counts before claiming parity");

const fmt = (x: readonly string[]) => x.map(name => "\x60" + name + "\x60").join(", ");
const common = (scope: string) => workspace.actual.filter(n => owner.registry.has(n) && workspace.registry.get(n)?.scope === scope);
const extras = (scope: string) => owner.actual.filter(n => !workspace.registry.has(n) && owner.registry.get(n)?.scope === scope);
const row = (label: string, values: readonly string[]) => "| " + label + " | " + values.length + " | " + (fmt(values) || "None") + " |";
const lines = [
  "# SYNAPSE tool catalog",
  "",
  "Generated from the real gateway MCP handlers and the generic hosted Worker in memory. Discovery registers descriptors; access profile, token scope, local host prerequisites, and client policy still decide whether an operation can run.",
  "",
  "| Surface | Descriptors | What the list includes |",
  "| :--- | ---: | :--- |",
  "| Local gateway lab | 4 | Isolated ping, echo, and a synthetic test counter. |",
  "| Direct MCP: workspace | 51 | Named workspace operations, subject to that workspace’s settings. |",
  "| Direct MCP: owner | 73 | 50 shared descriptors and 23 owner-only descriptors. Owner runs under the account starting the gateway; this is not OS sandboxing. |",
  "| Generic hosted adapter | 78 | 73 baked gateway descriptors plus five adapter-specific entries. |",
  "| Generic hosted adapter (optional legacy exports flag) | 79 | Same catalog plus one additional file-saving descriptor. |",
  "",
  "## Lab",
  "",
  fmt(lab.actual) + ". The repository’s separate stdio demo has the same four names and its own session-only counter.",
  "",
  "## Direct workspace and owner tools",
  "",
  "The two profiles share 50 descriptors. Workspace image reads use a separate bounded tool; the owner profile keeps its existing visual tool. Missing credentials, prerequisites, attached devices, or configured coding agents aren’t cured by a descriptor appearing in the list.",
  "",
  "| Token scope / profile | Count | Tool names |",
  "| :--- | ---: | :--- |",
  row("Workspace only: \x60bridge.read\x60", workspaceExtras),
  ...["read", "write", "exec", "agent"].flatMap(scope => [
    row("Workspace + owner: \x60bridge." + scope + "\x60", common(scope)),
    row("Owner only: \x60bridge." + scope + "\x60", extras(scope)),
  ]),
  "",
  "## Hosted adapter entries",
  "",
  "Five additional descriptors: " + fmt(added) + ".",
  "",
  "Optional legacy export descriptor: " + fmt(optional) + ".",
  "",
  "The generic Worker must be installed in the operator’s own supported environment and configured with their own protected settings. Some hosted capabilities depend on feature flags or client support; the count is not a claim that every tool has been tested in a hosted conversation. Native Windows, installed-client, live ChatGPT and Gemini qualification are separate.",
  "",
  "Recheck this file from the gateway directory: \x60bun scripts/report-tool-catalog.ts --check\x60.",
  "",
];
const doc = lines.join("\n");
if (process.argv.includes("--check")) {
  assert((await readFile(path, "utf8")).replaceAll("\r\n", "\n") === doc,
    "docs/TOOL_CATALOG.md is stale. Regenerate the exact artifact with the catalog command.");
} else await writeFile(path, doc, "utf8");
console.log(JSON.stringify({
  lab: lab.actual.length, workspace: workspace.actual.length, owner: owner.actual.length,
  hosted: standard.length, hostedLegacyExport: legacy.length,
}, null, 2));
