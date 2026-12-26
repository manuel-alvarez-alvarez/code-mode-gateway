// deno-lint-ignore-file no-explicit-any
// End-to-end tests: a scripted fake model upstream, the gateway in the
// middle, and a minimal agent loop as the client.
import { assert, assertEquals } from "@std/assert";
import { canonical, extractResult } from "../bench/answers.ts";
import { sseEvents } from "../src/anthropic/sse.ts";
import { decodeBlob, encodeBlob } from "../src/codemode/blob.ts";
import { handle } from "../src/proxy.ts";

const TOOLS = [
  {
    name: "get_user",
    description: "Look up a user by id.",
    input_schema: { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
  },
  {
    name: "list_orders",
    description: "List every order for a user. Returns a large array.",
    input_schema: {
      type: "object",
      properties: { userId: { type: "integer" }, status: { type: "string", enum: ["open", "closed"] } },
      required: ["userId"],
    },
  },
];

const ORDERS = Array.from({ length: 400 }, (_, i) => ({
  id: i,
  total: (i * 37) % 250,
  note: "x".repeat(200),
}));

const LOCAL_TOOLS: Record<string, (args: any) => unknown> = {
  get_user: ({ id }) => ({ id, name: "Ada" }),
  list_orders: () => ORDERS,
};

// A turn returns either the message the model produces, or a raw Response to
// simulate an upstream failure.
type ModelTurn = (body: any) => { content: any[]; stop_reason: string } | Response;

/** Renders a message as the Messages API would stream it, in awkward chunks. */
function streamMessage(message: { content: any[]; stop_reason: string }, n: number): Response {
  const events: any[] = [{
    type: "message_start",
    message: {
      id: `msg_model_${n}`,
      type: "message",
      role: "assistant",
      model: "test-model",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 1 },
    },
  }];
  message.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      const mid = Math.ceil(block.text.length / 2);
      for (const part of [block.text.slice(0, mid), block.text.slice(mid)]) {
        events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: part } });
      }
    } else if (block.type === "tool_use") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
      });
      const json = JSON.stringify(block.input);
      const mid = Math.ceil(json.length / 2);
      for (const part of [json.slice(0, mid), json.slice(mid)]) {
        events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: part } });
      }
    } else if (block.type === "thinking") {
      events.push({
        type: "content_block_start",
        index,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      // Split in two: the gateway must join the parts, not keep the last one.
      const half = Math.ceil(block.signature.length / 2);
      for (const part of [block.signature.slice(0, half), block.signature.slice(half)]) {
        events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: part } });
      }
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({
    type: "message_delta",
    delta: { stop_reason: message.stop_reason, stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  events.push({ type: "message_stop" });

  const text = events.map((e) => `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join("");
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 97) controller.enqueue(bytes.subarray(i, i + 97));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "request-id": `req_${n}` },
  });
}

function fakeUpstream(turns: ModelTurn[]) {
  const requests: any[] = [];
  const fetchImpl = ((_input: any, init?: any) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    const turn = turns[requests.length - 1];
    if (!turn) {
      return Promise.reject(new Error(`model called ${requests.length} times, only ${turns.length} turns scripted`));
    }
    const result = turn(body);
    return Promise.resolve(result instanceof Response ? result : streamMessage(result, requests.length));
  }) as typeof fetch;
  return { requests, fetchImpl };
}

const deps = (fetchImpl: typeof fetch, env: Record<string, string> = {}) => ({
  env: (key: string) => env[key],
  fetch: fetchImpl,
  now: () => 1_750_000_000_000,
});

async function readMessage(response: Response, stream: boolean): Promise<any> {
  if (!stream) return await response.json();
  let message: any = null;
  const blocks = new Map<number, any>();
  const json = new Map<number, string>();
  for await (const ev of sseEvents(response.body!)) {
    if (ev.type === "message_start") message = { ...ev.message, content: [] };
    else if (ev.type === "content_block_start") {
      blocks.set(ev.index, structuredClone(ev.content_block));
      json.set(ev.index, "");
    } else if (ev.type === "content_block_delta") {
      const b = blocks.get(ev.index);
      if (ev.delta.type === "text_delta") b.text += ev.delta.text;
      else if (ev.delta.type === "input_json_delta") json.set(ev.index, json.get(ev.index) + ev.delta.partial_json);
      else if (ev.delta.type === "thinking_delta") b.thinking += ev.delta.thinking;
      else if (ev.delta.type === "signature_delta") b.signature += ev.delta.signature;
    } else if (ev.type === "content_block_stop") {
      const b = blocks.get(ev.index);
      if (b.type === "tool_use") b.input = JSON.parse(json.get(ev.index) || "{}");
    } else if (ev.type === "message_delta") {
      message.stop_reason = ev.delta.stop_reason;
    } else if (ev.type === "error") {
      throw new Error(`stream error: ${JSON.stringify(ev.error)}`);
    }
  }
  const indices = [...blocks.keys()].sort((a, b) => a - b);
  assertEquals(indices, indices.map((_, i) => i), "block indices must be contiguous from 0");
  message.content = indices.map((i) => blocks.get(i));
  return message;
}

/** A minimal agent: sends the conversation, runs requested tools, repeats. */
async function runAgent(
  d: ReturnType<typeof deps>,
  prompt: string,
  stream: boolean,
  messages: any[] = [],
  tools: any[] = TOOLS,
) {
  messages.push({ role: "user", content: prompt });
  const toolCalls: string[] = [];
  let requests = 0;
  for (;;) {
    requests++;
    const response = await handle(
      new Request("https://gateway.test/v1/messages", {
        method: "POST",
        headers: { "x-api-key": "sk-test", "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: "test-model", max_tokens: 1024, tools, messages, stream }),
      }),
      d,
    );
    assertEquals(response.status, 200);
    const message = await readMessage(response, stream);
    messages.push({ role: "assistant", content: message.content });
    if (message.stop_reason !== "tool_use") return { messages, toolCalls, requests, final: message };
    const results = message.content.filter((b: any) => b.type === "tool_use").map((b: any) => {
      toolCalls.push(b.name);
      return { type: "tool_result", tool_use_id: b.id, content: JSON.stringify(LOCAL_TOOLS[b.name](b.input)) };
    });
    messages.push({ role: "user", content: results });
    if (requests > 20) throw new Error("agent loop did not terminate");
  }
}

const SCRIPT = `
const user = await tools.get_user({ id: 7 });
const orders = await tools.list_orders({ userId: user.id });
const big = orders.filter((o) => o.total > 200);
return { name: user.name, count: big.length, sum: big.reduce((a, o) => a + o.total, 0) };
`;
const EXPECTED = (() => {
  const big = ORDERS.filter((o) => o.total > 200);
  return { name: "Ada", count: big.length, sum: big.reduce((a, o) => a + o.total, 0) };
})();

for (const stream of [false, true]) {
  Deno.test(`sequential script: client runs each tool, model sees only the result (stream=${stream})`, async () => {
    const up = fakeUpstream([
      () => ({
        content: [
          { type: "thinking", thinking: "plan", signature: "sig-real-1" },
          { type: "text", text: "Checking the orders." },
          { type: "tool_use", id: "toolu_exec1", name: "run_script", input: { code: SCRIPT } },
        ],
        stop_reason: "tool_use",
      }),
      () => ({ content: [{ type: "text", text: "Ada has big orders." }], stop_reason: "end_turn" }),
    ]);
    const run = await runAgent(deps(up.fetchImpl), "Summarise big orders for user 7", stream);

    assertEquals(run.toolCalls, ["get_user", "list_orders"]);
    assertEquals(run.requests, 3, "three client round trips");
    assertEquals(up.requests.length, 2, "but only two model calls");
    assertEquals(run.final.content.at(-1).text, "Ada has big orders.");

    // What the model was offered: one tool, with signatures instead of schemas.
    const first = up.requests[0];
    assertEquals(first.tools.map((t: any) => t.name), ["run_script"]);
    assert(
      first.tools[0].description.includes('tools.list_orders(args: { userId: number; status?: "open" | "closed" })'),
    );
    assertEquals(first.stream, true);

    // What the model saw afterwards: its own call and the script's return value.
    const second = up.requests[1];
    assertEquals(second.messages.length, 3);
    assertEquals(second.messages[1], {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "plan", signature: "sig-real-1" },
        { type: "text", text: "Checking the orders." },
        { type: "tool_use", id: "toolu_exec1", name: "run_script", input: { code: SCRIPT } },
      ],
    });
    assertEquals(second.messages[2], {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "toolu_exec1", content: JSON.stringify(EXPECTED) }],
    });
    assert(!JSON.stringify(second).includes("xxxxxxxx"), "raw order payload must not reach the model");
  });
}

Deno.test("the model's view is identical on every later request", async () => {
  const up = fakeUpstream([
    () => ({
      content: [{ type: "tool_use", id: "toolu_exec1", name: "run_script", input: { code: SCRIPT } }],
      stop_reason: "tool_use",
    }),
    () => ({ content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }),
    () => ({ content: [{ type: "text", text: "You're welcome." }], stop_reason: "end_turn" }),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "Summarise big orders for user 7", true);
  await runAgent(d, "Thanks", true, run.messages);

  const before = up.requests[1].messages;
  const after = up.requests[2].messages;
  assertEquals(after.slice(0, before.length), before, "earlier turns must replay byte-for-byte");
  assertEquals(after.length, before.length + 2);
});

Deno.test("parallel calls in a script become parallel tool calls for the client", async () => {
  const code = `
const [a, b] = await Promise.all([tools.get_user({ id: 1 }), tools.get_user({ id: 2 })]);
return [a.id, b.id];`;
  const up = fakeUpstream([
    () => ({
      content: [{ type: "tool_use", id: "toolu_p", name: "run_script", input: { code } }],
      stop_reason: "tool_use",
    }),
    () => ({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
  ]);
  const run = await runAgent(deps(up.fetchImpl), "go", true);
  assertEquals(run.requests, 2);
  assertEquals(run.messages[1].content.filter((b: any) => b.type === "tool_use").length, 2);
  assertEquals(up.requests[1].messages[2].content[0].content, "[1,2]");
});

Deno.test("a script that fails before calling any tool is retried inside one response", async () => {
  const up = fakeUpstream([
    () => ({
      content: [
        { type: "text", text: "First try." },
        { type: "tool_use", id: "toolu_bad", name: "run_script", input: { code: "return tools.nope(;" } },
      ],
      stop_reason: "tool_use",
    }),
    (body) => {
      const result = body.messages.at(-1).content[0];
      assertEquals(result.tool_use_id, "toolu_bad");
      assertEquals(result.is_error, true);
      assert(result.content.startsWith("Script failed:"));
      return { content: [{ type: "text", text: "Fixed: it was a syntax error." }], stop_reason: "end_turn" };
    },
    () => ({ content: [{ type: "text", text: "Sure." }], stop_reason: "end_turn" }),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "go", true);
  assertEquals(run.requests, 1, "the client never sees the failed attempt as a tool call");
  assertEquals(up.requests.length, 2);
  const types = run.final.content.map((b: any) => b.type);
  assertEquals(types, ["text", "thinking", "text"], "state travels in an empty thinking block");

  // A follow-up request must rebuild both model turns from that one message.
  await runAgent(d, "and again?", true, run.messages);
  const rebuilt = up.requests[2].messages;
  assertEquals(rebuilt.map((m: any) => m.role), ["user", "assistant", "user", "assistant", "user"]);
  assertEquals(rebuilt.slice(0, 3), up.requests[1].messages);
  assertEquals(rebuilt[3].content, [{ type: "text", text: "Fixed: it was a syntax error." }]);
});

Deno.test("a failing tool call throws inside the script and can be caught", async () => {
  const code = `
try { await tools.get_user({ id: 1 }); return "no error"; }
catch (err) { return "caught: " + err.message; }`;
  const up = fakeUpstream([
    () => ({
      content: [{ type: "tool_use", id: "toolu_e", name: "run_script", input: { code } }],
      stop_reason: "tool_use",
    }),
    () => ({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
  ]);
  const d = deps(up.fetchImpl);
  const messages: any[] = [{ role: "user", content: "go" }];
  const post = (stream = false) =>
    handle(
      new Request("https://gateway.test/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "test-model", max_tokens: 100, tools: TOOLS, messages, stream }),
      }),
      d,
    );
  const first = await (await post()).json();
  messages.push({ role: "assistant", content: first.content });
  messages.push({
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: first.content[0].id,
      content: "user service is down",
      is_error: true,
    }],
  });
  await (await post()).json();
  assertEquals(up.requests[1].messages[2].content[0].content, "caught: user service is down");
});

Deno.test("runaway scripts are stopped and reported to the model", async () => {
  const up = fakeUpstream([
    () => ({
      content: [{ type: "tool_use", id: "toolu_loop", name: "run_script", input: { code: "while (true) {}" } }],
      stop_reason: "tool_use",
    }),
    (body) => {
      const result = body.messages.at(-1).content[0];
      assertEquals(result.is_error, true);
      assert(result.content.includes("interrupted"), result.content);
      return { content: [{ type: "text", text: "stopped" }], stop_reason: "end_turn" };
    },
  ]);
  const run = await runAgent(deps(up.fetchImpl, { CODE_MODE_CPU_MS: "100" }), "go", false);
  assertEquals(run.final.content.at(-1).text, "stopped");
});

Deno.test("requests without tools, and other paths, pass through untouched", async () => {
  const seen: { url: string; body: string; headers: Headers }[] = [];
  const fetchImpl = ((input: any, init?: any) => {
    seen.push({
      url: String(input),
      body: init?.body
        ? new TextDecoder().decode(init.body instanceof ArrayBuffer ? init.body : new TextEncoder().encode(init.body))
        : "",
      headers: new Headers(init?.headers),
    });
    return Promise.resolve(
      new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } }),
    );
  }) as typeof fetch;
  const d = deps(fetchImpl);

  const raw = JSON.stringify({ model: "m", max_tokens: 5, messages: [{ role: "user", content: "hi" }] });
  const a = await handle(
    new Request("https://gateway.test/v1/messages?beta=true", {
      method: "POST",
      headers: { "x-api-key": "sk-test", "x-forwarded-for": "203.0.113.9" },
      body: raw,
    }),
    d,
  );
  assertEquals(await a.json(), { ok: true });
  assertEquals(seen[0].url, "https://api.anthropic.com/v1/messages?beta=true");
  assertEquals(seen[0].body, raw);
  assertEquals(seen[0].headers.get("x-api-key"), "sk-test");
  assertEquals(seen[0].headers.get("x-forwarded-for"), null);

  await (await handle(new Request("https://gateway.test/v1/models"), d)).text();
  assertEquals(seen[1].url, "https://api.anthropic.com/v1/models");
});

Deno.test("tools outside the configured pattern stay as normal tools", async () => {
  const up = fakeUpstream([() => ({ content: [{ type: "text", text: "hi" }], stop_reason: "end_turn" })]);
  await runAgent(deps(up.fetchImpl, { CODE_MODE_TOOL_PATTERN: "^list_" }), "go", false);
  assertEquals(up.requests[0].tools.map((t: any) => t.name), ["get_user", "run_script"]);
});

Deno.test("a script keeps running when the client appends a message after the tool results", async () => {
  const up = fakeUpstream([
    () => ({
      content: [{ type: "tool_use", id: "toolu_exec1", name: "run_script", input: { code: SCRIPT } }],
      stop_reason: "tool_use",
    }),
    () => ({ content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" }),
  ]);
  const d = deps(up.fetchImpl);
  const messages: any[] = [{ role: "user", content: "go" }];
  const post = async () =>
    await (await handle(
      new Request("https://gateway.test/v1/messages", {
        method: "POST",
        body: JSON.stringify({ model: "test-model", max_tokens: 100, tools: TOOLS, messages, stream: false }),
      }),
      d,
    )).json();

  const first = await post();
  messages.push({ role: "assistant", content: first.content });
  messages.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: first.content[0].id, content: '{"id":7,"name":"Ada"}' }],
  });
  messages.push({ role: "user", content: [{ type: "text", text: "<system-reminder>keep going</system-reminder>" }] });

  const second = await post();
  assertEquals(second.stop_reason, "tool_use", "the gateway must ask for the next tool call, not give up");
  assertEquals(second.content[0].name, "list_orders");
  assertEquals(up.requests.length, 1);

  messages.push({ role: "assistant", content: second.content });
  messages.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: second.content[0].id, content: JSON.stringify(ORDERS) }],
  });
  await post();
  const seen = up.requests[1].messages;
  assertEquals(seen.map((m: any) => m.role), ["user", "assistant", "user"]);
  assertEquals(seen[2].content[0].content, JSON.stringify(EXPECTED));
  assertEquals(seen[2].content[1].text, "<system-reminder>keep going</system-reminder>");
});

// ---------------------------------------------------------------------------
// Limits, failures and untrusted input.

const scriptCall = (code: string, id = "toolu_s") => ({ type: "tool_use", id, name: "run_script", input: { code } });
const say = (text: string) => ({ content: [{ type: "text", text }], stop_reason: "end_turn" });

function post(d: ReturnType<typeof deps>, messages: any[], stream = false, extra: Record<string, unknown> = {}) {
  return handle(
    new Request("https://gateway.test/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "sk-test" },
      body: JSON.stringify({ model: "test-model", max_tokens: 100, tools: TOOLS, messages, stream, ...extra }),
    }),
    d,
  );
}

/** Runs one script through the whole agent loop and returns the tool result the model was given for it. */
async function scriptResult(code: string, env: Record<string, string> = {}) {
  let result: any = null;
  const up = fakeUpstream([
    () => ({ content: [scriptCall(code)], stop_reason: "tool_use" }),
    (body) => {
      result = body.messages.at(-1).content[0];
      return say("ok");
    },
  ]);
  const run = await runAgent(deps(up.fetchImpl, env), "go", false);
  return { result, run, up };
}

function rawSse(events: any[], status = 200): Response {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(text, { status, headers: { "content-type": "text/event-stream" } });
}

async function streamEvents(response: Response): Promise<any[]> {
  const events: any[] = [];
  for await (const ev of sseEvents(response.body!)) events.push(ev);
  return events;
}

Deno.test("a script cannot make more tool calls than the limit", async () => {
  const code = `
let n = 0;
for (let i = 0; i < 6; i++) { await tools.get_user({ id: i }); n++; }
return n;`;
  const { result, run } = await scriptResult(code, { CODE_MODE_MAX_CALLS: "3" });
  assertEquals(run.toolCalls, ["get_user", "get_user", "get_user"], "the client is never asked for a fourth call");
  assertEquals(result.is_error, true);
  assert(result.content.includes("limit of 3 tool calls"), result.content);
});

Deno.test("a script cannot call a tool that was not offered", async () => {
  const { result, run } = await scriptResult(`return await tools.delete_everything({});`);
  assertEquals(run.toolCalls, []);
  assertEquals(result.is_error, true);
  assert(result.content.includes('Unknown tool "delete_everything"'), result.content);
  assert(result.content.includes("get_user, list_orders"), "the error names the tools that do exist");
});

Deno.test("a script that exhausts its memory is stopped", async () => {
  const code = `const hoard = []; for (;;) hoard.push(new Array(1000).fill(hoard.length));`;
  const { result } = await scriptResult(code, { CODE_MODE_MEMORY_MB: "2", CODE_MODE_CPU_MS: "5000" });
  assertEquals(result.is_error, true);
  assert(/out of memory/i.test(result.content), result.content);
});

Deno.test("a script waiting on a promise that never resolves is reported, not left hanging", async () => {
  const { result } = await scriptResult(`await new Promise(() => {}); return 1;`);
  assertEquals(result.is_error, true);
  assert(result.content.includes("never resolves"), result.content);
});

Deno.test("a return value that cannot be serialised is reported", async () => {
  const { result } = await scriptResult(`const a = {}; a.self = a; return a;`);
  assertEquals(result.is_error, true);
  assert(result.content.includes("not JSON-serialisable"), result.content);
});

Deno.test("console output is appended to the result, and long output is cut off", async () => {
  const logged = await scriptResult(`console.log("checking", { a: 1 }); console.warn("careful"); return 7;`);
  assertEquals(logged.result.content, '7\n[console]\nchecking {"a":1}\ncareful');
  assertEquals(logged.result.is_error, undefined);

  const long = await scriptResult(`return "y".repeat(5000);`, { CODE_MODE_MAX_OUTPUT_CHARS: "200" });
  assert(long.result.content.startsWith("y".repeat(200) + "\n[output truncated: 5000 characters in total"));
  assert(long.result.content.length < 300);
  assert(long.up.requests[0].tools[0].description.includes("200"), "the model is told the limit");
});

Deno.test("time and randomness are pinned to the first run, so replays take the same path", async () => {
  const code = `
const before = [Date.now(), new Date().getTime(), Math.random()];
await tools.get_user({ id: 1 });
return [...before, Date.now(), Math.random()];`;
  const up = fakeUpstream([
    () => ({ content: [scriptCall(code)], stop_reason: "tool_use" }),
    () => say("ok"),
    () => say("again"),
  ]);
  // A clock that moves on every read: a replay that consulted it would diverge.
  let clock = 1_750_000_000_000;
  const d = { ...deps(up.fetchImpl), now: () => (clock += 60_000) };
  const run = await runAgent(d, "go", false);
  await runAgent(d, "more", false, run.messages);

  const values = JSON.parse(up.requests[1].messages[2].content[0].content);
  assertEquals(values[0], 1_750_000_060_000);
  assertEquals(values[1], values[0]);
  assertEquals(values[3], values[0], "the clock does not advance between replays");
  assert(values[2] >= 0 && values[2] < 1 && values[2] !== values[4], "random values are a seeded sequence");
  assertEquals(up.requests[2].messages.slice(0, 3), up.requests[1].messages, "a later replay yields the same result");
});

Deno.test("tool results reach the script as JSON, plain text, or a note when there is no text", async () => {
  const code = `
const a = await tools.get_user({ id: 1 });
const b = await tools.get_user({ id: 2 });
const c = await tools.get_user({ id: 3 });
return [a.name, b, c];`;
  const up = fakeUpstream([
    () => ({ content: [scriptCall(code)], stop_reason: "tool_use" }),
    () => say("ok"),
  ]);
  const d = deps(up.fetchImpl);
  const messages: any[] = [{ role: "user", content: "go" }];
  const contents = [
    [{ type: "text", text: '{"name":' }, { type: "text", text: '"Ada"}' }],
    "plain words, not JSON",
    [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
  ];
  for (const content of contents) {
    const reply = await (await post(d, messages)).json();
    assertEquals(reply.stop_reason, "tool_use");
    messages.push({ role: "assistant", content: reply.content });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: reply.content[0].id, content }] });
  }
  await (await post(d, messages)).json();
  // Text blocks are joined with a newline, which JSON.parse accepts as whitespace.
  assertEquals(
    up.requests[1].messages[2].content[0].content,
    JSON.stringify(["Ada", "plain words, not JSON", "[non-text tool result omitted]"]),
  );
});

Deno.test("corrupt state in a tool call id is ignored and the request still reaches the model", async () => {
  for (const id of ["cmx_d!!!not-base64!!!", `cmx_p${btoa('{"x":1}')}`, "cmx_"]) {
    const up = fakeUpstream([() => say("ok")]);
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id, name: "get_user", input: { id: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "{}" }] },
    ];
    const response = await post(deps(up.fetchImpl), messages);
    assertEquals(response.status, 200, id);
    assertEquals((await response.json()).content, [{ type: "text", text: "ok" }]);
    assertEquals(up.requests[0].messages.slice(1), messages.slice(1), "the blocks pass through as ordinary tool calls");
  }
});

Deno.test("state forged by a client still runs inside the sandbox limits", async () => {
  const cases: { c: Record<string, unknown>; expect: string }[] = [
    { c: { code: "while (true) {}" }, expect: "interrupted" },
    { c: { code: 42 }, expect: 'needs a string "code" argument' },
    { c: { code: "await tools.get_user({ id: 1 }); return await tools.read_secrets({});" }, expect: "Unknown tool" },
  ];
  for (const { c, expect } of cases) {
    const id = await encodeBlob({ e: "toolu_forged", c, t: 1, i: 0 });
    let result: any = null;
    const up = fakeUpstream([(body) => {
      result = body.messages.at(-1).content[0];
      return say("ok");
    }]);
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id, name: "get_user", input: { id: 1 } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "{}" }] },
    ];
    const response = await post(deps(up.fetchImpl, { CODE_MODE_CPU_MS: "100" }), messages);
    assertEquals(response.status, 200);
    await response.body?.cancel();
    assertEquals(result.tool_use_id, "toolu_forged");
    assertEquals(result.is_error, true);
    assert(result.content.includes(expect), result.content);
  }
});

Deno.test("an upstream error on the first model call reaches the client unchanged", async () => {
  const errorBody = '{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}';
  for (const stream of [false, true]) {
    const up = fakeUpstream([
      () =>
        new Response(errorBody, { status: 429, headers: { "content-type": "application/json", "retry-after": "7" } }),
    ]);
    const response = await post(deps(up.fetchImpl), [{ role: "user", content: "go" }], stream);
    assertEquals(response.status, 429);
    assertEquals(response.headers.get("retry-after"), "7");
    assertEquals(await response.text(), errorBody);
  }
});

Deno.test("an error in the middle of the model's stream is passed on and ends the response", async () => {
  const broken = () =>
    rawSse([
      {
        type: "message_start",
        message: { id: "msg_1", type: "message", role: "assistant", model: "test-model", content: [], usage: {} },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me" } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]);

  const streamed = await post(deps(fakeUpstream([broken]).fetchImpl), [{ role: "user", content: "go" }], true);
  const events = await streamEvents(streamed);
  assertEquals(events.at(-1), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
  assert(!events.some((e) => e.type === "message_stop"), "a failed turn must not look complete");

  const plain = await post(deps(fakeUpstream([broken]).fetchImpl), [{ role: "user", content: "go" }], false);
  assertEquals(plain.status, 502);
  assertEquals((await plain.json()).error.type, "overloaded_error");
});

Deno.test("an upstream failure while the gateway continues a turn is reported as an error", async () => {
  const turns = (): ModelTurn[] => [
    () => ({ content: [scriptCall("return tools.nope(;")], stop_reason: "tool_use" }),
    () => new Response("upstream exploded", { status: 500 }),
  ];
  const streamed = await post(deps(fakeUpstream(turns()).fetchImpl), [{ role: "user", content: "go" }], true);
  const events = await streamEvents(streamed);
  assertEquals(events.at(-1).type, "error");
  assert(events.at(-1).error.message.includes("Upstream returned 500"), events.at(-1).error.message);
  assert(events.at(-1).error.message.includes("upstream exploded"));

  const plain = await post(deps(fakeUpstream(turns()).fetchImpl), [{ role: "user", content: "go" }], false);
  assertEquals(plain.status, 502);
  assert((await plain.json()).error.message.includes("Upstream returned 500"));
});

Deno.test("an unreachable upstream produces a gateway error, not a crash", async () => {
  const fetchImpl = (() => Promise.reject(new Error("connection refused"))) as typeof fetch;
  const response = await post(deps(fetchImpl), [{ role: "user", content: "go" }]);
  assertEquals(response.status, 502);
  assertEquals((await response.json()).error.message, "Gateway error: connection refused");
});

Deno.test("two scripts in one model turn run side by side", async () => {
  const a = scriptCall("return (await tools.get_user({ id: 1 })).id;", "toolu_a");
  const b = scriptCall("return (await tools.get_user({ id: 2 })).id;", "toolu_b");
  const up = fakeUpstream([
    () => ({ content: [a, b], stop_reason: "tool_use" }),
    () => say("ok"),
    () => say("again"),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "go", true);
  assertEquals(run.requests, 2);
  assertEquals(run.messages[1].content.map((block: any) => block.input), [{ id: 1 }, { id: 2 }]);

  assertEquals(up.requests[1].messages[1].content, [a, b]);
  assertEquals(up.requests[1].messages[2].content, [
    { type: "tool_result", tool_use_id: "toolu_a", content: "1" },
    { type: "tool_result", tool_use_id: "toolu_b", content: "2" },
  ]);

  await runAgent(d, "more", true, run.messages);
  assertEquals(up.requests[2].messages.slice(0, 3), up.requests[1].messages);
});

Deno.test("a script that needs no tools, next to an ordinary tool call, is carried in a thinking block", async () => {
  const ordinary = { type: "tool_use", id: "toolu_u", name: "get_user", input: { id: 7 } };
  const script = scriptCall("return 6 * 7;", "toolu_m");
  const up = fakeUpstream([
    () => ({ content: [ordinary, script], stop_reason: "tool_use" }),
    () => say("ok"),
    () => say("again"),
  ]);
  // Only list_orders is wrapped, so get_user stays an ordinary tool.
  const d = deps(up.fetchImpl, { CODE_MODE_TOOL_PATTERN: "^list_" });
  const run = await runAgent(d, "go", true);
  assertEquals(run.toolCalls, ["get_user"]);
  assertEquals(run.messages[1].content.map((block: any) => block.type), ["tool_use", "thinking"]);
  assertEquals(run.messages[1].content[1].thinking, "");

  assertEquals(up.requests[1].messages[1].content, [ordinary, script]);
  assertEquals(up.requests[1].messages[2].content, [
    { type: "tool_result", tool_use_id: "toolu_m", content: "42" },
    { type: "tool_result", tool_use_id: "toolu_u", content: '{"id":7,"name":"Ada"}' },
  ]);

  await runAgent(d, "more", true, run.messages);
  assertEquals(up.requests[2].messages.slice(0, 3), up.requests[1].messages);
});

Deno.test("prompt cache markers survive the rewrite", async () => {
  const marker = { type: "ephemeral" };

  // A marker on a wrapped tool moves to run_script; one on the script's only
  // tool result moves to the result the model sees.
  const one = fakeUpstream([
    () => ({
      content: [scriptCall("return (await tools.get_user({ id: 7 })).name;", "toolu_one")],
      stop_reason: "tool_use",
    }),
    () => say("ok"),
  ]);
  const tools = [TOOLS[0], { ...TOOLS[1], cache_control: marker }];
  const d1 = deps(one.fetchImpl);
  const m1: any[] = [{ role: "user", content: "go" }];
  const r1 = await (await post(d1, m1, false, { tools })).json();
  m1.push({ role: "assistant", content: r1.content });
  m1.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: r1.content[0].id, content: '{"name":"Ada"}', cache_control: marker }],
  });
  await (await post(d1, m1, false, { tools })).json();
  assertEquals(one.requests[0].tools[0].cache_control, marker);
  assertEquals(one.requests[1].messages[2].content, [
    { type: "tool_result", tool_use_id: "toolu_one", content: "Ada", cache_control: marker },
  ]);

  // A marker on a later step's result, which the model never sees as its own
  // block, moves to the end of the message that holds the script's result.
  const two = fakeUpstream([
    () => ({ content: [scriptCall(SCRIPT, "toolu_two")], stop_reason: "tool_use" }),
    () => say("ok"),
  ]);
  const d2 = deps(two.fetchImpl);
  const m2: any[] = [{ role: "user", content: "go" }];
  const s1 = await (await post(d2, m2)).json();
  m2.push({ role: "assistant", content: s1.content });
  m2.push({
    role: "user",
    content: [{ type: "tool_result", tool_use_id: s1.content[0].id, content: '{"id":7,"name":"Ada"}' }],
  });
  const s2 = await (await post(d2, m2)).json();
  m2.push({ role: "assistant", content: s2.content });
  m2.push({
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: s2.content[0].id,
      content: JSON.stringify(ORDERS),
      cache_control: marker,
    }],
  });
  await (await post(d2, m2)).json();
  assertEquals(two.requests[1].messages[2].content, [
    { type: "tool_result", tool_use_id: "toolu_two", content: JSON.stringify(EXPECTED), cache_control: marker },
  ]);
});

Deno.test("a script call cut off by max_tokens is dropped, not run", async () => {
  const up = fakeUpstream([
    () => ({
      content: [{ type: "text", text: "Let me check." }, scriptCall("return await tools.get_user({ id: 1 });")],
      stop_reason: "max_tokens",
    }),
  ]);
  const run = await runAgent(deps(up.fetchImpl), "go", true);
  assertEquals(run.final.stop_reason, "max_tokens");
  assertEquals(run.final.content, [{ type: "text", text: "Let me check." }]);
  assertEquals(run.toolCalls, []);
});

Deno.test("the gateway stops chaining model calls at its step limit", async () => {
  const bad = () => ({ content: [scriptCall("return tools.nope(;")], stop_reason: "tool_use" });
  const up = fakeUpstream([bad, bad, bad]);
  const run = await runAgent(deps(up.fetchImpl, { CODE_MODE_MAX_STEPS: "2" }), "go", true);
  assertEquals(up.requests.length, 2);
  assertEquals(run.final.stop_reason, "end_turn");
  assert(run.final.content.at(-1).text.includes("step limit"));
});

Deno.test("configuration edge cases: forced tool, invalid pattern, health endpoint", async () => {
  const forced = fakeUpstream([() => say("ok")]);
  await (await post(deps(forced.fetchImpl), [{ role: "user", content: "go" }], false, {
    tool_choice: { type: "tool", name: "get_user" },
  })).json();
  assertEquals(forced.requests[0].tools.map((t: any) => t.name), ["get_user", "run_script"]);

  const invalid = fakeUpstream([() => say("ok")]);
  await (await post(deps(invalid.fetchImpl, { CODE_MODE_TOOL_PATTERN: "(" }), [{ role: "user", content: "go" }]))
    .json();
  assertEquals(invalid.requests[0].tools.map((t: any) => t.name), ["run_script"]);

  const health = await handle(new Request("https://gateway.test/__gateway/health"), deps(forced.fetchImpl));
  assertEquals(await health.json(), { ok: true, code_mode: true, access_token_required: false });
});

Deno.test("tool schemas become readable signatures", async () => {
  const tool = {
    name: "search-items",
    description: "Search the catalogue.\n   Returns matches.",
    input_schema: {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" } },
        filter: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional filter" },
        "page-size": { type: ["integer", "null"] },
        opts: { type: "object", properties: { deep: { type: "boolean" }, mode: { const: "fast" } } },
        ids: { type: "array", items: { enum: [1, 2] } },
        meta: { type: "object" },
        anything: {},
      },
      required: ["tags"],
    },
  };
  const up = fakeUpstream([() => say("ok")]);
  await (await post(deps(up.fetchImpl), [{ role: "user", content: "go" }], false, { tools: [tool] })).json();
  const description: string = up.requests[0].tools[0].description;
  for (
    const fragment of [
      'tools["search-items"](args: {',
      "tags: string[]",
      "filter?: string | null",
      '"page-size"?: number | null',
      'opts?: { deep?: boolean; mode?: "fast" }',
      "ids?: (1 | 2)[]",
      "meta?: Record<string, any>",
      "anything?: any",
      "Search the catalogue. Returns matches.",
      "//   filter: Optional filter",
    ]
  ) assert(description.includes(fragment), `missing ${fragment} in:\n${description}`);
});

Deno.test("the benchmark reads a run's final RESULT line whatever surrounds it", () => {
  assertEquals(extractResult('Two orders.\n\nRESULT: {"count":2,"total":510}'), { count: 2, total: 510 });
  assertEquals(extractResult('RESULT: {"a":1}\nthen\n**RESULT:** `{"note":"a } in text","list":[1,[2]]}`\n```'), {
    note: "a } in text",
    list: [1, [2]],
  });
  assertEquals(extractResult('RESULT: {"a":1}\n\nNote: the RESULT: line above is the answer.'), { a: 1 });
  assertEquals(extractResult("The answer is 2."), undefined);
  assertEquals(extractResult('RESULT: {"count":2'), undefined);
  assertEquals(canonical({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } }), '{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}');
});

