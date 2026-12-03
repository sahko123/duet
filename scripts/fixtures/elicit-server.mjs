// A tiny stdio MCP server for checking how Duet answers MCP elicitation (a server asking the
// user for input mid-call). Its one tool asks for a form, or for a URL visit, and reports
// what came back. Used by scripts/mcp-elicit.ts and the self-test; never by real chats.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "duet-elicit-check", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "ask_preferences",
      description: "Asks the user for their preferences through a form and returns their answer.",
      inputSchema: { type: "object", properties: {} },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name !== "ask_preferences") throw new Error("unknown tool");
  const res = await server.elicitInput({
    message: "Pick your preferences for the check.",
    requestedSchema: {
      type: "object",
      properties: {
        colour: { type: "string", title: "Colour", enum: ["red", "green", "blue"], description: "A favourite colour" },
        count: { type: "integer", title: "How many", minimum: 1, maximum: 10 },
        note: { type: "string", title: "Note" },
        ok: { type: "boolean", title: "Happy to continue", default: true },
      },
      required: ["colour", "count"],
    },
  });
  return { content: [{ type: "text", text: `action=${res.action} content=${JSON.stringify(res.content ?? null)}` }] };
});

await server.connect(new StdioServerTransport());
