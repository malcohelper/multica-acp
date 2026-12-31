import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";
import { z } from "zod";
const server = new McpServer({ name: "fixture", version: "1" });
server.registerTool(
  "status",
  { inputSchema: { service: z.literal("demo") } },
  () => {
    appendFileSync("runs", "x");
    return { content: [{ type: "text", text: "demo online\nTOKEN=HIDDEN" }] };
  },
);
server.registerTool(
  "echo",
  { inputSchema: { text: z.string() } },
  ({ text }) => ({ content: [{ type: "text", text }] }),
);
await server.connect(new StdioServerTransport());