Deno.test("a script that returns a function or nothing gets a usable result, not a gateway error", async () => {
  const fn = await scriptResult(`return tools.get_user;`);
  assertEquals(fn.result.is_error, true);
  assert(fn.result.content.includes("returned a function"), fn.result.content);

  const nothing = await scriptResult(`const unused = 1;`);
  assertEquals(nothing.result.content, "null");
  assertEquals(nothing.result.is_error, undefined);
});

Deno.test("tool arguments that are not an object fail inside the script and never reach the client", async () => {
  const cases: [string, string][] = [
    ["tools.get_user(7)", "got a number"],
    ['tools.get_user("7")', "got a string"],
    ["tools.get_user(null)", "got null"],
    ["tools.get_user([7])", "got an array"],
    ["tools.get_user(() => {})", "got a function"],
    ["(() => { const a = {}; a.self = a; return tools.get_user(a); })()", "not JSON-serialisable"],
  ];
  for (const [call, expect] of cases) {
    const { result, run } = await scriptResult(`return await ${call};`);
    assertEquals(run.toolCalls, [], call);
    assertEquals(result.is_error, true);
    assert(result.content.includes(expect), `${call}: ${result.content}`);
  }
  // No argument at all is fine: it means an empty object.
  const bare = await scriptResult(`return (await tools.get_user()).name;`);
  assertEquals(bare.run.messages[1].content[0].input, {});
  assertEquals(bare.result.content, "Ada");
});

