// deno-lint-ignore-file no-explicit-any
// Rebuilds the conversation the model actually had from the one the client
// holds.
//
// The client sees ordinary tool calls (one per script step). The model saw a
// single run_script call and its final result. Every request carries the
// client's version, so this mapping runs on each request and must be a pure,
// deterministic function of the messages: the model's view has to come out
// identical every time, or prompt caching and thinking-block validation break.
import { decodeBlob, type ExecState, isBlob } from "./blob.ts";
import type { Outcome, PendingCall, ToolResult } from "./sandbox.ts";

export type Runner = (state: ExecState, results: Map<number, ToolResult>) => Outcome;
export type Formatter = (outcome: Outcome) => { text: string; isError: boolean };

export interface ActiveExec {
  state: ExecState;
  pending: PendingCall[];
}

export interface View {
  /** The conversation as the model saw it. */
  messages: any[];
  /** Scripts waiting on tool results the client has not been asked for yet. */
  active: ActiveExec[];
  /** Characters of intermediate tool results kept out of the model's context. */
  withheldChars: number;
  /** Characters of script output the model received instead. */
  outputChars: number;
  scripts: number;
  /**
   * Scripts that are over but whose result is not yet recorded in the
   * conversation. The caller records them in its next response, so later
   * requests stop depending on the client still holding every tool result.
   */
  finished: { e: string; t: number; r: { text: string; isError: boolean } }[];
}

interface ExecInfo {
  state: ExecState;
  final?: { text: string; isError: boolean };
  results: Map<number, ToolResult>;
  lastResultMessage: number;
}

function blocksOf(message: any): any[] {
  const content = message?.content;
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  return Array.isArray(content) ? content : [];
}

function resultText(block: any): string {
  const content = block?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts = content.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text);
  if (texts.length === 0 && content.length > 0) return "[non-text tool result omitted]";
  return texts.join("\n");
}

function toToolResult(block: any): ToolResult {
  const text = resultText(block);
  if (block.is_error) return { ok: false, json: text || "Tool call failed" };
  try {
    JSON.parse(text);
    return { ok: true, json: text };
  } catch {
    return { ok: true, json: JSON.stringify(text) };
  }
}

/** Tool results must lead a user message; keeps the relative order otherwise. */
function resultsFirst(blocks: any[]): any[] {
  return [...blocks.filter((b) => b?.type === "tool_result"), ...blocks.filter((b) => b?.type !== "tool_result")];
}

