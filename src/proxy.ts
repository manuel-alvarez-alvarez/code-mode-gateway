// deno-lint-ignore-file no-explicit-any
// Transparent proxy for the Anthropic Messages API with gateway-side code mode.
//
// Everything is forwarded untouched except POST /v1/messages requests that
// carry client tools. For those, the model is offered a single run_script
// tool; scripts run in a sandbox here, and each tool call a script makes is
// handed to the client as an ordinary tool call.
import { encodeEvent, sseEvents } from "./anthropic/sse.ts";
import { encodeBlob, PREFIX } from "./codemode/blob.ts";
import { buildView, type Formatter, type Runner } from "./codemode/history.ts";
import { formatOutcome, loadSandbox, type Outcome, runScript } from "./codemode/sandbox.ts";
import { buildExecDescription } from "./codemode/signatures.ts";

export interface Deps {
  env: (key: string) => string | undefined;
  fetch: typeof fetch;
  now?: () => number;
}

interface Config {
  upstream: string;
  enabled: boolean;
  pattern: RegExp;
  minTools: number;
  execName: string;
  maxOutputChars: number;
  cpuMs: number;
  totalCpuMs: number;
  memoryBytes: number;
  maxCalls: number;
  maxSteps: number;
  debug: boolean;
  accessToken?: string;
}

function loadConfig(env: Deps["env"]): Config {
  const int = (key: string, fallback: number) => {
    const n = Number(env(key));
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  let pattern = /.*/;
  try {
    if (env("CODE_MODE_TOOL_PATTERN")) pattern = new RegExp(env("CODE_MODE_TOOL_PATTERN")!);
  } catch {
    // An invalid pattern falls back to wrapping every tool. Say so, because
    // that is rarely what a typo was meant to do.
    console.warn(
      JSON.stringify({
        event: "config_warning",
        message: "CODE_MODE_TOOL_PATTERN is not a valid regular expression; wrapping every tool",
      }),
    );
  }
  return {
    upstream: (env("UPSTREAM_URL") ?? "https://api.anthropic.com").replace(/\/+$/, ""),
    enabled: (env("CODE_MODE") ?? "on").toLowerCase() !== "off",
    pattern,
    minTools: int("CODE_MODE_MIN_TOOLS", 1),
    execName: env("CODE_MODE_TOOL_NAME") ?? "run_script",
    maxOutputChars: int("CODE_MODE_MAX_OUTPUT_CHARS", 16000),
    cpuMs: int("CODE_MODE_CPU_MS", 1500),
    totalCpuMs: int("CODE_MODE_TOTAL_CPU_MS", 10000),
    memoryBytes: int("CODE_MODE_MEMORY_MB", 32) * 1024 * 1024,
    maxCalls: int("CODE_MODE_MAX_CALLS", 100),
    maxSteps: int("CODE_MODE_MAX_STEPS", 4),
    debug: env("CODE_MODE_DEBUG") === "1",
    // Trimmed: a value pasted into a dashboard often ends in a newline, and
    // header values never do.
    accessToken: env("GATEWAY_TOKEN")?.trim() || undefined,
  };
}

// Headers that must not travel upstream: hop-by-hop ones, and those the CDN
// adds about the caller, which the provider has no need to see.
const DROP_REQUEST =
  /^(host|content-length|connection|keep-alive|transfer-encoding|accept-encoding|te|trailer|upgrade|proxy-.*|via|forwarded|x-forwarded-.*|x-real-ip|x-client-ip|true-client-ip|cf-.*|cdn-.*|x-gateway-token)$/i;
const DROP_RESPONSE = /^(content-length|content-encoding|transfer-encoding|connection|keep-alive)$/i;

function upstreamHeaders(request: Request): Headers {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    if (!DROP_REQUEST.test(key)) headers.set(key, value);
  });
  return headers;
}

function responseHeaders(response: Response): Headers {
  const headers = new Headers();
  response.headers.forEach((value, key) => {
    if (!DROP_RESPONSE.test(key)) headers.set(key, value);
  });
  return headers;
}

/**
 * Calls upstream, giving up if the client goes away before upstream has
 * answered. Once it has, the response body is handed to the client, and a
 * client that stops reading cancels that body, which ends the upstream call.
 */
