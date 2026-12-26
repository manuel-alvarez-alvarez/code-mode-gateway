// deno-lint-ignore-file no-explicit-any
// A minimal MCP server over stdio (newline-delimited JSON-RPC) exposing the
// benchmark's verbose "shop" tools. Started by Claude Code via --mcp-config.
import { customer, CUSTOMER_IDS, orders, tickets } from "./shop-data.ts";

const idArg = {
  type: "object",
  properties: { customer_id: { type: "integer", description: "Numeric customer id" } },
  required: ["customer_id"],
};

const TOOLS = [
  {
    name: "list_customers",
    description: "List every customer with their full record (tier, addresses, preferences).",
    inputSchema: { type: "object", properties: {} },
    run: () => CUSTOMER_IDS.map(customer),
  },
  {
    name: "get_customer",
    description: "Fetch one customer's full record.",
    inputSchema: idArg,
    run: (a: any) => customer(Number(a.customer_id)),
  },
  {
    name: "list_orders",
    description:
      "List every order for a customer as full order records (status is 'open' or 'closed', total is in EUR). There is no server-side filtering.",
    inputSchema: idArg,
    run: (a: any) => orders(Number(a.customer_id)),
  },
  {
    name: "list_tickets",
    description:
      "List every support ticket for a customer, including the full body (state is 'unresolved' or 'resolved', opened_on is YYYY-MM-DD).",
    inputSchema: idArg,
    run: (a: any) => tickets(Number(a.customer_id)),
  },
];

const encoder = new TextEncoder();
function send(message: unknown) {
  // One write may take only part of a large message (a pipe holds 64 KB).
  const bytes = encoder.encode(JSON.stringify(message) + "\n");
  for (let offset = 0; offset < bytes.length;) offset += Deno.stdout.writeSync(bytes.subarray(offset));
}

function handle(msg: any) {
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  if (msg.id === undefined) return; // notification: nothing to answer

  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "shop", version: "1.0.0" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
      try {
        return reply({ content: [{ type: "text", text: JSON.stringify(tool.run(msg.params?.arguments ?? {})) }] });
      } catch (err) {
        return reply({ content: [{ type: "text", text: String(err) }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

let buffer = "";
for await (const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())) {
  buffer += chunk;
  let end: number;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end).trim();
    buffer = buffer.slice(end + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // Ignore lines that are not JSON-RPC.
    }
  }
}
