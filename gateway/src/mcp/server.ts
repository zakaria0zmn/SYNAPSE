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
  const server = new McpServer(
    { name: "local-bridge", version: "0.1.0" },
    { instructions: MCP_INSTRUCTIONS },
  );

  for (const def of deps.tools.values()) {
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
          ...(result.structured !== undefined ? { structuredContent: result.structured as Record<string, unknown> } : {}),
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
    return await transport.handleRequest(req);
  } finally {
    // Stateless mode: nothing is retained between requests.
    void transport.close().catch(() => {});
  }
}