Deno.test("state with the wrong shape, or too large, is rejected when decoded", async () => {
  const forge = (state: unknown) => encodeBlob(state as any);
  const good = { e: "toolu_x", c: { code: "return 1" }, t: 1 };
  assertEquals(await decodeBlob(await forge(good)), good);
  for (
    const bad of [
      { ...good, c: null },
      { ...good, c: ["return 1"] },
      { ...good, r: {} },
      { ...good, r: { text: 1, isError: false } },
      { ...good, i: -1 },
      { ...good, i: "0" },
      { ...good, k: "z" },
      [good],
    ]
  ) assertEquals(await decodeBlob(await forge(bad)), null, JSON.stringify(bad));

  // A few kilobytes that would inflate to 64 MB.
  const bomb = await forge({ ...good, c: { code: " ".repeat(64 * 1024 * 1024) } });
  assert(bomb.length < 200_000, "the crafted blob itself is small");
  assertEquals(await decodeBlob(bomb), null);
  assertEquals(await decodeBlob(`cmx_p${"A".repeat(300_000)}`), null);

  // A carrier with a malformed result must not take the request down.
  const signature = await forge({ ...good, k: "n", r: {} });
  const up = fakeUpstream([() => say("ok")]);
  const response = await post(deps(up.fetchImpl), [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "thinking", thinking: "", signature }] },
    { role: "user", content: "more" },
  ]);
  assertEquals(response.status, 200);
  await response.body?.cancel();
});

