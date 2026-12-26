// deno-lint-ignore-file no-explicit-any
// QuickJS (WebAssembly) sandbox for model-written scripts.
//
// A run is fully synchronous and deterministic. Tool calls whose results are
// already known resolve immediately; the first calls without a result stay
// pending and are reported back, so the caller can ask the client to run
// them and replay the script later with those results added.
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";

export interface ToolResult {
  ok: boolean;
  /** JSON text of the value when ok, otherwise the error message. */
  json: string;
}

export interface PendingCall {
  index: number;
  name: string;
  args: unknown;
}

export type Outcome =
  | { status: "done"; value: unknown; logs: string[] }
  | { status: "error"; error: string; logs: string[] }
  | { status: "paused"; pending: PendingCall[]; logs: string[] };

export interface RunOptions {
  code: string;
  toolNames: Set<string>;
  results: Map<number, ToolResult>;
  /** Pinned clock value, identical on every replay of the same script. */
  now: number;
  cpuMs: number;
  memoryBytes: number;
  maxCalls: number;
}

let modulePromise: Promise<any> | undefined;

/** Loads the QuickJS WebAssembly module once per isolate. */
export function loadSandbox(): Promise<any> {
  // A failed load is forgotten, so the next request tries again instead of
  // failing for the rest of the isolate's life.
  modulePromise ??= newQuickJSWASMModuleFromVariant(variant as any).catch((err: unknown) => {
    modulePromise = undefined;
    throw err;
  });
  return modulePromise;
}

const PRELUDE = `
(() => {
  const host = globalThis.__hostCall;
  const log = globalThis.__hostLog;
  delete globalThis.__hostCall;
  delete globalThis.__hostLog;
  const call = (name, args) => {
    // A tool call's input must be a JSON object. Reject anything else here,
    // so the model reads a clear error instead of the client receiving a
    // malformed tool call.
    if (args === undefined) args = {};
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
      const got = args === null ? "null" : Array.isArray(args) ? "an array" : "a " + typeof args;
      return Promise.reject(new TypeError(
        "tools." + String(name) + " takes one object argument, like tools." + String(name) + "({ id: 1 }); got " + got,
      ));
    }
    let json;
    try { json = JSON.stringify(args); }
    catch (err) { return Promise.reject(new TypeError("Arguments of tools." + String(name) + " are not JSON-serialisable: " + String(err && err.message || err))); }
    return host(String(name), json).then(
      (text) => JSON.parse(text),
      (message) => { throw new Error(String(message)); },
    );
  };
  globalThis.tools = new Proxy({}, {
    get: (_target, name) => typeof name === "string" ? (args) => call(name, args) : undefined,
  });
  let seed = (__NOW__ % 4294967296) >>> 0;
  Math.random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const RealDate = Date;
  // A function, not a subclass, so that Date() without "new" keeps working.
  function PinnedDate(...args) {
    if (!new.target) return new RealDate(__NOW__).toString();
    return args.length === 0 ? new RealDate(__NOW__) : new RealDate(...args);
  }
  PinnedDate.prototype = RealDate.prototype;
  PinnedDate.now = () => __NOW__;
  PinnedDate.parse = RealDate.parse;
  PinnedDate.UTC = RealDate.UTC;
  globalThis.Date = PinnedDate;
  const show = (v) => typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })();
  const print = (...args) => log(args.map(show).join(" "));
  globalThis.console = { log: print, info: print, warn: print, error: print, debug: print };
  globalThis.__state = '{"status":"pending"}';
})();
`;

function wrapMain(code: string): string {
  return `(async () => {\n${code}\n})().then(
  (value) => {
    if (typeof value === "function" || typeof value === "symbol") {
      globalThis.__state = JSON.stringify({ status: "error", error: "The script returned a " + typeof value + ", not a value. Call the function and await its result before returning." });
      return;
    }
    try { globalThis.__state = JSON.stringify({ status: "done", value: value === undefined ? null : value }); }
    catch (err) { globalThis.__state = JSON.stringify({ status: "error", error: "Return value is not JSON-serialisable: " + String(err && err.message || err) }); }
  },
  (err) => { globalThis.__state = JSON.stringify({ status: "error", error: String(err && err.stack ? err.message + "\\n" + err.stack : err && err.message || err) }); },
);`;
}

function describeGuestError(dumped: any): string {
  if (dumped && typeof dumped === "object") {
    const head = [dumped.name, dumped.message].filter(Boolean).join(": ");
    return dumped.stack ? `${head}\n${String(dumped.stack).trimEnd()}` : head || JSON.stringify(dumped);
  }
  return String(dumped);
}

