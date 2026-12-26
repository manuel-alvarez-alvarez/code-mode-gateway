# Code Mode Gateway

A transparent proxy for the Anthropic Messages API that adds "code mode" to any agent. It runs as a single script on a Deno-based edge runtime, with no database and no stored credentials.

With code mode, the model stops making tool calls one at a time. It writes one short script that calls the tools, filters and aggregates their results, and returns only the answer. Large intermediate results never enter the model's context.

The agent needs no changes beyond its base URL. It still sees and runs ordinary tool calls, with its own tools, credentials and permission prompts.

## Status

This is a prototype.

- **Tested locally:** end-to-end tests against a simulated model, and real Claude Code sessions through a local gateway on Sonnet and Fable 5.2.
- **Not yet tested:** a deployment on the edge platform (only capability probes have run there), the GitHub deploy workflow, and any client other than Claude Code.
- **Anthropic format only.** OpenAI-style requests pass through untouched.

## How it works

```
agent ──▶ gateway ──▶ Anthropic API
  ▲          │
  └──────────┘  tool calls the script needs, one batch at a time
```

For a `POST /v1/messages` request that carries tools:

1. **The tool list is rewritten.** Tools matching `CODE_MODE_TOOL_PATTERN` are replaced by one tool, `run_script`, whose description lists them as short TypeScript signatures instead of JSON schemas.
2. **The model writes a script** and calls `run_script`. The gateway holds that call back from the client.
3. **The script runs in a sandbox** (QuickJS compiled to WebAssembly) inside the gateway, with no network, filesystem or clock.
4. **When the script calls a tool, it pauses.** The gateway answers the client with an ordinary tool call, without involving the model.
5. **The client runs the tool** and sends the result in its next request. The gateway feeds it to the script, which continues to the next call or to the end.
6. **The model receives only the script's return value.**

`POST /v1/messages/count_tokens` gets the same rewriting, so a client's token estimates match what the model will actually receive.

Every other request and path is forwarded unchanged, including the client's own API key or login token.

### No server-side state

Edge instances share no memory, so the gateway stores nothing between requests:

- **Script state rides in the conversation.** The script and its position are packed into the tool-call IDs the client echoes back. A script that finishes without needing the client is carried in the signature of an empty thinking block.
- **Running scripts are replayed.** On each request the script re-runs from the start; tool calls whose results are in the conversation return immediately, and the first call without a result is where it pauses.
- **Finished scripts are recorded.** When a script ends, its result is stored in an empty thinking block at the start of the model's next reply. Later requests use that record instead of re-running the script, so the past stays the same even if the client clears or drops old tool results.
- **Replays are deterministic.** `Math.random` is seeded and `Date` is pinned to the time of the first run, so every replay takes the same path.

The gateway rebuilds the conversation the model actually saw (one `run_script` call and one result) from the client's version on every request. That reconstruction is identical each time, which keeps prompt caching and thinking-block validation intact.

## Benchmark

`mise run bench` runs Claude Code headless through the gateway, with code mode off and then on, and reads token usage from Anthropic's own responses.

Each task asks for its answer as a final `RESULT: <JSON>` line. The benchmark checks that value against the right answer, which it computes itself, and requires the answers with code mode off and on to be identical. It exits with an error if either check fails, so a token saving never hides a wrong answer.