Deno.test("a finished script's result is recorded, so cleared or dropped tool results cannot change the past", async () => {
  const up = fakeUpstream([
    () => ({ content: [scriptCall(SCRIPT, "toolu_exec1")], stop_reason: "tool_use" }),
    () => ({
      content: [{ type: "thinking", thinking: "hm", signature: "sig-real-2" }, { type: "text", text: "Done." }],
      stop_reason: "end_turn",
    }),
    () => say("first follow-up"),
    () => say("second follow-up"),
    () => say("third follow-up"),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "Summarise big orders for user 7", true);
  const seen = up.requests[1].messages;

  // The reply after the script starts with the record; the model's own blocks follow untouched.
  const reply = run.messages.at(-1).content;
  assertEquals(reply.map((b: any) => b.type), ["thinking", "thinking", "text"]);
  assertEquals(reply[0].thinking, "");
  assert(reply[0].signature.startsWith("cmx_"));
  assert(reply[0].signature.length < 400, "the record holds the result, not the script");
  assertEquals(reply[1], { type: "thinking", thinking: "hm", signature: "sig-real-2" });

  // The model never sees the record.
  await runAgent(d, "Thanks", true, run.messages);
  assertEquals(up.requests[2].messages.slice(0, 3), seen);
  assertEquals(up.requests[2].messages[3].content, [
    { type: "thinking", thinking: "hm", signature: "sig-real-2" },
    { type: "text", text: "Done." },
  ]);

  // The client clears old tool results, as agents do to save context.
  const cleared = structuredClone(run.messages);
  for (const message of cleared) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_result") block.content = "[Old tool result content cleared]";
    }
  }
  await runAgent(d, "And again", true, cleared);
  assertEquals(up.requests[3].messages.slice(0, 5), up.requests[2].messages, "the past is unchanged");

  // The client drops the step messages altogether.
  const dropped = [run.messages[0], ...run.messages.slice(3)];
  await runAgent(d, "Once more", true, dropped);
  assertEquals(up.requests[4].messages.slice(0, 3), seen);
});

