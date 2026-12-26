// deno-lint-ignore-file no-explicit-any
// Benchmark: the same Claude Code tasks through the gateway, first with code
// mode off (plain pass-through), then with it on, comparing real token usage.
//
//   mise run bench
//
//   mise run bench -- shop-tickets shop-big-orders   only these tasks
//   mise run bench -- --list                         show tasks and expected results, run nothing
//
// Usage is read from the provider's own responses at the gateway's upstream
// boundary, so both modes are measured the same way. Claude Code runs
// headless (`claude -p`) and uses whatever login it already has.
//
// Every task asks for its answer as a final `RESULT: <JSON>` line. That value
// is checked against the right answer, computed here, and the answers with
// code mode off and on must be identical. The benchmark exits with an error
// if either check fails.
//
// tinybench drives the runs: each task and mode is one benchmark, executed
// exactly BENCH_RUNS times with no warm-up, because every run is a paid
// Claude Code session.
//
// Settings (environment variables):
//   BENCH_RUNS     runs per task and mode (default 1)
//   BENCH_MODEL    model passed to claude (default: Claude Code's own default)
//   BENCH_TASKS    comma-separated task ids to run (default: all; task ids given as arguments win)
//   BENCH_PATTERN  tools that code mode wraps (default: Read, Bash and the shop MCP tools)
//   BENCH_TIMEOUT  seconds allowed per run (default 600)
//   BENCH_MODES    "off", "on" or "off,on" (default: both)
//   BENCH_DEBUG    set to 1 to print every script the model writes and its result
//   BENCH_GATEWAY_URL    measure a deployed gateway instead of the local code: code mode "on" then goes
//                        through this URL, with the wrapping settings deployed there (BENCH_PATTERN is ignored)
//   BENCH_GATEWAY_TOKEN  the deployed gateway's GATEWAY_TOKEN, when it has one
import { Bench } from "tinybench";
import { sseEvents } from "../src/anthropic/sse.ts";
import { canonical, extractResult, RESULT_MARKER } from "./answers.ts";
import { CUSTOMER_IDS, orders, tickets } from "./shop-data.ts";
import { handle } from "../src/proxy.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const RUNS = Number(Deno.env.get("BENCH_RUNS") ?? 1);
const MODEL = Deno.env.get("BENCH_MODEL");
const PATTERN = Deno.env.get("BENCH_PATTERN") ?? "^(Read|Bash|mcp__shop__.*)$";
const MODES = (Deno.env.get("BENCH_MODES") ?? "off,on").split(",").filter((m): m is "off" | "on" =>
  m === "off" || m === "on"
);
const REMOTE = Deno.env.get("BENCH_GATEWAY_URL")?.replace(/\/+$/, "");
const REMOTE_TOKEN = Deno.env.get("BENCH_GATEWAY_TOKEN");
const TIMEOUT_MS = Number(Deno.env.get("BENCH_TIMEOUT") ?? 600) * 1000;

// Claude Code is limited to these two built-in tools so both modes have the
// same tool set, and to read-only shell commands so no run can change files.
const TOOLS = ["Bash", "Read"];
const ALLOWED = [
  "Read",
  ...[
    "find",
    "ls",
    "wc",
    "grep",
    "rg",
    "cat",
    "head",
    "tail",
    "sort",
    "uniq",
    "awk",
    "sed -n",
    "cut",
    "tr",
    "xargs wc",
    "echo",
  ]
    .map((c) => `Bash(${c}:*)`),
];

interface Task {
  id: string;
  /** "code": built-in Bash and Read on this repository. "shop": only the verbose MCP tools. */
  kind: "code" | "shop";
  prompt: string;
  /** Describes the JSON value the answer must end with. */
  format: string;
  /** The right answer, computed by the benchmark itself. */
  expected: unknown;
  /** Removes differences that do not matter (order of a set, "./" prefixes, "7" for 7). */
  normalise: (value: any) => unknown;
}