The runs are driven by [tinybench](https://github.com/tinylibs/tinybench): each task and mode is one benchmark, run exactly `BENCH_RUNS` times with no warm-up.

```sh
mise run bench                                    # every task, both modes
mise run bench -- shop-tickets shop-big-orders    # only these tasks
mise run bench -- --list                          # show tasks and expected answers; runs nothing
BENCH_MODES=on mise run bench -- shop-tickets     # one task, one mode
BENCH_GATEWAY_URL=https://… mise run bench        # code mode on goes through a deployed gateway
```

Results on Sonnet, as the **median of three runs** per task and mode (42 Claude Code sessions). Every answer was correct, and identical with code mode off and on. "Input" is all input tokens, cached and uncached.

Tasks over an MCP server with verbose JSON results (about 43,000 characters per `list_orders` call):

| Task | Input tokens | Output tokens | Seconds | Cost reported by Claude Code |
|---|---|---|---|---|
| Big open orders for one customer | 32,007 → 16,211 (−49%) | 522 → 243 (−53%) | 6 → 4 | $0.0087 → $0.0059 (−33%) |
| Best of six customers by closed orders | 116,909 → 17,020 (−85%) | 3,312 → 303 (−91%) | 21 → 4 | $0.0449 → $0.0097 (−78%) |
| Unresolved tickets for one customer | 26,909 → 16,035 (−40%) | 220 → 265 (+20%) | 4 → 4 | $0.0049 → $0.0043 (−13%) |
| Top product across eight customers | 150,831 → 24,833 (−84%) | 4,224 → 476 (−89%) | 25 → 6 | $0.0573 → $0.0105 (−82%) |

Tasks over this repository using `Bash` and `Read`:

| Task | Input tokens | Output tokens | Seconds | Cost reported by Claude Code |
|---|---|---|---|---|
| Three largest files by line count | 29,286 → 26,074 (−11%) | 601 → 804 (+34%) | 7 → 8 | $0.0115 → $0.0158 (+38%) |
| List every environment variable read | 31,545 → 29,523 (−6%) | 1,172 → 1,241 (+6%) | 10 → 10 | $0.0245 → $0.0303 (+24%) |
| Table of exported functions | 67,078 → 62,783 (−6%) | 1,307 → 1,755 (+34%) | 11 → 14 | $0.1298 → $0.1261 (−3%) |

How to read these:

- **The saving grows with the amount of data.** The two tasks that aggregate across several customers kept 220,000 and 587,000 characters of tool output away from the model, and were four to five times faster.
- **Shell and file tasks gain almost nothing.** Input drops by 6 to 11%, but the model writes more (a script is longer than a command), and two of the three tasks cost more.
- **Costs are low in both modes because of prompt caching.** The benchmark repeats the same sessions, so most input is read from cache at a tenth of the normal price. On a first, uncached run the absolute costs are several times higher and the difference between the modes is larger.
- **Three runs on one model is a small sample.** Use `BENCH_RUNS` and `BENCH_MODEL` to repeat it.

Code mode pays off when tools return large structured data that needs filtering or aggregating. It does not when the model needs to read the raw content itself, such as source code, or when one small command already answers the question. For that reason, wrap MCP and API-style tools and leave shell and file tools alone:

```
CODE_MODE_TOOL_PATTERN=^mcp__
```

## Getting started

The project uses [mise](https://mise.jdx.dev) for tools and tasks.

```sh
mise trust
mise install      # Deno 2.7.14, the version the edge platform runs
mise run test
mise run dev      # gateway on http://127.0.0.1:8080
```

Point an agent at it. For Claude Code, in another terminal:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8080 claude
```

The gateway prints one JSON line per code-mode request, showing which tools were wrapped, how many characters of tool output were kept from the model, and whether the gateway answered without calling the model.

| Task | What it does |
|---|---|
| `mise run check` | Static checks: formatting, lint and types. |
| `mise run fmt` | Reformats the code. |
| `mise run test` | Runs the tests against a simulated model. |
| `mise run dev` | Runs the gateway locally. |
| `mise run bundle` | Builds `dist/index.js`, the single file that gets deployed, and smoke-tests it. |
| `mise run bench` | Runs the benchmark. This uses your Claude subscription. |

## Deploying

Deployment runs from GitHub Actions and is started by hand.

One-time setup:

1. Create a standalone edge script in the hosting platform's dashboard.
2. Copy that script's ID and its deployment key from its deployment settings.
3. In the GitHub repository, add them as the two secrets that `.github/workflows/deploy.yml` reads.

To deploy, open the **Actions** tab, choose the deploy workflow, and press **Run workflow** (or run `gh workflow run deploy.yml`). The workflow runs the CI jobs, builds the bundle and uploads it with the platform's own deploy action.

The deploy job uses a GitHub environment named `production`. Add required reviewers to it in the repository settings if each deploy should need an approval.

Gateway settings are script variables, set in the platform's dashboard. To deploy without GitHub, run `mise run bundle` and paste `dist/index.js` into the script editor.

`GET /__gateway/health` on the deployed URL reports whether the gateway is up and whether code mode is on.

A second workflow, **CI**, runs on every pull request and every push to `main`, with three separate jobs: `mise run check`, `mise run test` and `mise run bundle`.

## Configuration

All settings are environment variables (script variables on the edge platform).

| Variable | Default | Meaning |
|---|---|---|
| `UPSTREAM_URL` | `https://api.anthropic.com` | Where requests are forwarded. |
| `CODE_MODE` | `on` | `off` makes the gateway a plain pass-through. |
| `CODE_MODE_TOOL_PATTERN` | `.*` | Regular expression; tools whose names match are moved behind `run_script`. |
| `CODE_MODE_MIN_TOOLS` | `1` | Minimum number of matching tools before code mode applies. |
| `CODE_MODE_TOOL_NAME` | `run_script` | Name of the script tool shown to the model. |
| `CODE_MODE_MAX_OUTPUT_CHARS` | `16000` | Script results longer than this are cut off. |
| `CODE_MODE_CPU_MS` | `1500` | CPU time allowed per script run. |
| `CODE_MODE_TOTAL_CPU_MS` | `10000` | CPU time allowed for all script runs in one request. Past it, the request fails with an error. |
| `CODE_MODE_MEMORY_MB` | `32` | Memory limit for the sandbox. |
| `CODE_MODE_MAX_CALLS` | `100` | Tool calls allowed per script. |
| `CODE_MODE_MAX_STEPS` | `4` | Model calls the gateway may chain inside one response. |
| `CODE_MODE_DEBUG` | unset | `1` logs every script and its result. |
| `GATEWAY_TOKEN` | unset | When set, every request must carry it in an `x-gateway-token` header. |

Benchmark settings (`BENCH_RUNS`, `BENCH_MODEL`, `BENCH_TASKS`, `BENCH_MODES`, `BENCH_PATTERN`, `BENCH_TIMEOUT`, `BENCH_DEBUG`, `BENCH_GATEWAY_URL`, `BENCH_GATEWAY_TOKEN`) are described at the top of `bench/run.ts`.

## Restricting who can use the gateway

By default anyone who knows the URL can send requests through the gateway, each with their own provider credentials. To keep it to yourself, set `GATEWAY_TOKEN` to a long random value (for example the output of `openssl rand -base64 32`), stored as a secret script variable.

- **Every request must then carry the token** in an `x-gateway-token` header, or it is refused with a 401 before anything else happens.
- **The token is not sent on to the provider.** It is separate from the provider credentials, which are still required and still the caller's own.
- **`GET /__gateway/health`** stays open and reports `access_token_required: true`.

For Claude Code:

```sh
ANTHROPIC_BASE_URL=https://your-gateway.example \
ANTHROPIC_CUSTOM_HEADERS="x-gateway-token: <your token>" \
claude
```

The token is also what protects the script state that travels through the client. That state is not signed, so anyone who can use the gateway can alter it; with a token set, only the clients you gave it to can.

## Limitations

- **Small tool sets get more expensive.** The `run_script` instructions are roughly 1,500 characters, so wrapping one or two small tools enlarges the request.
- **A running script is replayed on each of its steps,** so a slow script costs its CPU time once per tool-call round trip. A finished one is not re-run, unless the client discards thinking blocks.
- **A script still running when the client clears its earlier tool results cannot be saved.** The gateway cannot tell a cleared result from a real one, so the script continues with the placeholder text and will usually fail with an error the model sees.
- **Blocks after a script are not streamed live.** If the model writes more in the same turn after a script call, that part reaches the client when the turn ends, so the order the model produced is kept.
- **Each script step is still a client round trip.** Code mode saves tokens and model calls, not network hops; sequential tool calls in a script cost one request each, so scripts should batch with `Promise.all`.
- **Tool result shapes are unknown to the model.** Most tools declare inputs but not outputs, so the model sometimes spends a first script inspecting a sample.
- **Tools are not searchable yet.** Every wrapped tool's signature sits in one description.
- **The thinking-block carrier is client-dependent.** A client that drops thinking blocks from its history loses the record of scripts that finished without a tool call, and falls back to replaying the others from their tool results.
- **Carried state is not signed.** A client that can use the gateway can alter the script in a tool-call ID or a recorded result. It only affects that client's own conversation, and the sandbox limits still apply. Restrict the gateway with `GATEWAY_TOKEN` so that only clients you trust can reach it; if untrusted clients ever share one gateway, the state should be signed.
- **One unexplained interruption.** In one benchmark run a script looping over eight sequential calls was reported as interrupted after seven. A related bug was fixed, but the case has not been reproduced.

## Project layout

```
src/main.ts                 edge runtime entry point
src/proxy.ts                request routing, streaming relay, the code-mode turn loop
src/codemode/sandbox.ts     QuickJS sandbox and deterministic replay
src/codemode/history.ts     rebuilds the model's view of the conversation
src/codemode/blob.ts        encodes script state into IDs the client echoes back
src/codemode/signatures.ts  JSON Schema to TypeScript signatures, run_script instructions
src/anthropic/sse.ts        server-sent-events reader and writer
tests/gateway.test.ts       end-to-end tests with a simulated model
bench/                      benchmark runner, MCP server and its data
.github/workflows/          test on every push, deploy on demand
```

## License

Apache License 2.0. See [LICENSE](LICENSE).