export async function buildView(messages: any[], execName: string, run: Runner, format: Formatter): Promise<View> {
  // Decode every carrier up front so the rest is synchronous.
  const decoded = new Map<string, ExecState | null>();
  for (const message of messages) {
    for (const block of blocksOf(message)) {
      for (const key of [block?.id, block?.tool_use_id, block?.signature]) {
        if (isBlob(key) && !decoded.has(key)) decoded.set(key, await decodeBlob(key));
      }
    }
  }
  const look = (key: unknown): ExecState | null => (typeof key === "string" ? decoded.get(key) ?? null : null);

  const execs = new Map<string, ExecInfo>();
  const execOf = (s: ExecState): ExecInfo => {
    let info = execs.get(s.e);
    if (!info) {
      info = { state: { e: s.e, c: s.c, t: s.t }, results: new Map(), lastResultMessage: -1 };
      execs.set(s.e, info);
    }
    return info;
  };

  // Collect the tool results the client has delivered for each script.
  let withheldChars = 0;
  messages.forEach((message, index) => {
    if (message?.role !== "user") return;
    for (const block of blocksOf(message)) {
      const s = block?.type === "tool_result" ? look(block.tool_use_id) : null;
      if (!s || typeof s.i !== "number") continue;
      const info = execOf(s);
      info.results.set(s.i, toToolResult(block));
      info.lastResultMessage = index;
      withheldChars += resultText(block).length;
    }
  });

  const out: any[] = [];
  const placeholders: { block: any; e: string }[] = [];
  const introduced = new Set<string>();
  let owed: string[] = []; // scripts whose result belongs in the next user message

  const placeholder = (e: string): any => {
    const block = { type: "tool_result", tool_use_id: e, content: "" };
    placeholders.push({ block, e });
    return block;
  };
  const pushUser = (blocks: any[]) => {
    if (blocks.length === 0) return;
    const last = out.at(-1);
    if (last?.role === "user") last.content = resultsFirst([...last.content, ...blocks]);
    else out.push({ role: "user", content: resultsFirst(blocks) });
  };
  const introduce = (s: ExecState, into: any[]) => {
    execOf(s);
    if (introduced.has(s.e)) return;
    introduced.add(s.e);
    into.push({ type: "tool_use", id: s.e, name: execName, input: s.c });
    owed.push(s.e);
  };

  for (const message of messages) {
    if (message?.role === "assistant") {
      let current: any[] = [];
      for (const block of blocksOf(message)) {
        const carrier = block?.type === "thinking" ? look(block.signature) : null;
        const call = block?.type === "tool_use" ? look(block.id) : null;
        if (carrier?.k === "x") {
          // The model was called again at this point, after scripts that
          // finished inside the gateway: close its turn and insert their results.
          out.push({ role: "assistant", content: current });
          current = [];
          pushUser(owed.map(placeholder));
          owed = [];
        } else if (carrier?.k === "f") {
          // A recorded result for a script introduced earlier. It adds
          // nothing to the model's view; if the script's own blocks are gone
          // from the history, there is nothing left to attach it to.
          const info = execs.get(carrier.e);
          if (info && carrier.r) info.final = carrier.r;
        } else if (carrier) {
          introduce(carrier, current);
          if (carrier.r) execOf(carrier).final = carrier.r;
          if (carrier.k === "s") {
            // The script finished inside the gateway and the model was called
            // again: close this model turn and insert the result it was given.
            out.push({ role: "assistant", content: current });
            current = [];
            pushUser(owed.map(placeholder));
            owed = [];
          }
        } else if (call) {
          introduce(call, current);
        } else {
          current.push(block);
        }
      }
      if (current.length > 0) out.push({ role: "assistant", content: current });
    } else if (message?.role === "user") {
      const kept: any[] = [];
      const placed = new Set<string>();
      let orphanCache: unknown = null;
      for (const block of blocksOf(message)) {
        const s = block?.type === "tool_result" ? look(block.tool_use_id) : null;
        if (!s) {
          kept.push(block);
        } else if (owed.includes(s.e) && !placed.has(s.e)) {
          const p = placeholder(s.e);
          if (block.cache_control) p.cache_control = block.cache_control;
          kept.push(p);
          placed.add(s.e);
        } else if (block.cache_control) {
          orphanCache = block.cache_control;
        }
      }
      const unanswered = owed.filter((e) => !placed.has(e)).map(placeholder);
      owed = [];
      pushUser([...unanswered, ...kept]);
      const last = out.at(-1);
      if (orphanCache && last?.role === "user" && last.content.length > 0) {
        const tail = last.content.at(-1);
        if (!tail.cache_control) {
          // Copy instead of mutating: the block may be the client's own. If it
          // is a placeholder, the copy must take its place in the list that is
          // filled in after the replay, or the model would get an empty result.
          const copy = { ...tail, cache_control: orphanCache };
          const entry = placeholders.find((p) => p.block === tail);
          if (entry) entry.block = copy;
          last.content[last.content.length - 1] = copy;
        }
      }
    } else {
      out.push(message);
    }
  }

  // Replay every script with the results delivered so far.
  // A paused script is still live when nothing from the assistant follows the
  // last tool result it received. Clients may append further user or system
  // messages (reminders, an interjection) after the results; those reach the
  // model together with the script's final result.
  const lastAssistant = messages.findLastIndex((m) => m?.role === "assistant");
  const finals = new Map<string, { text: string; isError: boolean }>();
  const active: ActiveExec[] = [];
  const finished: View["finished"] = [];
  for (const [e, info] of execs) {
    if (info.final) {
      finals.set(e, info.final);
      continue;
    }
    const outcome = run(info.state, info.results);
    const final = format(outcome);
    finals.set(e, final);
    if (outcome.status === "paused" && info.lastResultMessage > lastAssistant) {
      active.push({ state: info.state, pending: outcome.pending });
    } else {
      finished.push({ e, t: info.state.t, r: final });
    }
  }

  let outputChars = 0;
  for (const { block, e } of placeholders) {
    const { text, isError } = finals.get(e)!;
    block.content = text;
    if (isError) block.is_error = true;
    outputChars += text.length;
  }

  return { messages: out, active, withheldChars, outputChars, scripts: execs.size, finished };
}
