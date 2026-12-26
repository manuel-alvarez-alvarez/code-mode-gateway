// Reading and comparing the machine-readable answer each benchmark run ends
// with, so a run's correctness does not depend on how the model phrases it.

export const RESULT_MARKER = "RESULT:";

/** The JSON value after the last RESULT: marker that is followed by valid JSON, or undefined. */
export function extractResult(answer: string): unknown {
  // Try the last marker first, then earlier ones: the model may mention the
  // marker again in a closing remark.
  for (
    let at = answer.lastIndexOf(RESULT_MARKER);
    at >= 0;
    at = at === 0 ? -1 : answer.lastIndexOf(RESULT_MARKER, at - 1)
  ) {
    const value = parseAfter(answer.slice(at + RESULT_MARKER.length));
    if (value !== undefined) return value;
  }
  return undefined;
}

function parseAfter(rest: string): unknown {
  const start = rest.search(/[{[]/);
  if (start < 0) return undefined;

  // Scan to the matching bracket, so trailing prose or a closing code fence
  // after the value does not break parsing.
  let depth = 0;
  let inString = false;
  for (let i = start; i < rest.length; i++) {
    const ch = rest[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      if (--depth === 0) {
        try {
          return JSON.parse(rest.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** JSON with object keys sorted, so equal values always give equal strings. */
export function canonical(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map((
          [k, x],
        ) => [k, sort(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(value));
}