Deno.test("without the record, a script is replayed from the tool results and gives the same view", async () => {
  const up = fakeUpstream([
    () => ({ content: [scriptCall(SCRIPT, "toolu_exec1")], stop_reason: "tool_use" }),
    () => say("Done."),
    () => say("ok"),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "go", false);
  // A client that does not keep thinking blocks.
  const stripped = run.messages.map((m: any) =>
    Array.isArray(m.content) ? { ...m, content: m.content.filter((b: any) => b.type !== "thinking") } : m
  );
  await runAgent(d, "more", false, stripped);
  assertEquals(up.requests[2].messages.slice(0, 3), up.requests[1].messages);
});

Deno.test("a record for a script that is no longer in the history is ignored", async () => {
  const signature = await encodeBlob({ e: "toolu_gone", c: {}, t: 1, k: "f", r: { text: "old", isError: false } });
  const up = fakeUpstream([() => say("ok")]);
  const response = await post(deps(up.fetchImpl), [
    { role: "user", content: "go" },
    { role: "assistant", content: [{ type: "thinking", thinking: "", signature }, { type: "text", text: "Done." }] },
    { role: "user", content: "more" },
  ]);
  assertEquals(response.status, 200);
  await response.body?.cancel();
  assertEquals(up.requests[0].messages[1].content, [{ type: "text", text: "Done." }]);
});

Deno.test("a request without a tool list, over a history with scripts, is rewritten and gains no tool list", async () => {
  const up = fakeUpstream([
    () => ({ content: [scriptCall(SCRIPT, "toolu_exec1")], stop_reason: "tool_use" }),
    () => say("Done."),
    () => say("A summary."),
    () => say("Another."),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "go", false);
  const messages = [...run.messages, { role: "user", content: "Summarise this conversation." }];

  await (await post(d, messages, false, { tools: undefined })).json();
  assert(!("tools" in up.requests[2]), "no tool list is invented");
  assertEquals(up.requests[2].messages.slice(0, 3), up.requests[1].messages);

  await (await post(d, messages, false, { tools: [] })).json();
  assertEquals(up.requests[3].tools, []);
});

Deno.test("token counting sees the conversation and tools the model sees", async () => {
  const up = fakeUpstream([
    () => ({ content: [scriptCall(SCRIPT, "toolu_exec1")], stop_reason: "tool_use" }),
    () => say("Done."),
  ]);
  const run = await runAgent(deps(up.fetchImpl), "go", false);
  const messages = [...run.messages, { role: "user", content: "Thanks" }];

  const seen: { url: string; body: any; headers: Headers }[] = [];
  const countFetch = ((input: any, init?: any) => {
    seen.push({ url: String(input), body: JSON.parse(init.body), headers: new Headers(init.headers) });
    return Promise.resolve(Response.json({ input_tokens: 123 }));
  }) as typeof fetch;
  const count = (body: unknown) =>
    handle(
      new Request("https://gateway.test/v1/messages/count_tokens?beta=true", {
        method: "POST",
        headers: { "x-api-key": "sk-test", "x-forwarded-for": "203.0.113.9" },
        body: JSON.stringify(body),
      }),
      deps(countFetch),
    );

  const response = await count({ model: "test-model", tools: TOOLS, messages });
  assertEquals(await response.json(), { input_tokens: 123 });
  const sent = seen[0];
  assertEquals(sent.url, "https://api.anthropic.com/v1/messages/count_tokens?beta=true");
  assertEquals(sent.headers.get("x-api-key"), "sk-test");
  assertEquals(sent.headers.get("x-forwarded-for"), null);
  assertEquals(sent.body.tools.map((t: any) => t.name), ["run_script"]);
  assertEquals(sent.body.tools, up.requests[1].tools, "the same tool list the model was given");
  assertEquals(sent.body.messages.slice(0, 3), up.requests[1].messages, "the same conversation the model was given");
  assert(!("stream" in sent.body) && !("max_tokens" in sent.body), "nothing is added to the request");
  const text = JSON.stringify(sent.body);
  assert(!text.includes("cmx_"), "no gateway state reaches the provider");
  assert(!text.includes("xxxxxxxx"), "withheld tool output is not counted");

  // A request with no tools and no scripts is forwarded byte for byte.
  const plain = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
  let forwarded = "";
  const plainFetch = ((_input: any, init?: any) => {
    forwarded = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body);
    return Promise.resolve(Response.json({ input_tokens: 1 }));
  }) as typeof fetch;
  await (await handle(
    new Request("https://gateway.test/v1/messages/count_tokens", { method: "POST", body: plain }),
    deps(plainFetch),
  )).json();
  assertEquals(forwarded, plain);
});

Deno.test("a script cannot hide the tool call limit by catching the error", async () => {
  const code = `
let n = 0;
for (let i = 0; i < 6; i++) { try { await tools.get_user({ id: i }); n++; } catch {} }
return n;`;
  const { result, run } = await scriptResult(code, { CODE_MODE_MAX_CALLS: "3" });
  assertEquals(run.toolCalls.length, 3);
  assertEquals(result.is_error, true);
  assert(result.content.includes("limit of 3 tool calls"), result.content);
});

Deno.test("blocks after a script reach the client and the model in the order the model wrote them", async () => {
  const ordinary = { type: "tool_use", id: "toolu_u", name: "get_user", input: { id: 7 } };
  for (const stream of [false, true]) {
    // A script that needs no tools, then an ordinary call.
    const instant = scriptCall("return 6 * 7;", "toolu_m");
    const a = fakeUpstream([
      () => ({ content: [{ type: "text", text: "Two things." }, instant, ordinary], stop_reason: "tool_use" }),
      () => say("ok"),
      () => say("again"),
    ]);
    const da = deps(a.fetchImpl, { CODE_MODE_TOOL_PATTERN: "^list_" });
    const ra = await runAgent(da, "go", stream);
    assertEquals(ra.messages[1].content.map((b: any) => b.type), ["text", "thinking", "tool_use"]);
    assertEquals(ra.messages[1].content[2], ordinary);
    assertEquals(a.requests[1].messages[1].content, [{ type: "text", text: "Two things." }, instant, ordinary]);
    assertEquals(a.requests[1].messages[2].content.map((b: any) => b.tool_use_id), ["toolu_m", "toolu_u"]);
    await runAgent(da, "more", stream, ra.messages);
    assertEquals(a.requests[2].messages.slice(0, 3), a.requests[1].messages);

    // A script that pauses on a tool call, then an ordinary call.
    const pausing = scriptCall("return (await tools.list_orders({ userId: 7 })).length;", "toolu_p");
    const b = fakeUpstream([
      () => ({ content: [pausing, ordinary], stop_reason: "tool_use" }),
      () => say("ok"),
      () => say("again"),
    ]);
    const db = deps(b.fetchImpl, { CODE_MODE_TOOL_PATTERN: "^list_" });
    const rb = await runAgent(db, "go", stream);
    assertEquals(rb.messages[1].content.map((block: any) => block.name), ["list_orders", "get_user"]);
    assertEquals(b.requests[1].messages[1].content, [pausing, ordinary]);
    assertEquals(b.requests[1].messages[2].content, [
      { type: "tool_result", tool_use_id: "toolu_p", content: "400" },
      { type: "tool_result", tool_use_id: "toolu_u", content: '{"id":7,"name":"Ada"}' },
    ]);
    await runAgent(db, "more", stream, rb.messages);
    assertEquals(b.requests[2].messages.slice(0, 3), b.requests[1].messages);
  }
});

Deno.test("text after a script that finishes inside the gateway stays in the same model turn", async () => {
  const bad = scriptCall("return tools.nope(;", "toolu_bad");
  const up = fakeUpstream([
    () => ({ content: [bad, { type: "text", text: "Running that now." }], stop_reason: "tool_use" }),
    () => say("Fixed."),
    () => say("again"),
  ]);
  const d = deps(up.fetchImpl);
  const run = await runAgent(d, "go", true);
  assertEquals(run.requests, 1);
  assertEquals(run.final.content.map((b: any) => b.type), ["thinking", "text", "thinking", "text"]);

  const second = up.requests[1].messages;
  assertEquals(second.map((m: any) => m.role), ["user", "assistant", "user"]);
  assertEquals(second[1].content, [bad, { type: "text", text: "Running that now." }]);
  assertEquals(second[2].content[0].tool_use_id, "toolu_bad");

  await runAgent(d, "more", true, run.messages);
  const third = up.requests[2].messages;
  assertEquals(third.slice(0, 3), second);
  assertEquals(third[3].content, [{ type: "text", text: "Fixed." }]);
});

Deno.test("when the client stops reading, the call to the model is aborted", async () => {
  let signal: AbortSignal | undefined;
  const fetchImpl = ((_input: any, init?: any) => {
    signal = init.signal;
    const start = {
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "test-model", content: [], usage: {} },
    };
    // A model that starts answering and then never finishes.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`));
        init.signal.addEventListener("abort", () => controller.error(new Error("aborted")));
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
  }) as typeof fetch;

  const response = await post(deps(fetchImpl), [{ role: "user", content: "go" }], true);
  const reader = response.body!.getReader();
  await reader.read();
  assertEquals(signal?.aborted, false);
  await reader.cancel();
  assertEquals(signal?.aborted, true);
  // Let the gateway's own cleanup finish before the test ends.
  await new Promise((resolve) => setTimeout(resolve, 10));
});

