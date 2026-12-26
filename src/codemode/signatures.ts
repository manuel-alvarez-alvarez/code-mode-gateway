// deno-lint-ignore-file no-explicit-any
// Turns JSON Schema tool definitions into short TypeScript-style signatures.
// The model reads these instead of the full schemas.

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Follows a local JSON pointer such as "#/$defs/Status". */
function resolveRef(ref: string, root: any): any {
  if (!ref.startsWith("#/")) return undefined;
  let node = root;
  for (const part of ref.slice(2).split("/")) {
    if (!node || typeof node !== "object") return undefined;
    node = node[part.replaceAll("~1", "/").replaceAll("~0", "~")];
  }
  return node;
}

/** True for a union or intersection at the top level, which needs brackets before "[]". */
function isCompound(type: string): boolean {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < type.length; i++) {
    const ch = type[i];
    if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
    } else if (ch === '"') quoted = true;
    else if ("{[(<".includes(ch)) depth++;
    else if ("}])>".includes(ch)) depth--;
    else if (depth === 0 && (ch === "|" || ch === "&")) return true;
  }
  return false;
}

/**
 * `root` is the tool's whole input schema, where `$ref` pointers resolve.
 * `refs` lists the pointers being expanded, so a recursive type ends in
 * `any` instead of looping.
 */
export function schemaToTs(schema: any, depth = 0, root: any = schema, refs: string[] = []): string {
  if (!schema || typeof schema !== "object") return "any";
  if (depth > 6) return "any";
  const sub = (s: any) => schemaToTs(s, depth + 1, root, refs);
  if (typeof schema.$ref === "string") {
    if (refs.includes(schema.$ref)) return "any";
    const target = resolveRef(schema.$ref, root);
    return target === undefined ? "any" : schemaToTs(target, depth + 1, root, [...refs, schema.$ref]);
  }
  if (Array.isArray(schema.enum)) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(" | ") || "never";
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  const union = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(union)) return union.map(sub).join(" | ") || "any";
  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf.map(sub).filter((part: string) => part !== "any");
    return parts.map((part: string) => (parts.length > 1 && isCompound(part) ? `(${part})` : part)).join(" & ") ||
      "any";
  }
  if (Array.isArray(schema.type)) {
    return schema.type.map((t: string) => sub({ ...schema, type: t })).join(" | ");
  }
  switch (schema.type) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const tuple = Array.isArray(schema.prefixItems)
        ? schema.prefixItems
        : Array.isArray(schema.items)
        ? schema.items
        : null;
      if (tuple) return `[${tuple.map(sub).join(", ")}]`;
      const item = sub(schema.items);
      return isCompound(item) ? `(${item})[]` : `${item}[]`;
    }
    case "object":
    case undefined: {
      const props = schema.properties;
      if (!props || typeof props !== "object") {
        const extra = schema.additionalProperties;
        if (extra && typeof extra === "object") return `Record<string, ${sub(extra)}>`;
        return schema.type === "object" ? "Record<string, any>" : "any";
      }
      const required = new Set<string>(Array.isArray(schema.required) ? schema.required : []);
      const fields = Object.entries(props).map(([key, value]) => {
        const name = IDENT.test(key) ? key : JSON.stringify(key);
        return `${name}${required.has(key) ? "" : "?"}: ${sub(value)}`;
      });
      return fields.length ? `{ ${fields.join("; ")} }` : "{}";
    }
    default:
      return "any";
  }
}

function summary(description: unknown, maxChars: number): string {
  if (typeof description !== "string") return "";
  const flat = description.replace(/\s+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

/** Notes on parameters, kept only where the schema carries a description. */
function paramNotes(schema: any): string[] {
  const props = schema?.properties;
  if (!props || typeof props !== "object") return [];
  const notes: string[] = [];
  for (const [key, value] of Object.entries<any>(props)) {
    const text = summary(value?.description, 120);
    if (text) notes.push(`//   ${key}: ${text}`);
  }
  return notes;
}

export function toolSignature(tool: any): string {
  const access = IDENT.test(tool.name) ? `tools.${tool.name}` : `tools[${JSON.stringify(tool.name)}]`;
  const lines: string[] = [];
  const text = summary(tool.description, 300);
  if (text) lines.push(`// ${text}`);
  lines.push(...paramNotes(tool.input_schema));
  // The argument may be left out when nothing in it is required.
  const required = tool.input_schema?.required;
  const optional = Array.isArray(required) && required.length > 0 ? "" : "?";
  lines.push(`${access}(args${optional}: ${schemaToTs(tool.input_schema)}): Promise<any>`);
  return lines.join("\n");
}

export function buildExecDescription(tools: any[], maxOutputChars: number): string {
  return [
    "Run a JavaScript script in a sandbox to call tools and process their results before anything is returned to you.",
    "Prefer one script that chains calls, filters and aggregates over many separate calls: only the script's return value enters your context.",
    "",
    "Rules:",
    "- The code is the body of an async function. Call a tool with `await tools.NAME(args)`; run independent calls together with Promise.all.",
    "- A tool result is parsed from JSON when possible, otherwise it is a string. Result shapes are not declared: if unsure, return a small sample first.",
    "- Do the processing in the script: filter, count, sort, aggregate or match with JavaScript, and `return` the answer, not the data. For example: `const rows = await tools.list_rows({ id: 7 }); return rows.filter((r) => r.open).length;`",
    "- Never use a script as a plain pipe that returns whole files or raw tool output for you to read; return counts, matches and short excerpts.",
    `- The result is cut off after ${maxOutputChars} characters. \`console.log\` output is appended to it.`,
    "- There is no network, filesystem, timer or import. A failed tool call throws.",
    "",
    "Tools:",
    tools.map(toolSignature).join("\n\n"),
  ].join("\n");
}
