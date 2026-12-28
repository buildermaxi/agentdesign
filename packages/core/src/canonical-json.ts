import type { JsonValue } from "./patch.ts";

/**
 * The canonical text of a JSON value: object keys sorted at every level in code unit order (the
 * default order of `Array.prototype.sort`), arrays in their own order, 2-space indentation and a
 * final `\n`. Two values with the same content give the same string, whatever their key order.
 *
 * Built by hand rather than with a `JSON.stringify` replacer: an object re-created with sorted keys
 * would still list integer-like keys (`"10"`, `"9"`) first, in numeric order. Recursive, like
 * `JSON.stringify`: a document is only a few levels deep.
 */
export function canonicalJson(value: JsonValue): string {
  const out: string[] = [];
  write(value, "", out);
  out.push("\n");
  return out.join("");
}

/**
 * The text `canonicalJson` writes for `value` when it sits at `indent` inside a larger value: no
 * final `\n`. What `createDocumentText` keeps for each node.
 */
export function canonicalFragment(value: JsonValue, indent: string): string {
  const out: string[] = [];
  write(value, indent, out);
  return out.join("");
}

function write(value: JsonValue, indent: string, out: string[]): void {
  if (value === null || typeof value !== "object") {
    out.push(JSON.stringify(value));
    return;
  }
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push("[]");
      return;
    }
    out.push("[");
    for (let i = 0; i < value.length; i++) {
      out.push(i === 0 ? "\n" : ",\n", inner);
      write(value[i] as JsonValue, inner, out);
    }
    out.push("\n", indent, "]");
    return;
  }
  const keys = Object.keys(value).toSorted();
  if (keys.length === 0) {
    out.push("{}");
    return;
  }
  out.push("{");
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    out.push(i === 0 ? "\n" : ",\n", inner, JSON.stringify(key), ": ");
    write(value[key] as JsonValue, inner, out);
  }
  out.push("\n", indent, "}");
}
