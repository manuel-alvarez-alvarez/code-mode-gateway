// Stateless carrier for script state.
//
// The gateway keeps no per-conversation storage. Everything needed to resume
// a script is packed into an opaque string that the client echoes back on its
// next request: either a tool_use id (for a paused tool call) or the
// signature of an empty thinking block (for a script that finished without
// needing the client).

export const PREFIX = "cmx_";

export interface ExecState {
  /** The model's own tool_use id for the run_script call. */
  e: string;
  /** The model's run_script input, replayed verbatim into the model's view. */
  c: Record<string, unknown>;
  /** Wall-clock time of the first run; pinned so replays are deterministic. */
  t: number;
  /** Index of the tool call inside the script (tool_use ids only). */
  i?: number;
  /**
   * Carrier kind (thinking-block carriers only). "s" and "n" introduce a
   * script that finished without the client: "s" also ends the model turn,
   * "n" does not. "f" only records the final result of a script introduced
   * earlier through tool calls. "x" introduces nothing and only ends the
   * model turn, for when other blocks follow the turn's last script.
   */
  k?: "s" | "n" | "f" | "x";
  /** Final result of a finished script, so it is never re-run. */
  r?: { text: string; isError: boolean };
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const bin = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Blobs come back from the client, so they are untrusted. These caps are far
// above any real script (a model's output limit keeps scripts to tens of
// kilobytes) and stop a small crafted blob from inflating to fill memory.
const MAX_ENCODED_CHARS = 256 * 1024;
const MAX_DECODED_BYTES = 1024 * 1024;

async function pipe(
  bytes: Uint8Array,
  transform: CompressionStream | DecompressionStream,
  maxBytes = Infinity,
): Promise<Uint8Array> {
  // deno-lint-ignore no-explicit-any
  const stream: ReadableStream<Uint8Array> = new Blob([bytes as BlobPart]).stream().pipeThrough(transform as any);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("blob too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidState(state: unknown): state is ExecState {
  if (!isPlainObject(state)) return false;
  if (typeof state.e !== "string" || !isPlainObject(state.c) || typeof state.t !== "number") return false;
  if (state.i !== undefined && !(Number.isInteger(state.i) && (state.i as number) >= 0)) return false;
  if (state.k !== undefined && !["s", "n", "f", "x"].includes(state.k as string)) return false;
  if (state.k === "f" && state.r === undefined) return false;
  if (state.r !== undefined) {
    if (!isPlainObject(state.r) || typeof state.r.text !== "string" || typeof state.r.isError !== "boolean") {
      return false;
    }
  }
  return true;
}

export async function encodeBlob(state: ExecState): Promise<string> {
  const raw = new TextEncoder().encode(JSON.stringify(state));
  try {
    const packed = await pipe(raw, new CompressionStream("deflate-raw"));
    if (packed.length < raw.length) return `${PREFIX}d${toBase64Url(packed)}`;
  } catch {
    // CompressionStream unavailable: fall through to the plain encoding.
  }
  return `${PREFIX}p${toBase64Url(raw)}`;
}

export async function decodeBlob(text: string): Promise<ExecState | null> {
  if (!isBlob(text) || text.length > MAX_ENCODED_CHARS) return null;
  try {
    const flag = text[PREFIX.length];
    let bytes = fromBase64Url(text.slice(PREFIX.length + 1));
    if (flag === "d") bytes = await pipe(bytes, new DecompressionStream("deflate-raw"), MAX_DECODED_BYTES);
    else if (flag !== "p") return null;
    const state = JSON.parse(new TextDecoder().decode(bytes));
    return isValidState(state) ? state : null;
  } catch {
    return null;
  }
}

export function isBlob(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(PREFIX);
}
