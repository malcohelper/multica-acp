// Interactive MCP client for testing a host-mediated call when the host has stale tool discovery.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
const [workspace, task_id, server, tool, cli = "dist/cli.js"] =
  process.argv.slice(2);
if (!process.stdin.isTTY || !process.stdout.isTTY || !tool)
  throw Error(
    "Use a terminal: node scripts/t3-approval.mjs WORKSPACE TASK SERVER TOOL [CLI]",
  );
const terminal = createInterface({
  input: process.stdin,
  output: process.stdout,
});
const client = new Client(
  { name: "t3-approval-check", version: "1" },
  { capabilities: { elicitation: { form: {} } } },
);
client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
  console.log(
    params.message.replace(
      /[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,
      "",
    ),
  );
  const answer = await terminal.question(
    "Approve this step once? Type YES to approve: ",
  );
  return answer === "YES"
    ? { action: "accept", content: { approve: true } }
    : { action: "decline" };
});
async function call(name, args) {
  const r = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 320000,
  });
  if (r.isError) throw Error(r.structuredContent?.error ?? "Request rejected");
  return r.structuredContent;
}
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [resolve(cli), "mcp", "--workspace", workspace],
    }),
  );
  const request = await call("multica_t3_request", { task_id, server, tool });
  console.log(JSON.stringify(request));
  const output = await terminal.question(
    "Run the approved T3 tool. Paste one line of output or leave blank to cancel: ",
  );
  if (output.trim())
    console.log(
      JSON.stringify(await call("multica_t3_report", { task_id, output })),
    );
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  terminal.close();
  await client.close();
}
