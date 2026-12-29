import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Principal } from "../auth/types.ts";
import type { ToolDef } from "../tools/types.ts";
import { executeTool, MCP_INSTRUCTIONS } from "../tools/index.ts";
import type { ToolContext } from "../tools/types.ts";

export interface McpDeps {
  tools: Map<string, ToolDef>;
  principal: Principal;
  baseContext: Omit<ToolContext, "principal">;
}

export async function handleMcpRequest(req: Request, deps: McpDeps): Promise<Response> {
  let parsedBody: unknown = undefined;
  let toolsToRegister: Iterable<ToolDef> = deps.tools.values();

  if (req.method === "POST") {
    try {
      parsedBody = await req.json();
      if (
        parsedBody !== null &&
        typeof parsedBody === "object" &&
        !Array.isArray(parsedBody) &&
        (parsedBody as { method?: unknown }).method === "tools/call"
      ) {
        const name = (parsedBody as { params?: { name?: unknown } }).params?.name;
        if (typeof name === "string") {
          const single = deps.tools.get(name);
          toolsToRegister = single ? [single] : [];
        }
      }
    } catch {
      // Let transport handle malformed JSON with standard JSON-RPC parse error.
    }
  }

  const server = new McpServer(
    { name: "local-bridge", version: "0.1.0" },
    { instructions: MCP_INSTRUCTIONS },
  );

  for (const def of toolsToRegister) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: def.schema,
        annotations: {
          readOnlyHint: def.readOnly,
          destructiveHint: Boolean(def.destructive),
          idempotentHint: def.readOnly,
          openWorldHint: false,
        },
      },
      async (args: Record<string, unknown>) => {
        const result = await executeTool(deps.tools, def.name, args, {
          ...deps.baseContext,
          principal: deps.principal,
        });
        return {
          content: result.content ?? [{ type: "text" as const, text: result.text }],
          ...(result.structured !== undefined ? { structuredContent: normalizeStructuredContent(result.structured) } : {}),
          isError: Boolean(result.isError),
        };
      },
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await (parsedBody !== undefined
      ? transport.handleRequest(req, { parsedBody })
      : transport.handleRequest(req));
  } finally {
    // Stateless mode: nothing is retained between requests.
    void transport.close().catch(() => {});
  }
}

function normalizeStructuredContent(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return Array.isArray(value) ? { items: value } : { value };
}