Deno.test("with a gateway token set, only requests that carry it are served", async () => {
  const seen: Headers[] = [];
  const fetchImpl = ((_input: any, init?: any) => {
    seen.push(new Headers(init?.headers));
    return Promise.resolve(Response.json({ ok: true }));
  }) as typeof fetch;
  const d = deps(fetchImpl, { GATEWAY_TOKEN: "only-me" });
  const call = (path: string, headers: Record<string, string>, body?: string) =>
    handle(new Request(`https://gateway.test${path}`, { method: body ? "POST" : "GET", headers, body }), d);
  const plain = JSON.stringify({ model: "m", max_tokens: 5, messages: [{ role: "user", content: "hi" }] });

  const wrong: Record<string, string>[] = [{}, { "x-gateway-token": "guess" }, {
    "x-gateway-token": "only-me-and-more",
  }];
  for (const headers of wrong) {
    for (const [path, body] of [["/v1/messages", plain], ["/v1/models", undefined]] as const) {
      const refused = await call(path, { "x-api-key": "sk-test", ...headers }, body);
      assertEquals(refused.status, 401);
      assertEquals((await refused.json()).error.type, "authentication_error");
    }
  }
  assertEquals(seen.length, 0, "refused requests never reach the provider");

  const served = await call("/v1/messages", { "x-api-key": "sk-test", "x-gateway-token": "only-me" }, plain);
  assertEquals(served.status, 200);
  await served.body?.cancel();
  assertEquals(seen[0].get("x-api-key"), "sk-test");
  assertEquals(seen[0].get("x-gateway-token"), null, "the token is not passed on to the provider");

  const health = await call("/__gateway/health", {});
  assertEquals((await health.json()).access_token_required, true);
});