const path = (p: unknown) => String(p).replace(/^\.\//, "");

/** Tasks over this repository's source, with the right answers read from the files. */
async function codeTasks(): Promise<Task[]> {
  const files: { file: string; text: string }[] = [];
  const walk = async (dir: string) => {
    for await (const entry of Deno.readDir(`${ROOT}${dir}`)) {
      if (entry.isDirectory) await walk(`${dir}/${entry.name}`);
      else if (entry.name.endsWith(".ts")) {
        files.push({ file: `${dir}/${entry.name}`, text: await Deno.readTextFile(`${ROOT}${dir}/${entry.name}`) });
      }
    }
  };
  await walk("src");
  files.sort((a, b) => a.file.localeCompare(b.file));

  const byLines = files.map((f) => ({ file: f.file, lines: f.text.split("\n").length - 1 })).sort((a, b) =>
    b.lines - a.lines
  );
  if (byLines[2].lines === byLines[3]?.lines) throw new Error("the third and fourth largest files have equal length");

  const variables = [
    // Every name passed to env(...) or to the int(...) helper around it.
    ...new Set(files.flatMap((f) => [...f.text.matchAll(/\b(?:env|int)\(\s*"([A-Z][A-Z0-9_]*)"/g)].map((m) => m[1]))),
  ].sort();

  const exported = Object.fromEntries(
    files.map((f) => [f.file, [...f.text.matchAll(/^export (?:async )?function\*? (\w+)/gm)].map((m) => m[1]).sort()]),
  );

  return [
    {
      id: "largest-files",
      kind: "code",
      prompt:
        "Count the lines in every TypeScript file under src/ and tell me the three largest files with their line counts. Do not modify anything.",
      format:
        'an object like {"files":[{"file":"src/example.ts","lines":123}]} holding exactly the three largest files, largest first, with paths relative to the repository root and line counts as `wc -l` reports them.',
      expected: { files: byLines.slice(0, 3) },
      normalise: (v) => ({ files: v.files.map((f: any) => ({ file: path(f.file), lines: Number(f.lines) })) }),
    },
    {
      id: "env-vars",
      kind: "code",
      prompt:
        "Read the TypeScript files under src/ and list every environment variable the gateway reads, with its default value. Do not modify anything.",
      format: 'an object like {"variables":["NAME_A","NAME_B"]} holding only the variable names.',
      expected: { variables },
      normalise: (v) => ({ variables: [...new Set(v.variables.map(String))].sort() }),
    },
    {
      id: "exports",
      kind: "code",
      prompt:
        "Read every TypeScript file under src/ and give me a table of each file with the names of the functions it exports. Do not modify anything.",
      format:
        'an object with one key per TypeScript file under src/ (path relative to the repository root, like "src/main.ts") whose value is the array of names of the functions that file exports with `export function`, `export async function` or `export async function*`. Use an empty array for a file that exports none. Leave out exported types, interfaces and constants.',
      expected: exported,
      normalise: (v) =>
        Object.fromEntries(Object.entries(v).map(([k, names]) => [path(k), (names as unknown[]).map(String).sort()])),
    },
  ];
}

/** Tasks over the MCP server's data, with the right answers computed here. */
function shopTasks(): Task[] {
  const big = orders(7).filter((o) => o.status === "open" && o.total > 200);
  const bigSum = big.reduce((a, o) => a + o.total, 0);

  const closedTotals = [1, 2, 3, 4, 5, 6].map((id) => ({
    id,
    total: orders(id).filter((o) => o.status === "closed").reduce((a, o) => a + o.total, 0),
  })).sort((a, b) => b.total - a.total);
  if (closedTotals[0].total === closedTotals[1].total) throw new Error("benchmark data has a tie; adjust shop-data.ts");

  const unresolved = tickets(7).filter((t) => t.state === "unresolved").sort((a, b) =>
    a.opened_on.localeCompare(b.opened_on)
  );

  const perProduct = new Map<string, number>();
  for (const id of CUSTOMER_IDS.slice(0, 8)) {
    for (const o of orders(id)) {
      if (o.status === "open") perProduct.set(o.product, (perProduct.get(o.product) ?? 0) + o.quantity);
    }
  }
  const ranked = [...perProduct.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] === ranked[1][1]) throw new Error("benchmark data has a tie; adjust shop-data.ts");

  return [
    {
      id: "shop-big-orders",
      kind: "shop",
      prompt:
        "Using the shop tools: for customer 7, how many open orders have a total above 200, and what is their combined total in EUR?",
      format: 'an object like {"count":0,"total":0} with both values as plain numbers.',
      expected: { count: big.length, total: bigSum },
      normalise: (v) => ({ count: Number(v.count), total: Number(v.total) }),
    },
    {
      id: "shop-best-customer",
      kind: "shop",
      prompt:
        "Using the shop tools: among customers 1 to 6, which customer has the highest combined total of closed orders, and what is that total in EUR?",
      format: 'an object like {"customer_id":0,"total":0} with both values as plain numbers.',
      expected: { customer_id: closedTotals[0].id, total: closedTotals[0].total },
      normalise: (v) => ({ customer_id: Number(v.customer_id), total: Number(v.total) }),
    },
    {
      id: "shop-tickets",
      kind: "shop",
      prompt:
        "Using the shop tools: how many unresolved support tickets does customer 7 have, and what is the ticket_id of the one opened earliest?",
      format: 'an object like {"count":0,"ticket_id":"..."}.',
      expected: { count: unresolved.length, ticket_id: unresolved[0].ticket_id },
      normalise: (v) => ({ count: Number(v.count), ticket_id: String(v.ticket_id) }),
    },
    {
      id: "shop-top-product",
      kind: "shop",
      prompt:
        "Using the shop tools: across the open orders of customers 1 to 8, which product has the highest total quantity ordered, and what is that quantity?",
      format: 'an object like {"product":"...","quantity":0}.',
      expected: { product: ranked[0][0], quantity: ranked[0][1] },
      normalise: (v) => ({ product: String(v.product).toLowerCase(), quantity: Number(v.quantity) }),
    },
  ];
}

const TASKS: Task[] = [...await codeTasks(), ...shopTasks()];

/** The run's answer in comparable form, or null when it is missing or malformed. */
function readResult(task: Task, answer: string): string | null {
  try {
    const value = extractResult(answer);
    return value === undefined ? null : canonical(task.normalise(value));
  } catch {
    return null;
  }
}

const MCP_CONFIG = JSON.stringify({
  mcpServers: {
    shop: { command: Deno.execPath(), args: ["run", "--no-prompt", `${ROOT}bench/mcp-shop.ts`] },
  },
});

interface Usage {
  calls: number;
  input: number; // uncached input tokens
  cacheWrite: number;
  cacheRead: number;
  output: number;
}
const zero = (): Usage => ({ calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
const totalIn = (u: Usage) => u.input + u.cacheWrite + u.cacheRead;

interface Gateway {
  port: number;
  byModel: Map<string, Usage>;
  clientRequests: number;
  withheldChars: number;
  scripts: number;
  settle(): Promise<void>;
  reset(): void;
  stop(): Promise<void>;
}

// The proxy logs one JSON line per code-mode request; keep those out of the
// benchmark's own output and read the script statistics from them instead.
const print = console.log.bind(console);
let onGatewayLog: ((entry: any) => void) | null = null;
console.log = (...args: unknown[]) => {
  if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith('{"event":"code_mode"')) {
    try {
      onGatewayLog?.(JSON.parse(args[0]));
    } catch { /* not ours */ }
    return;
  }
  if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith('{"event":"code_mode_script"')) {
    if (Deno.env.get("BENCH_DEBUG")) print(args[0]);
    return;
  }
  print(...args);
};

function startGateway(env: Record<string, string>, upstreamHeaders: Record<string, string> = {}): Gateway {
  const pendingReads: Promise<void>[] = [];
  const gw: Gateway = {
    port: 0,
    byModel: new Map(),
    clientRequests: 0,
    withheldChars: 0,
    scripts: 0,
    settle: async () => {
      await Promise.allSettled(pendingReads.splice(0));
    },
    reset: () => {
      gw.byModel = new Map();
      gw.clientRequests = 0;
      gw.withheldChars = 0;
      gw.scripts = 0;
    },
    stop: () => server.shutdown(),
  };

  const record = (model: string, usage: any) => {
    if (!usage) return;
    const u = gw.byModel.get(model) ?? zero();
    u.calls++;
    u.input += usage.input_tokens ?? 0;
    u.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    u.cacheRead += usage.cache_read_input_tokens ?? 0;
    u.output += usage.output_tokens ?? 0;
    gw.byModel.set(model, u);
  };

  const readUsage = async (body: ReadableStream<Uint8Array>, contentType: string, model: string) => {
    if (contentType.includes("text/event-stream")) {
      let usage: any = null;
      for await (const ev of sseEvents(body)) {
        if (ev.type === "message_start") usage = { ...ev.message?.usage };
        else if (ev.type === "message_delta" && ev.usage) usage = { ...usage, ...ev.usage };
      }
      record(model, usage);
    } else {
      const json = await new Response(body).json().catch(() => null);
      record(model, json?.usage);
    }
  };

  const meteredFetch = (async (input: any, init?: any) => {
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(upstreamHeaders)) headers.set(name, value);
    const response = await fetch(input, { ...init, headers });
    const path = new URL(String(input)).pathname;
    if (init?.method !== "POST" || path !== "/v1/messages" || !response.ok || !response.body) return response;
    let model = "unknown";
    try {
      const text = typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body);
      model = JSON.parse(text).model ?? model;
    } catch { /* keep "unknown" */ }
    const [forClient, forMeter] = response.body.tee();
    pendingReads.push(readUsage(forMeter, response.headers.get("content-type") ?? "", model).catch(() => {}));
    return new Response(forClient, { status: response.status, headers: response.headers });
  }) as typeof fetch;

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, (request) => {
    if (request.method === "POST" && new URL(request.url).pathname === "/v1/messages") gw.clientRequests++;
    return handle(request, { env: (key) => env[key], fetch: meteredFetch });
  });
  gw.port = (server.addr as Deno.NetAddr).port;
  return gw;
}