export function runScript(QuickJS: any, opts: RunOptions): Outcome {
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(opts.memoryBytes);
  const deadline = Date.now() + opts.cpuMs;
  // Set when the script breaks a limit it must not be able to work around.
  // The error thrown into the script can be caught there, so the run is also
  // stopped from outside and reported as failed whatever the script returns.
  let fatal: string | null = null;
  runtime.setInterruptHandler(() => fatal !== null || Date.now() > deadline);
  const vm = runtime.newContext();

  const logs: string[] = [];
  const pending: PendingCall[] = [];
  const deferreds: any[] = [];
  let calls = 0;

  const finish = (result: Outcome): Outcome => {
    const outcome: Outcome = fatal === null ? result : { status: "error", error: fatal, logs: result.logs };
    for (const d of deferreds) {
      try {
        if (d.alive) d.dispose();
      } catch { /* already released */ }
    }
    try {
      vm.dispose();
      runtime.dispose();
    } catch { /* a leaked guest handle must not fail the request */ }
    return outcome;
  };

  try {
    const hostCall = vm.newFunction("__hostCall", (nameHandle: any, argsHandle: any) => {
      const name = vm.getString(nameHandle);
      const argsJson = vm.getString(argsHandle);
      const index = calls++;
      if (calls > opts.maxCalls) {
        fatal = `Script exceeded the limit of ${opts.maxCalls} tool calls`;
        throw new Error(fatal);
      }
      const known = opts.results.get(index);
      if (!known && !opts.toolNames.has(name)) {
        throw new Error(`Unknown tool "${name}". Available: ${[...opts.toolNames].join(", ")}`);
      }
      const deferred = vm.newPromise();
      deferreds.push(deferred);
      if (known) {
        const handle = vm.newString(known.json);
        if (known.ok) deferred.resolve(handle);
        else deferred.reject(handle);
        handle.dispose();
      } else {
        pending.push({ index, name, args: JSON.parse(argsJson) });
      }
      return deferred.handle;
    });
    vm.setProp(vm.global, "__hostCall", hostCall);
    hostCall.dispose();

    const hostLog = vm.newFunction("__hostLog", (textHandle: any) => {
      if (logs.length < 200) logs.push(vm.getString(textHandle));
    });
    vm.setProp(vm.global, "__hostLog", hostLog);
    hostLog.dispose();

    const prelude = vm.evalCode(PRELUDE.replaceAll("__NOW__", String(Math.trunc(opts.now))));
    if (prelude.error) {
      const error = describeGuestError(vm.dump(prelude.error));
      prelude.error.dispose();
      return finish({ status: "error", error: `Sandbox setup failed: ${error}`, logs });
    }
    prelude.value.dispose();

    const main = vm.evalCode(wrapMain(opts.code), "script.js");
    if (main.error) {
      const error = describeGuestError(vm.dump(main.error));
      main.error.dispose();
      return finish({ status: "error", error, logs });
    }
    main.value.dispose();

    // Drain the job queue: every known result is already resolved, so the
    // script runs until it finishes or blocks on a call we cannot answer.
    for (;;) {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        const error = describeGuestError(vm.dump(jobs.error));
        jobs.error.dispose();
        return finish({ status: "error", error, logs });
      }
      if (!jobs.value) break;
    }

    const stateHandle = vm.unwrapResult(vm.evalCode("globalThis.__state"));
    const state = JSON.parse(vm.getString(stateHandle));
    stateHandle.dispose();

    if (state.status === "done") return finish({ status: "done", value: state.value, logs });
    if (state.status === "error") return finish({ status: "error", error: state.error, logs });
    if (pending.length > 0) return finish({ status: "paused", pending, logs });
    return finish({
      status: "error",
      error: "Script did not finish: it is waiting on a promise that never resolves.",
      logs,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return finish({ status: "error", error: message, logs });
  }
}

/** Renders a finished run as the tool result the model will read. */
export function formatOutcome(outcome: Outcome, maxChars: number): { text: string; isError: boolean } {
  let text: string;
  let isError = false;
  if (outcome.status === "done") {
    // JSON.stringify gives undefined, not a string, for a missing value.
    text = typeof outcome.value === "string" ? outcome.value : JSON.stringify(outcome.value) ?? "null";
  } else if (outcome.status === "error") {
    text = `Script failed: ${outcome.error}`;
    isError = true;
  } else {
    text = "Script was interrupted before it finished: a tool call did not return.";
    isError = true;
  }
  if (outcome.logs.length > 0) text += `\n[console]\n${outcome.logs.join("\n")}`;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n[output truncated: ${text.length} characters in total; return a smaller value]`;
  }
  return { text, isError };
}
