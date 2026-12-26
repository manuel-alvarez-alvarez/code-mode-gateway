# AGENTS.md

Guidance for coding agents working in this repository. Read `README.md` first for what the gateway does.

## Commands

Tools and tasks are managed by mise. Do not rely on a globally installed Deno.

```sh
mise install        # installs Deno 2.7.14
mise run check      # formatting, lint and types
mise run fmt        # fix formatting
mise run test       # the tests
mise run bundle     # builds dist/index.js and smoke-tests it; run after changing anything under src/
mise run dev        # local gateway on http://127.0.0.1:8080
```

A change is done when `check`, `test` and `bundle` all pass. CI runs them as three separate jobs.

- `mise run bench` starts headless Claude Code sessions and spends the user's Claude subscription. Never run it without being asked.
- Deployment happens only through the manual GitHub workflow `.github/workflows/deploy.yml`. Never trigger it, and never deploy by other means, without being asked.

## Runtime constraints

The code runs on a hosted edge runtime, a customised Deno 2.7.14.

- **One file.** The platform runs `dist/index.js`. Everything under `src/` is bundled into it, with the platform SDK imported in `src/main.ts` left external.
- **No runtime imports.** Dynamic `import()` of a URL or `npm:` specifier fails on the platform. Use static imports only.
- **No state between requests.** Isolates share no memory, and there is no database. Module-level caches are an optimisation only (the QuickJS module is one).
- **Limits per request:** 30 s CPU, 128 MB memory, 50 outgoing requests, 10 MB script, 500 ms startup.
- **QuickJS imports are pinned to `?target=es2022`** on esm.sh, in the import map in `deno.json`. Without it, plain Deno receives a Node-flavoured build that fails to load.
- **Only web-standard APIs** in `src/`. Keep `Deno.*` use to `src/main.ts`.

## Architecture

`src/proxy.ts` forwards everything except `POST /v1/messages` and `POST /v1/messages/count_tokens` requests with matching tools. For a messages request:

1. `plan()` chooses which tools move behind `run_script`.
2. `buildView()` in `src/codemode/history.ts` turns the client's conversation into the one the model saw.
3. If a script is waiting on results the client has now delivered, the gateway answers with the script's next tool calls and makes no model call.
4. Otherwise it calls the model, relays the stream through `pumpTurn()`, holds back `run_script` calls, runs them, and emits either client tool calls or a carrier block.

`POST /v1/messages/count_tokens` goes through `plan()` and `buildView()` too, then is forwarded with the rewritten tools and messages. Any change to what the model sees must apply to both paths.

Dependencies (`fetch`, environment, clock) are passed in through `Deps`, so tests run the real handler against a fake upstream.

## Invariants

Breaking any of these produces failures that only appear against the real API or several turns into a conversation.

- **The model's view must be reproducible.** `buildView()` has to return the same messages for the same history on every request. The API rejects or discards thinking blocks when earlier messages, the tool list or the system prompt differ from what the model originally saw, and prompt caching depends on the same thing. Do not add anything time-dependent, random or order-unstable to the rewritten tools, the `run_script` description or the rebuilt messages.
- **A finished script is recorded, not replayed.** `buildView()` reports scripts that are over in `finished`; `runCodeMode()` writes a `k: "f"` carrier for each at the start of the response. Replay is the fallback for clients that drop thinking blocks, so both paths must give the same view.
- **Script runs must be deterministic.** A script is replayed from the start on every later request. Anything that could make a replay diverge (real time, randomness, iteration order of host data) must stay pinned in `sandbox.ts`.
- **Block order is the model's order.** Once a turn contains a `run_script` call, `pumpTurn()` holds back every later block, and `runCodeMode()` emits them and the scripts' stand-ins in the original order. Streaming a later block early would reorder the rebuilt conversation.
- **Tool call indices are positional.** Results are matched to calls by the order the script issues them. Do not reorder or deduplicate calls.
- **Changing the `run_script` description or tool layout invalidates in-flight conversations' caches.** That is acceptable between deploys, but never vary it per request.
- **The client's thinking blocks pass through untouched.** Only blocks whose signature starts with the carrier prefix belong to the gateway.
- **State in tool-call IDs must stay self-contained.** Each ID carries the full script so a conversation survives client-side history compaction.
- **Everything the client echoes back is untrusted.** `decodeBlob()` validates shape and size, and the sandbox validates tool arguments. A new field in `ExecState` needs a check in `isValidState()`.
- **The access check comes first.** With `GATEWAY_TOKEN` set, `handle()` refuses a request without the right `x-gateway-token` header before parsing anything; only the health endpoint is exempt. The header is stripped before forwarding.
- **Never store or log credentials.** Client auth headers are forwarded and nothing else. Headers that identify the caller (`x-forwarded-*`, `cdn-*`) are stripped before forwarding.
- **Release QuickJS handles.** Every handle and deferred promise created in `runScript()` is disposed in `finish()`. Leaks accumulate in a long-lived isolate.

## Testing

- Tests live in `tests/gateway.test.ts` and drive the full handler with a scripted fake model and a minimal agent loop.
- A change to conversation rewriting needs a test that asserts the exact messages the fake model receives, including on a follow-up request.
- The fake model streams in awkward chunk sizes with CRLF line endings on purpose. Keep that.
- Passing tests do not prove compatibility with the real API. Say so when reporting a change that touches the stream relay or history rewriting, and suggest a manual run through `mise run dev` with a real client.

- `tests/bundle/smoke.ts` runs the built `dist/index.js` with a stub for the platform SDK and no network access. It is part of `mise run bundle`, not of `mise run test`. Keep it small: it proves the bundle works, the other tests prove the behaviour.

## Benchmark

- `bench/run.ts` registers one tinybench benchmark per task and mode. Keep `time: 0`, a fixed iteration count and no warm-up: every iteration is a paid Claude Code session.
- Every task needs a `format`, an `expected` value computed in code, and a `normalise` function. A task whose right answer cannot be computed does not belong in the benchmark.
- `mise run bench -- --list` prints the tasks and expected answers without running anything; use it to check a new task.
- tinybench is used only by the benchmark and must not be imported from `src/`.

## Conventions

- TypeScript, formatted like the existing files (two-space indent, double quotes, 120 columns).
- Files that handle raw API JSON use `// deno-lint-ignore-file no-explicit-any`; keep types precise elsewhere.
- Comments explain why, for a reader who has not seen the design discussion. Do not narrate what the code does.
- Settings are environment variables read in `loadConfig()`. Add new ones there and in the README table.
- GitHub Actions are pinned: first-party ones (`actions/*`) to a major version, every third-party one to a commit SHA. Keep it that way.
- `check`, `test` and `bundle` run with `--frozen`. After changing a dependency, refresh `deno.lock` on purpose and commit it.
- Do not add dependencies without a clear need. Each one ends up inside the bundle and counts against the script size and startup limits.
- `dist/` and `bench/results/` are ignored by git.

## Known gaps

Good places to contribute, in rough priority order:

1. Tool search, so large tool catalogues do not sit in one description.
2. Recording tool result shapes and adding them to the signatures.
3. OpenAI-format requests.
4. Reproducing the script interruption described in the README's limitations.