interface RunResult {
  task: string;
  mode: "off" | "on";
  /** True when the answer matches the one the benchmark computed. */
  ok: boolean;
  /** The answer in comparable form; null when the run gave none. */
  result: string | null;
  error?: string;
  seconds: number;
  clientRequests: number;
  main: Usage; // the model doing the task
  withheldChars: number;
  scripts: number;
  costUsd: number | null;
  answer: string;
}

async function runClaude(task: Task, mode: "off" | "on", gw: Gateway): Promise<RunResult> {
  gw.reset();
  onGatewayLog = (entry) => {
    gw.withheldChars = Math.max(gw.withheldChars, entry.intermediate_result_chars_withheld ?? 0);
    gw.scripts = Math.max(gw.scripts, entry.scripts_in_history ?? 0);
  };

  // A clean child environment: this must behave like a fresh terminal even
  // when the benchmark itself is started from inside a Claude Code session.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Deno.env.toObject())) {
    // The gateway token stays out too: the session has a shell and no use for it.
    if (!key.startsWith("CLAUDE") && key !== "ANTHROPIC_BASE_URL" && key !== "BENCH_GATEWAY_TOKEN") env[key] = value;
  }
  env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${gw.port}`;

  const args = ["-p", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config"];
  if (task.kind === "shop") {
    // No built-in tools at all: the task can only be done with the MCP tools.
    args.push("--mcp-config", MCP_CONFIG, "--tools", "", "--allowedTools", "mcp__shop");
  } else {
    args.push("--tools", TOOLS.join(","), "--allowedTools", ...ALLOWED);
  }
  if (MODEL) args.push("--model", MODEL);

  const started = performance.now();
  const child = new Deno.Command("claude", {
    args,
    cwd: ROOT,
    env,
    clearEnv: true,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  const prompt = `${task.prompt}\n\nEnd your reply with one final line of the form\n${RESULT_MARKER} <JSON>\n` +
    `where <JSON> is ${task.format} Write the JSON on that single line and put nothing after it.`;
  await writer.write(new TextEncoder().encode(prompt));
  await writer.close();
  const kill = (signal: Deno.Signal) => {
    try {
      child.kill(signal);
    } catch { /* already gone */ }
  };
  // Ask first, then insist: a hung session must not block the benchmark.
  let force: number | undefined;
  const timer = setTimeout(() => {
    kill("SIGTERM");
    force = setTimeout(() => kill("SIGKILL"), 5000);
  }, TIMEOUT_MS);
  const { code, stdout, stderr } = await child.output();
  clearTimeout(timer);
  clearTimeout(force);
  const seconds = (performance.now() - started) / 1000;
  await gw.settle();
  onGatewayLog = null;

  let parsed: any = null;
  try {
    parsed = JSON.parse(new TextDecoder().decode(stdout));
  } catch { /* reported below */ }
  const answer = String(parsed?.result ?? "");
  let error: string | undefined;
  if (code !== 0 || !parsed) {
    error = `claude exited with code ${code}: ${new TextDecoder().decode(stderr).trim().slice(-400) || "no output"}`;
  } else if (parsed.is_error) {
    error = `claude reported an error: ${answer.slice(0, 400)}`;
  }

  // The task model is the one asked for, when its name can be matched;
  // otherwise the one that produced the most output. Claude Code also makes
  // small background calls on another model.
  const models = [...gw.byModel.entries()].sort((a, b) => b[1].output - a[1].output);
  const main = (MODEL ? models.find(([name]) => name.includes(MODEL)) : undefined)?.[1] ?? models[0]?.[1] ?? zero();

  const result = error ? null : readResult(task, answer);
  return {
    task: task.id,
    mode,
    ok: result !== null && result === canonical(task.expected),
    result,
    error,
    seconds,
    clientRequests: gw.clientRequests,
    main,
    withheldChars: gw.withheldChars,
    scripts: gw.scripts,
    costUsd: typeof parsed?.total_cost_usd === "number" ? parsed.total_cost_usd : null,
    answer,
  };
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
const change = (
  off: number,
  on: number,
) => (off === 0 ? "n/a" : `${on >= off ? "+" : ""}${(((on - off) / off) * 100).toFixed(0)}%`);

function table(rows: string[][]) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const [n, row] of rows.entries()) {
    print(row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join("  "));
    if (n === 0) print(widths.map((w) => "-".repeat(w)).join("  "));
  }
}

// ---------------------------------------------------------------------------

const named = Deno.args.filter((arg) => !arg.startsWith("--"));
const wanted = named.length > 0 ? named : Deno.env.get("BENCH_TASKS")?.split(",").map((s) => s.trim());
const tasks = wanted ? TASKS.filter((t) => wanted.includes(t.id)) : TASKS;
if (tasks.length === 0) {
  print(`No matching tasks. Available: ${TASKS.map((t) => t.id).join(", ")}`);
  Deno.exit(1);
}
if (Deno.args.includes("--list")) {
  for (const task of tasks) print(`${task.id}\n  ${task.prompt}\n  expected: ${canonical(task.expected)}`);
  Deno.exit(0);
}

if (REMOTE) {
  // Checked before any paid session starts: a deployed gateway with code mode
  // off would silently produce a comparison of pass-through with pass-through.
  const health = await fetch(`${REMOTE}/__gateway/health`).then((r) => r.json()).catch(() => null);
  const problem = !health?.ok
    ? "its health endpoint did not answer"
    : !health.code_mode
    ? "code mode is off there"
    : health.access_token_required && !REMOTE_TOKEN
    ? "it requires a token; set BENCH_GATEWAY_TOKEN"
    : null;
  if (problem) {
    print(`Cannot benchmark ${REMOTE}: ${problem}.`);
    Deno.exit(1);
  }
}

const gateways = {
  off: startGateway({ CODE_MODE: "off" }),
  // For a deployed gateway the local one is a plain pass-through in front of
  // it, so usage is still read here, from the totals the deployed gateway
  // reports to its client. Its scripts and logs are not visible from here.
  on: REMOTE
    ? startGateway(
      { CODE_MODE: "off", UPSTREAM_URL: REMOTE },
      REMOTE_TOKEN ? { "x-gateway-token": REMOTE_TOKEN } : {},
    )
    : startGateway({
      CODE_MODE: "on",
      CODE_MODE_TOOL_PATTERN: PATTERN,
      CODE_MODE_DEBUG: Deno.env.get("BENCH_DEBUG") ? "1" : "0",
    }),
};
print(
  `tasks=${tasks.map((t) => t.id).join(",")} runs=${RUNS} model=${MODEL ?? "(claude default)"} ` +
    (REMOTE ? `gateway=${REMOTE}` : `wrap=${PATTERN}`),
);

// One benchmark per task and mode. `time: 0` with a fixed iteration count and
// no warm-up means exactly RUNS sessions each; runs are sequential because
// each gateway meters one session at a time.
const bench = new Bench({ name: "code mode", iterations: RUNS, time: 0, warmup: false, throws: false });
const results: RunResult[] = [];
for (const task of tasks) {
  for (const mode of MODES) {
    let run = 0;
    bench.add(`${task.id} [code mode ${mode}]`, async () => {
      run++;
      const r = await runClaude(task, mode, gateways[mode]);
      results.push(r);
      print(
        `${task.id} run ${run} code-mode ${mode.padEnd(3)}: ${r.ok ? "ok  " : "FAIL"} ` +
          `${r.seconds.toFixed(0)}s, ${r.main.calls} model calls, in ${fmt(totalIn(r.main))} / out ${
            fmt(r.main.output)
          }` +
          (mode === "on" && !REMOTE ? `, ${r.scripts} scripts` : "") +
          (r.error ? `\n    ${r.error}` : "") +
          (r.ok ? "" : `\n    expected ${canonical(task.expected)}\n    got      ${r.result ?? "no RESULT line"}`),
      );
    });
  }
}
try {
  await bench.run();
} finally {
  await gateways.off.stop();
  await gateways.on.stop();
}

const failures: string[] = [];
const metrics: [string, (r: RunResult) => number][] = [
  ["input, uncached", (r) => r.main.input],
  ["input, cache write", (r) => r.main.cacheWrite],
  ["input, cache read", (r) => r.main.cacheRead],
  ["input, total", (r) => totalIn(r.main)],
  ["output", (r) => r.main.output],
  ["model calls", (r) => r.main.calls],
  ["client requests", (r) => r.clientRequests],
  ["seconds", (r) => r.seconds],
];

for (const task of tasks) {
  const off = results.filter((r) => r.task === task.id && r.mode === "off");
  const on = results.filter((r) => r.task === task.id && r.mode === "on");
  print(`\n${task.id}  (median of ${RUNS} run${RUNS === 1 ? "" : "s"})`);
  const rows = [["tokens (task model)", "code mode off", "code mode on", "change"]];
  for (const [name, pick] of metrics) {
    const a = median(off.map(pick));
    const b = median(on.map(pick));
    rows.push([name, fmt(a), fmt(b), change(a, b)]);
  }
  table(rows);
  const costs = (rs: RunResult[]) => rs.map((r) => r.costUsd).filter((c): c is number => c !== null);
  if (costs(off).length && costs(on).length) {
    const a = median(costs(off));
    const b = median(costs(on));
    print(`cost reported by Claude Code: $${a.toFixed(4)} -> $${b.toFixed(4)} (${change(a, b)})`);
  }
  if (!REMOTE) print(`tool output withheld from the model: ${fmt(median(on.map((r) => r.withheldChars)))} characters`);

  const correct = (rs: RunResult[]) => `${rs.filter((r) => r.ok).length}/${rs.length} correct`;
  let verdict = `answers: off ${correct(off)}, on ${correct(on)}`;
  if (off.length && on.length) {
    const distinct = new Set([...off, ...on].map((r) => r.result));
    const same = distinct.size === 1 && !distinct.has(null);
    verdict += `; off and on identical: ${same ? "yes" : "NO"}`;
    if (!same) failures.push(`${task.id}: the answers with code mode off and on differ`);
  }
  for (const r of [...off, ...on]) {
    if (!r.ok) failures.push(`${task.id}: wrong or missing answer with code mode ${r.mode}`);
  }
  print(verdict);
}

const outDir = `${ROOT}bench/results`;
await Deno.mkdir(outDir, { recursive: true });
const file = `${outDir}/${new Date().toISOString().replaceAll(":", "-").slice(0, 19)}.json`;
await Deno.writeTextFile(
  file,
  JSON.stringify(
    { model: MODEL ?? null, pattern: REMOTE ? null : PATTERN, gateway: REMOTE ?? null, runs: RUNS, results },
    null,
    2,
  ),
);
print(`\nFull results, including each answer: ${file}`);

if (failures.length > 0) {
  print(`\nVALIDATION FAILED\n${[...new Set(failures)].map((f) => `  ${f}`).join("\n")}`);
  Deno.exit(1);
}
print("\nValidation passed: every answer is correct and identical with code mode off and on.");
