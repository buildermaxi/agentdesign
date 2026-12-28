import { canonicalFragment } from "./canonical-json.ts";
import type { Document } from "./document.ts";
import type { JsonObject, JsonValue, Patch } from "./patch.ts";

/**
 * The file text of a document (`serializeDocument`), built again only for what changed: saving
 * after each change otherwise serializes every node, which at a few thousand nodes costs more than
 * the change (#66). It is told of every change through `changed`, with the patches applied.
 */
export type DocumentText = {
  /** `patches` were applied to the document, or may have been: what they reach is built again. */
  changed(patches: readonly Patch[]): void;
  /** `serializeDocument(doc)`, the same string. Another document than last time starts over. */
  text(doc: Document): string;
};

/** The parts of a document that grow with it: one entry per node. Kept entry by entry. */
const KEPT: ReadonlySet<string> = new Set(["nodes", "relations"]);

/** A kept part: the text of each entry (`"<id>": <value>`), and its IDs in order once known. */
type Part = { object: JsonObject; entries: Map<string, string>; order: string[] | null };

export function createDocumentText(): DocumentText {
  let source: Document | null = null;
  const parts = new Map<string, Part>();

  function write(key: string, object: JsonObject, out: string[]): void {
    let part = parts.get(key);
    // An object replaced as a whole (a patch on the part itself) is never the one kept.
    if (part === undefined || part.object !== object) {
      part = { object, entries: new Map(), order: null };
      parts.set(key, part);
    }
    // The order of `canonicalJson`: code units, as `Array.prototype.sort` compares.
    part.order ??= Object.keys(object).toSorted();
    if (part.order.length === 0) {
      out.push("{}");
      return;
    }
    out.push("{");
    for (let i = 0; i < part.order.length; i++) {
      const id = part.order[i] as string;
      let entry = part.entries.get(id);
      if (entry === undefined) {
        entry = `${JSON.stringify(id)}: ${canonicalFragment(object[id] as JsonValue, "    ")}`;
        part.entries.set(id, entry);
      }
      out.push(i === 0 ? "\n    " : ",\n    ", entry);
    }
    out.push("\n  }");
  }

  return {
    changed(patches) {
      for (const { op, path } of patches) {
        const [key, id] = path;
        const part = typeof key === "string" ? parts.get(key) : undefined;
        if (part === undefined) {
          // A path that does not start at a kept part: only an odd one could reach into one.
          if (typeof key !== "string" || path.length === 0) parts.clear();
          continue;
        }
        if (typeof id !== "string") {
          parts.delete(key as string);
          continue;
        }
        part.entries.delete(id);
        if (path.length === 2 && op !== "update") part.order = null;
      }
    },
    text(doc) {
      if (doc !== source) {
        parts.clear();
        source = doc;
      }
      const record = doc as unknown as JsonObject;
      const keys = Object.keys(record).toSorted();
      if (keys.length === 0) return "{}\n";
      const out: string[] = ["{"];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] as string;
        const value = record[key] as JsonValue;
        out.push(i === 0 ? "\n  " : ",\n  ", JSON.stringify(key), ": ");
        if (KEPT.has(key) && typeof value === "object" && value !== null && !Array.isArray(value)) {
          write(key, value, out);
        } else {
          out.push(canonicalFragment(value, "  "));
        }
      }
      out.push("\n}\n");
      return out.join("");
    },
  };
}
