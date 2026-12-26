// deno-lint-ignore-file no-explicit-any
// Smoke test of dist/index.js, the file that is actually deployed. The other
// tests run the sources; this one checks that bundling left the gateway and
// its WebAssembly sandbox working. Run by `mise run bundle`, with no network
// access and a stub in place of the platform SDK.
const LIMIT_BYTES = 10 * 1024 * 1024; // the platform's script size limit

function fail(message: string): never {
  console.error(`bundle smoke test failed: ${message}`);
  Deno.exit(1);
}

const bundle = new URL("../../dist/index.js", import.meta.url);
const size = (await Deno.stat(bundle)).size;
if (size > LIMIT_BYTES) fail(`the bundle is ${size} bytes; the limit is ${LIMIT_BYTES}`);

// A model that asks for one script, then answers with what the script returned.
const sse = (events: any[]) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
const message = (content: any[], stopReason: string) => {
  const events: any[] = [{
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1 } },
  }];
  content.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { ...block, input: {} } });
      events.push({
        type: "content_block_delta",
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } });
  events.push({ type: "message_stop" });
  return sse(events);
};

const code = "const rows = await tools.list_rows({ id: 7 }); return rows.filter((r) => r.open).length;";
const upstream: any[] = [];
globalThis.fetch = ((_input: any, init?: any) => {
  const body = JSON.parse(init.body);
  upstream.push(body);
  if (upstream.length === 1) {
    return Promise.resolve(
      message([{ type: "tool_use", id: "toolu_1", name: "run_script", input: { code } }], "tool_use"),
    );
  }
  const result = body.messages.at(-1).content[0].content;
  return Promise.resolve(message([{ type: "text", text: `The script returned ${result}.` }], "end_turn"));
}) as typeof fetch;

const started = performance.now();
// Not a static import: the bundle does not exist when the sources are type-checked.
await import(bundle.href);
const loadMs = performance.now() - started;
const handler = (globalThis as any).__handler as ((request: Request) => Promise<Response>) | undefined;
if (!handler) fail("the bundle did not register a request handler");

const health = await (await handler(new Request("https://gateway.test/__gateway/health"))).json();
if (health.ok !== true) fail(`health check returned ${JSON.stringify(health)}`);

const tools = [{
  name: "list_rows",
  description: "List rows.",
  input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
}];
const messages: any[] = [{ role: "user", content: "How many rows are open?" }];
const post = async () => {
  const response = await handler(
    new Request("https://gateway.test/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "sk-test" },
      body: JSON.stringify({ model: "m", max_tokens: 100, tools, messages }),
    }),
  );
  if (response.status !== 200) fail(`status ${response.status}: ${await response.text()}`);
  return await response.json();
};

const first = await post();
const call = first.content?.[0];
if (first.stop_reason !== "tool_use" || call?.name !== "list_rows" || call.input?.id !== 7) {
  fail(`expected a list_rows tool call, got ${JSON.stringify(first.content)}`);
}
if (upstream[0].tools.map((t: any) => t.name).join() !== "run_script") fail("the tool list was not rewritten");

messages.push({ role: "assistant", content: first.content });
messages.push({
  role: "user",
  content: [{
    type: "tool_result",
    tool_use_id: call.id,
    content: JSON.stringify([{ open: true }, { open: false }, { open: true }]),
  }],
});
const second = await post();
const text = second.content?.at(-1)?.text;
if (text !== "The script returned 2.") fail(`expected the script's result in the answer, got ${JSON.stringify(text)}`);

console.log(`bundle smoke test passed: ${(size / 1024).toFixed(0)} KB, loaded in ${loadMs.toFixed(0)} ms`);