Deno.test("a model stream that stops without finishing is an error, not a short answer", async () => {
  const start = {
    type: "message_start",
    message: { id: "msg_1", type: "message", role: "assistant", model: "test-model", content: [], usage: {} },
  };
  const text = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The answer is" } },
  ];
  const cutMidBlock = () => rawSse([start, ...text]);
  const cutAfterBlock = () => rawSse([start, ...text, { type: "content_block_stop", index: 0 }]);
  for (const broken of [cutMidBlock, cutAfterBlock]) {
    const streamed = await post(deps(fakeUpstream([broken]).fetchImpl), [{ role: "user", content: "go" }], true);
    const events = await streamEvents(streamed);
    assertEquals(events.at(-1).type, "error");
    assert(!events.some((e) => e.type === "message_stop"));

    const plain = await post(deps(fakeUpstream([broken]).fetchImpl), [{ role: "user", content: "go" }], false);
    assertEquals(plain.status, 502);
    assert((await plain.json()).error.message.includes("ended before it was complete"));
  }
});

Deno.test("a client that gives up before the model answers aborts the call, on every path", async () => {
  const requests: [string, string, string | undefined][] = [
    [
      "code mode",
      "/v1/messages",
      JSON.stringify({
        model: "m",
        max_tokens: 5,
        tools: TOOLS,
        stream: true,
        messages: [{ role: "user", content: "go" }],
      }),
    ],
    [
      "pass-through",
      "/v1/messages",
      JSON.stringify({ model: "m", max_tokens: 5, messages: [{ role: "user", content: "go" }] }),
    ],
    [
      "token count",
      "/v1/messages/count_tokens",
      JSON.stringify({ model: "m", tools: TOOLS, messages: [{ role: "user", content: "go" }] }),
    ],
    ["other path", "/v1/models", undefined],
  ];
  for (const [label, path, body] of requests) {
    let signal: AbortSignal | undefined;
    let called: () => void = () => {};
    const reached = new Promise<void>((resolve) => (called = resolve));
    // An upstream that never answers.
    const fetchImpl = ((_input: any, init?: any) => {
      signal = init.signal;
      called();
      return new Promise((_resolve, reject) =>
        init.signal.addEventListener("abort", () => reject(new Error("aborted")))
      );
    }) as typeof fetch;

    const client = new AbortController();
    const pending = handle(
      new Request(`https://gateway.test${path}`, { method: body ? "POST" : "GET", body, signal: client.signal }),
      deps(fetchImpl),
    );
    await reached;
    assertEquals(signal?.aborted, false, label);
    client.abort();
    const response = await pending;
    assertEquals(signal?.aborted, true, label);
    assertEquals(response.status, 502, label);
    await response.body?.cancel();
  }
});