async function fetchUntilAnswered(deps: Deps, request: Request, url: string, init: RequestInit): Promise<Response> {
  const abort = new AbortController();
  const gone = () => abort.abort();
  request.signal.addEventListener("abort", gone, { once: true });
  try {
    return await deps.fetch(url, { ...init, signal: abort.signal });
  } finally {
    request.signal.removeEventListener("abort", gone);
  }
}

async function forward(request: Request, cfg: Config, deps: Deps, body?: BodyInit): Promise<Response> {
  const url = new URL(request.url);
  const init: RequestInit = { method: request.method, headers: upstreamHeaders(request) };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = body ?? (await request.arrayBuffer());
  const response = await fetchUntilAnswered(deps, request, `${cfg.upstream}${url.pathname}${url.search}`, init);
  return new Response(response.body, { status: response.status, headers: responseHeaders(response) });
}

interface Plan {
  wrapped: any[];
  tools: any[];
}

/** Decides which client tools move behind run_script, or null to pass through. */
function plan(body: any, raw: string, cfg: Config): Plan | null {
  if (!Array.isArray(body?.messages)) return null;
  const tools: any[] = Array.isArray(body.tools) ? body.tools : [];
  const forced = body.tool_choice?.type === "tool" ? body.tool_choice.name : null;
  const wrappable = (t: any) =>
    t && typeof t.name === "string" && t.input_schema && (t.type === undefined || t.type === "custom") &&
    !t.defer_loading && !t.allowed_callers && t.name !== cfg.execName && t.name !== forced && cfg.pattern.test(t.name);
  const wrapped = tools.filter(wrappable);
  const resuming = raw.includes(PREFIX);
  if (wrapped.length < cfg.minTools && !resuming) return null;
  if (wrapped.length === 0) return { wrapped, tools };

  const exec: any = {
    name: cfg.execName,
    description: buildExecDescription(wrapped, cfg.maxOutputChars),
    input_schema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description: "JavaScript: the body of an async function. Use `return` for the result.",
        },
      },
      required: ["code"],
    },
  };
  const cached = wrapped.find((t) => t.cache_control);

  const next: any[] = [];
  let placed = false;
  for (const tool of tools) {
    if (!wrapped.includes(tool)) next.push(tool);
    else if (!placed) {
      next.push(exec);
      placed = true;
    }
  }
  if (cached) {
    // A marker on the client's last tool means "cache the whole tool list".
    // Keep that meaning when other tools now follow run_script.
    const last = next.length - 1;
    if (cached === tools.at(-1) && next[last] !== exec && !next[last].cache_control) {
      next[last] = { ...next[last], cache_control: cached.cache_control };
    } else {
      exec.cache_control = cached.cache_control;
    }
  }
  return { wrapped, tools: next };
}

const INPUT_USAGE = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

/** The assistant message being assembled for the client. */
class ClientOut {
  blocks: any[] = [];
  nextIndex = 0;
  message: any = null;
  outputTokens = 0;
  lastUsage: any = {};
  stopReason: string | null = null;
  stopSequence: string | null = null;
  error: any = null;
  private steps = 0;
  private laterInput: Record<string, number> = Object.fromEntries(INPUT_USAGE.map((key) => [key, 0]));
  /** Carrier blobs to place at the very start of the message, before the model's own blocks. */
  preamble: string[] = [];

  constructor(private sink: (event: any) => void) {}

  send(event: any) {
    this.sink(event);
  }

  start(message: any) {
    this.steps++;
    if (this.message) {
      // A later model call inside the same response: the client only ever
      // gets one message_start, so its input usage is added up for the end.
      for (const key of INPUT_USAGE) this.laterInput[key] += message?.usage?.[key] ?? 0;
      return;
    }
    this.message = { ...message, content: [] };
    this.send({ type: "message_start", message: this.message });
    for (const blob of this.preamble.splice(0)) this.emitCarrier(blob);
  }