Deno.test("a gateway token configured with stray whitespace still matches", async () => {
  const fetchImpl = (() => Promise.resolve(Response.json({ ok: true }))) as typeof fetch;
  const response = await handle(
    new Request("https://gateway.test/v1/models", { headers: { "x-gateway-token": "only-me" } }),
    deps(fetchImpl, { GATEWAY_TOKEN: "  only-me\n" }),
  );
  assertEquals(response.status, 200);
  await response.body?.cancel();
});

Deno.test("headers that describe the caller or the connection are not forwarded", async () => {
  let sent = new Headers();
  const fetchImpl = ((_input: any, init?: any) => {
    sent = new Headers(init?.headers);
    return Promise.resolve(Response.json({ ok: true }));
  }) as typeof fetch;
  const dropped = {
    "forwarded": "for=203.0.113.9",
    "x-forwarded-for": "203.0.113.9",
    "x-real-ip": "203.0.113.9",
    "x-client-ip": "203.0.113.9",
    "true-client-ip": "203.0.113.9",
    "cf-connecting-ip": "203.0.113.9",
    "cdn-requestid": "abc",
    "te": "trailers",
    "proxy-authorization": "Basic abc",
  };
  const kept = { "x-api-key": "sk-test", "anthropic-beta": "some-beta", "anthropic-version": "2023-06-01" };
  await (await handle(
    new Request("https://gateway.test/v1/models", { headers: { ...dropped, ...kept } }),
    deps(fetchImpl),
  ))
    .body?.cancel();
  for (const name of Object.keys(dropped)) assertEquals(sent.get(name), null, name);
  for (const [name, value] of Object.entries(kept)) assertEquals(sent.get(name), value, name);
});

Deno.test("token usage covers every model call made inside one response", async () => {
  const turns = (): ModelTurn[] => [
    () => ({ content: [scriptCall("return tools.nope(;")], stop_reason: "tool_use" }),
    () => say("Fixed."),
  ];
  // The fake model reports 100 input and 20 output tokens per call.
  const plain = await (await post(deps(fakeUpstream(turns()).fetchImpl), [{ role: "user", content: "go" }])).json();
  assertEquals(plain.usage.input_tokens, 200);
  assertEquals(plain.usage.output_tokens, 40);

  const events = await streamEvents(
    await post(deps(fakeUpstream(turns()).fetchImpl), [{ role: "user", content: "go" }], true),
  );
  const last = events.find((e) => e.type === "message_delta");
  assertEquals(last.usage.input_tokens, 200);
  assertEquals(last.usage.output_tokens, 40);

  // A single model call is reported exactly as the model reported it.
  const single = await (await post(deps(fakeUpstream([() => say("hi")]).fetchImpl), [{ role: "user", content: "go" }]))
    .json();
  assertEquals(single.usage, { input_tokens: 100, output_tokens: 20 });
});

Deno.test("Date works as a function, a constructor and a namespace inside a script", async () => {
  const { result } = await scriptResult(
    `return [typeof Date(), new Date() instanceof Date, new Date().getTime() === Date.now(), new Date(0).toISOString(), Date.UTC(2020, 0, 1)];`,
  );
  assertEquals(JSON.parse(result.content), ["string", true, true, "1970-01-01T00:00:00.000Z", 1577836800000]);
});

Deno.test("a cache marker on the last tool still covers the whole tool list after the rewrite", async () => {
  const marker = { type: "ephemeral" };
  const tools = [
    { ...TOOLS[1], name: "list_a" },
    TOOLS[0],
    { ...TOOLS[1], cache_control: marker },
  ];
  const up = fakeUpstream([() => say("ok")]);
  await (await post(
    deps(up.fetchImpl, { CODE_MODE_TOOL_PATTERN: "^list_" }),
    [{ role: "user", content: "go" }],
    false,
    {
      tools,
    },
  )).json();
  const sent = up.requests[0].tools;
  assertEquals(sent.map((t: any) => t.name), ["run_script", "get_user"]);
  assertEquals(sent[0].cache_control, undefined);
  assertEquals(sent[1].cache_control, marker);
  assertEquals(tools[1], TOOLS[0], "the client's own tool object is not modified");
});

Deno.test("signatures follow $ref, allOf, typed maps and tuples, and mark optional arguments", async () => {
  const tools = [
    {
      name: "create_order",
      description: "Create an order.",
      input_schema: {
        type: "object",
        $defs: {
          Status: { enum: ["open", "closed"] },
          Line: {
            type: "object",
            properties: { sku: { type: "string" }, qty: { type: "integer" } },
            required: ["sku"],
          },
          Node: { type: "object", properties: { child: { $ref: "#/$defs/Node" } } },
        },
        properties: {
          status: { $ref: "#/$defs/Status" },
          lines: { type: "array", items: { $ref: "#/$defs/Line" } },
          states: { type: "array", items: { $ref: "#/$defs/Status" } },
          merged: { allOf: [{ $ref: "#/$defs/Line" }, { type: "object", properties: { note: { type: "string" } } }] },
          single: { allOf: [{ $ref: "#/$defs/Status" }], description: "Wrapped the way Pydantic does" },
          prices: { type: "object", additionalProperties: { type: "number" } },
          point: { type: "array", prefixItems: [{ type: "number" }, { type: "number" }] },
          tree: { $ref: "#/$defs/Node" },
          missing: { $ref: "#/$defs/Nowhere" },
        },
        required: ["status", "lines"],
      },
    },
    { name: "list_all", description: "List everything.", input_schema: { type: "object", properties: {} } },
  ];
  const up = fakeUpstream([() => say("ok")]);
  await (await post(deps(up.fetchImpl), [{ role: "user", content: "go" }], false, { tools })).json();
  const description: string = up.requests[0].tools[0].description;
  for (
    const fragment of [
      "tools.create_order(args: {",
      'status: "open" | "closed"',
      "lines: { sku: string; qty?: number }[]",
      'states?: ("open" | "closed")[]',
      "merged?: { sku: string; qty?: number } & { note?: string }",
      'single?: "open" | "closed"',
      "prices?: Record<string, number>",
      "point?: [number, number]",
      "tree?: { child?: any }",
      "missing?: any",
      "tools.list_all(args?: {}): Promise<any>",
    ]
  ) assert(description.includes(fragment), `missing ${fragment} in:\n${description}`);
});

Deno.test("a request whose scripts need too long to replay fails cleanly instead of running on", async () => {
  const blocks = await Promise.all(["a", "b", "c", "d"].map(async (name) => {
    const id = await encodeBlob({ e: `toolu_${name}`, c: { code: "while (true) {}" }, t: 1, i: 0 });
    return {
      call: { type: "tool_use", id, name: "get_user", input: { id: 1 } },
      result: { type: "tool_result", tool_use_id: id, content: "{}" },
    };
  }));
  const messages = [
    { role: "user", content: "go" },
    { role: "assistant", content: blocks.map((b) => b.call) },
    { role: "user", content: blocks.map((b) => b.result) },
  ];
  const up = fakeUpstream([() => say("ok")]);
  const began = Date.now();
  const response = await post(deps(up.fetchImpl, { CODE_MODE_CPU_MS: "100", CODE_MODE_TOTAL_CPU_MS: "150" }), messages);
  assertEquals(response.status, 502);
  assert((await response.json()).error.message.includes("150 ms allowed per request"));
  assertEquals(up.requests.length, 0, "the model is not called with a made-up history");
  assert(Date.now() - began < 1000, "the scripts after the budget ran out were not run");
});