  startSynthetic(model: unknown) {
    this.start({
      id: `msg_cm_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  }

  private emit(block: any, start: any, delta: any) {
    const index = this.nextIndex++;
    this.send({ type: "content_block_start", index, content_block: start });
    this.send({ type: "content_block_delta", index, delta });
    this.send({ type: "content_block_stop", index });
    this.blocks.push(block);
  }

  emitToolUse(id: string, name: string, input: unknown) {
    this.emit(
      { type: "tool_use", id, name, input },
      { type: "tool_use", id, name, input: {} },
      { type: "input_json_delta", partial_json: JSON.stringify(input ?? {}) },
    );
  }

  /** An empty thinking block whose signature carries script state for the next request. */
  emitCarrier(blob: string) {
    this.emit(
      { type: "thinking", thinking: "", signature: blob },
      { type: "thinking", thinking: "", signature: "" },
      { type: "signature_delta", signature: blob },
    );
  }

  /** Sends a block that was held back while the model streamed it, at its place in the final order. */
  replay(block: any, events: any[]) {
    const index = this.nextIndex++;
    for (const event of events) this.send({ ...event, index });
    this.blocks.push(block);
  }

  emitText(text: string) {
    this.emit({ type: "text", text }, { type: "text", text: "" }, { type: "text_delta", text });
  }

  fail(message: string) {
    this.error = { type: "api_error", message };
    this.send({ type: "error", error: this.error });
  }

  finish(stopReason: string | null, stopSequence: string | null = null) {
    this.stopReason = stopReason;
    this.stopSequence = stopSequence;
    this.send({
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: stopSequence },
      usage: this.totals({ ...this.lastUsage, output_tokens: this.outputTokens }),
    });
    this.send({ type: "message_stop" });
  }

  /** With several model calls behind one response, reports the input they used in total. */
  private totals(usage: any): any {
    if (this.steps < 2) return usage;
    for (const key of INPUT_USAGE) usage[key] = (this.message?.usage?.[key] ?? 0) + this.laterInput[key];
    return usage;
  }

  toMessage(): any {
    return {
      ...this.message,
      content: this.blocks,
      stop_reason: this.stopReason,
      stop_sequence: this.stopSequence,
      usage: this.totals({ ...this.message?.usage, ...this.lastUsage, output_tokens: this.outputTokens }),
    };
  }
}

type Held = { id: string; input: Record<string, unknown> };

interface Turn {
  held: Held[];
  /**
   * Everything from the first run_script call onward, in the model's order.
   * These blocks are not streamed as they arrive: what the client gets in
   * place of a script is only known once it has run, and the client must
   * receive the blocks in the order the model produced them, or the rebuilt
   * conversation would differ from the model's own.
   */
  tail: ({ held: Held; block?: undefined } | { block: any; events: any[]; held?: undefined })[];
  otherToolUse: boolean;
  stopReason: string | null;
  stopSequence: string | null;
  failed: boolean;
}

/**
 * Relays one model turn to the client as it streams, holding back run_script
 * calls so the gateway can execute them.
 */
async function pumpTurn(body: ReadableStream<Uint8Array>, out: ClientOut, execName: string): Promise<Turn> {
  const turn: Turn = { held: [], tail: [], otherToolUse: false, stopReason: null, stopSequence: null, failed: false };
  const open = new Map<number, { block: any; json: string; held: boolean; outIndex: number; events: any[] | null }>();
  let buffering = false;
  let complete = false;

  for await (const event of sseEvents(body)) {
    switch (event?.type) {
      case "message_start":
        out.start(event.message);
        break;
      case "content_block_start": {
        const block = structuredClone(event.content_block);
        const held = block?.type === "tool_use" && block.name === execName;
        if (held) buffering = true;
        const buffered = !held && buffering;
        const outIndex = held || buffered ? -1 : out.nextIndex++;
        open.set(event.index, { block, json: "", held, outIndex, events: buffered ? [event] : null });
        if (!held && !buffered) out.send({ ...event, index: outIndex });
        break;
      }
      case "content_block_delta": {
        const entry = open.get(event.index);
        if (!entry) break;
        const delta = event.delta ?? {};
        if (delta.type === "text_delta") entry.block.text = (entry.block.text ?? "") + delta.text;
        else if (delta.type === "input_json_delta") entry.json += delta.partial_json ?? "";
        else if (delta.type === "thinking_delta") entry.block.thinking = (entry.block.thinking ?? "") + delta.thinking;
        // Appended, not assigned, in case a signature ever arrives in more than one event.
        else if (delta.type === "signature_delta") {
          entry.block.signature = (entry.block.signature ?? "") + (delta.signature ?? "");
        } else if (delta.type === "citations_delta") (entry.block.citations ??= []).push(delta.citation);
        if (entry.events) entry.events.push(event);
        else if (!entry.held) out.send({ ...event, index: entry.outIndex });
        break;
      }
      case "content_block_stop": {
        const entry = open.get(event.index);
        if (!entry) break;
        open.delete(event.index);
        if (entry.block.type === "tool_use" || entry.block.type === "server_tool_use") {
          try {
            if (entry.json) entry.block.input = JSON.parse(entry.json);
          } catch {
            entry.block.input = {};
          }
        }
        if (entry.held) {
          const held = { id: entry.block.id, input: entry.block.input ?? {} };
          turn.held.push(held);
          turn.tail.push({ held });
        } else {
          if (entry.block.type === "tool_use") turn.otherToolUse = true;
          if (entry.events) {
            entry.events.push(event);
            turn.tail.push({ block: entry.block, events: entry.events });
          } else {
            out.blocks.push(entry.block);
            out.send({ ...event, index: entry.outIndex });
          }
        }
        break;
      }
      case "message_delta":
        turn.stopReason = event.delta?.stop_reason ?? turn.stopReason;
        turn.stopSequence = event.delta?.stop_sequence ?? turn.stopSequence;
        if (event.usage) {
          out.lastUsage = event.usage;
          out.outputTokens += event.usage.output_tokens ?? 0;
        }
        break;
      case "message_stop":
        complete = true;
        break;
      case "error":
        out.error = event.error;
        out.send(event);
        turn.failed = true;
        break;
      default:
        out.send(event); // ping and anything newer than this gateway
    }
  }
  // A stream that just stops, without an error event, is a dropped
  // connection. Passing it on as a finished message would hide the loss.
  if (!turn.failed && (!complete || open.size > 0)) {
    out.fail("The model's response ended before it was complete.");
    turn.failed = true;
  }
  return turn;
}

/** The script runner and result formatter shared by every path that rebuilds the model's view. */
async function scriptRunner(p: Plan, cfg: Config): Promise<{ run: Runner; format: Formatter }> {
  const QuickJS = await loadSandbox();
  let spentMs = 0;
  const toolNames = new Set<string>(p.wrapped.map((t) => t.name));
  const run: Runner = (state, results): Outcome => {
    if (typeof state.c?.code !== "string") {
      return { status: "error", error: `${cfg.execName} needs a string "code" argument.`, logs: [] };
    }
    // One request can replay many scripts. Past the shared budget the request
    // fails as a whole: giving a script a made-up result here would change
    // what the model saw earlier, and the platform would otherwise cut the
    // request off with no explanation.
    const remaining = cfg.totalCpuMs - spentMs;
    if (remaining <= 0) {
      throw new Error(
        `the scripts in this conversation need more than the ${cfg.totalCpuMs} ms allowed per request to replay`,
      );
    }
    const began = Date.now();
    const outcome = runScript(QuickJS, {
      code: state.c.code,
      toolNames,
      results,
      now: state.t,
      cpuMs: Math.min(cfg.cpuMs, remaining),
      memoryBytes: cfg.memoryBytes,
      maxCalls: cfg.maxCalls,
    });
    spentMs += Date.now() - began;
    if (cfg.debug) {
      console.log(JSON.stringify({
        event: "code_mode_script",
        id: state.e,
        code: state.c.code,
        results_known: results.size,
        status: outcome.status,
        pending: outcome.status === "paused" ? outcome.pending : undefined,
        output: outcome.status === "paused" ? undefined : formatOutcome(outcome, 600).text,
      }));
    }
    return outcome;
  };
  const format: Formatter = (outcome) => formatOutcome(outcome, cfg.maxOutputChars);
  return { run, format };
}

/**
 * Token counting must see what the model will see: the rewritten tool list
 * and the rebuilt conversation. The client's own version holds every
 * withheld tool result and the gateway's carrier blocks, which the provider
 * would over-count or reject.
 */
async function countTokens(request: Request, body: any, p: Plan, cfg: Config, deps: Deps): Promise<Response> {
  const { run, format } = await scriptRunner(p, cfg);
  const view = await buildView(body.messages, cfg.execName, run, format);
  const headers = upstreamHeaders(request);
  headers.set("content-type", "application/json");
  const url = new URL(request.url);
  const response = await fetchUntilAnswered(deps, request, `${cfg.upstream}${url.pathname}${url.search}`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ...body,
      ...(Array.isArray(body.tools) || p.tools.length > 0 ? { tools: p.tools } : {}),
      messages: view.messages,
    }),
  });
  const extra = responseHeaders(response);
  extra.set("x-code-mode", "on");
  return new Response(response.body, { status: response.status, headers: extra });
}

async function runCodeMode(request: Request, body: any, p: Plan, cfg: Config, deps: Deps): Promise<Response> {
  const { run, format } = await scriptRunner(p, cfg);
  const now = deps.now ?? Date.now;

  const search = new URL(request.url).search;
  const headers = upstreamHeaders(request);
  headers.set("content-type", "application/json");
  let modelCalls = 0;
  // Aborted when the client goes away, so the provider stops generating
  // output nobody will read.
  const abort = new AbortController();
  const clientGone = () => abort.abort();
  request.signal.addEventListener("abort", clientGone, { once: true });
  const callModel = (messages: any[]) => {
    modelCalls++;
    return deps.fetch(`${cfg.upstream}/v1/messages${search}`, {
      method: "POST",
      headers,
      signal: abort.signal,
      // A request that came without a tool list (a summary of a conversation
      // that used scripts, say) must not gain an empty one.
      body: JSON.stringify({
        ...body,
        ...(Array.isArray(body.tools) || p.tools.length > 0 ? { tools: p.tools } : {}),
        messages,
        stream: true,
      }),
    });
  };

  const view = await buildView(body.messages, cfg.execName, run, format);

  // Unless a script is mid-flight, the model is needed: call it before
  // answering so an upstream error reaches the client unchanged.
  let first: Response | null = null;
  if (view.active.length === 0) {
    first = await callModel(view.messages);
    if (!first.ok || !first.body) {
      return new Response(first.body, { status: first.status, headers: responseHeaders(first) });
    }
  }

  const drive = async (out: ClientOut) => {
    if (view.active.length > 0) {
      // Resume paused scripts: ask the client for their next tool calls
      // without involving the model.
      out.startSynthetic(body.model);
      for (const exec of view.active) {
        for (const call of exec.pending) {
          out.emitToolUse(await encodeBlob({ ...exec.state, i: call.index }), call.name, call.args);
        }
      }
      out.finish("tool_use");
      return;
    }

    // Record the result of every script that has just finished, ahead of the
    // model's reply. From the next request on the script is not replayed, so
    // its past result cannot change if the client clears or drops the tool
    // results it was computed from. The code is left out: the script's own
    // blocks already carry it.
    for (const done of view.finished) {
      out.preamble.push(await encodeBlob({ e: done.e, c: {}, t: done.t, k: "f", r: done.r }));
    }

    let upstream = first!;
    for (let step = 1;; step++) {
      const turn = await pumpTurn(upstream.body!, out, cfg.execName);
      if (turn.failed) return;
      if (turn.held.length === 0 || turn.stopReason !== "tool_use") {
        // Nothing to run (a script call cut off by max_tokens is dropped):
        // release whatever was held back behind it.
        for (const item of turn.tail) if (!item.held) out.replay(item.block, item.events);
        out.finish(turn.stopReason, turn.stopSequence);
        return;
      }

      const t = now();
      const ran = turn.held.map((h) => {
        const state = { e: h.id, c: h.input, t };
        return { state, outcome: run(state, new Map()) };
      });
      const clientHasWork = turn.otherToolUse || ran.some((r) => r.outcome.status === "paused");
      // When every script finished inside the gateway, the model is called
      // again and its turn must be closed in the client's copy. The last
      // script's carrier does that ("s") when it is the turn's last block;
      // otherwise a separate marker follows the remaining blocks.
      const lastIsScript = turn.tail.at(-1)?.held !== undefined;

      let n = 0;
      for (const [position, item] of turn.tail.entries()) {
        if (!item.held) {
          out.replay(item.block, item.events);
          continue;
        }
        const { state, outcome } = ran[n++];
        if (outcome.status === "paused") {
          // The client's reply will carry the state back.
          for (const call of outcome.pending) {
            out.emitToolUse(await encodeBlob({ ...state, i: call.index }), call.name, call.args);
          }
        } else {
          const closes = !clientHasWork && lastIsScript && position === turn.tail.length - 1;
          out.emitCarrier(await encodeBlob({ ...state, k: closes ? "s" : "n", r: format(outcome) }));
        }
      }
      if (clientHasWork) {
        out.finish("tool_use");
        return;
      }

      // Every script finished without needing the client (for example a
      // syntax error). Give the model its results and keep going in the same
      // response.
      if (!lastIsScript) out.emitCarrier(await encodeBlob({ e: "", c: {}, t: 0, k: "x" }));
      if (step >= cfg.maxSteps) {
        out.emitText("[code mode: the gateway's internal step limit was reached]");
        out.finish("end_turn");
        return;
      }
      const next = await buildView(
        [...body.messages, { role: "assistant", content: out.blocks }],
        cfg.execName,
        run,
        format,
      );
      upstream = await callModel(next.messages);
      if (!upstream.ok || !upstream.body) {
        const detail = (await upstream.text().catch(() => "")).slice(0, 500);
        out.fail(`Upstream returned ${upstream.status} while continuing a code mode turn. ${detail}`);
        return;
      }
    }
  };

  const report = () => {
    const schemaChars = JSON.stringify(p.wrapped).length;
    const signatureChars = p.wrapped.length ? JSON.stringify(p.tools.find((t) => t.name === cfg.execName)).length : 0;
    console.log(JSON.stringify({
      event: "code_mode",
      model: body.model,
      wrapped_tools: p.wrapped.length,
      wrapped_tool_names: p.wrapped.map((t) => t.name).slice(0, 40),
      other_tools: p.tools.filter((t) => t.name !== cfg.execName).length,
      tool_definition_chars: { original: schemaChars, sent: signatureChars },
      scripts_in_history: view.scripts,
      intermediate_result_chars_withheld: view.withheldChars,
      script_output_chars_sent: view.outputChars,
      model_calls: modelCalls,
      answered_without_model: view.active.length > 0,
    }));
  };

  const extra = first ? responseHeaders(first) : new Headers();
  extra.set("x-code-mode", "on");

  if (body.stream === true) {
    const encoder = new TextEncoder();
    let gone = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const out = new ClientOut((event) => {
          if (!gone) controller.enqueue(encoder.encode(encodeEvent(event)));
        });
        try {
          await drive(out);
        } catch (err) {
          out.fail(`Gateway error: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          report();
          if (!gone) controller.close();
        }
      },
      // The client stopped reading: it disconnected or cancelled the request.
      cancel() {
        gone = true;
        abort.abort();
      },
    });
    // From here on, the client going away shows as the stream being cancelled.
    request.signal.removeEventListener("abort", clientGone);
    extra.set("content-type", "text/event-stream; charset=utf-8");
    extra.set("cache-control", "no-cache");
    return new Response(stream, { status: 200, headers: extra });
  }

  const out = new ClientOut(() => {});
  try {
    await drive(out);
  } catch (err) {
    out.error = { type: "api_error", message: `Gateway error: ${err instanceof Error ? err.message : String(err)}` };
  }
  report();
  extra.set("content-type", "application/json");
  if (out.error) {
    return new Response(JSON.stringify({ type: "error", error: out.error }), { status: 502, headers: extra });
  }
  return new Response(JSON.stringify(out.toMessage()), { status: 200, headers: extra });
}

const TOKEN_HEADER = "x-gateway-token";

/** Compares two strings without the time taken revealing how much of them matched. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  const [x, y] = await Promise.all([digest(a), digest(b)]);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}

export async function handle(request: Request, deps: Deps): Promise<Response> {
  const cfg = loadConfig(deps.env);
  const url = new URL(request.url);

  if (url.pathname === "/__gateway/health") {
    // The upstream URL is left out: this endpoint needs no credentials.
    return Response.json({
      ok: true,
      code_mode: cfg.enabled,
      access_token_required: Boolean(cfg.accessToken),
    });
  }

  // With GATEWAY_TOKEN set, only callers that know it may use the gateway.
  // This is separate from the provider credentials, which are still the
  // caller's own and are checked by the provider.
  if (cfg.accessToken && !(await sameSecret(request.headers.get(TOKEN_HEADER) ?? "", cfg.accessToken))) {
    return Response.json(
      { type: "error", error: { type: "authentication_error", message: `Missing or invalid ${TOKEN_HEADER} header.` } },
      { status: 401 },
    );
  }

  try {
    const counting = url.pathname === "/v1/messages/count_tokens";
    if (cfg.enabled && request.method === "POST" && (url.pathname === "/v1/messages" || counting)) {
      const raw = await request.text();
      let body: any = null;
      try {
        body = JSON.parse(raw);
      } catch {
        // Let the provider report the malformed body.
      }
      const p = body ? plan(body, raw, cfg) : null;
      if (!p) return await forward(request, cfg, deps, raw);
      return counting ? await countTokens(request, body, p, cfg, deps) : await runCodeMode(request, body, p, cfg, deps);
    }
    return await forward(request, cfg, deps);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Response.json({ type: "error", error: { type: "api_error", message: `Gateway error: ${message}` } }, {
      status: 502,
    });
  }
}
