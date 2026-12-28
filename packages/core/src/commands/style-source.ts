import { type CssDiagnostic, readDeclarationList } from "../css-parse.ts";
import { type InputResult, invalid, readObject } from "./contract.ts";

/** A declaration to merge: a value to set, or `null` to remove the property. */
export type StyleDeclaration = { property: string; value: string | null };

/**
 * The declarations of a style write, in one of two forms (#150): a list, where `null` removes a
 * property, or `style`, CSS text as a `style` attribute holds it (`padding: 8px; color: red`), read
 * by the same parser, so its syntax errors and `!important` get the diagnostics they get in HTML.
 * The text only sets: removing stays the list's job.
 */
export type StyleSource = { declarations: StyleDeclaration[] } | { style: string };

/**
 * Reads the `declarations` or `style` field of a command's input (exactly one of them) into a
 * `StyleSource`, or says why not.
 */
export function readStyleSource(fields: Record<string, unknown>): InputResult<StyleSource> {
  // A field given as `undefined` is absent, as for the other commands' exclusive fields.
  const hasList = fields.declarations !== undefined;
  const hasText = fields.style !== undefined;
  if (hasList === hasText) {
    return invalid(
      hasList
        ? "Give either `declarations` or `style`, not both."
        : "Give `declarations`, a list of `{ property, value }`, or `style`, CSS text.",
    );
  }
  if (hasText) {
    const { style } = fields;
    if (typeof style !== "string") return invalid("`style` must be a string of CSS declarations.");
    return { ok: true, value: { style } };
  }
  const list = fields.declarations;
  if (!Array.isArray(list)) return invalid("`declarations` must be an array.");
  const declarations: StyleDeclaration[] = [];
  for (const item of list as unknown[]) {
    const declaration = readObject(item, ["property", "value"], []);
    if (!declaration.ok) return invalid(`A declaration is malformed: ${declaration.message}`);
    const { property, value } = declaration.value;
    if (typeof property !== "string")
      return invalid("A declaration's `property` must be a string.");
    if (typeof value !== "string" && value !== null) {
      return invalid("A declaration's `value` must be a string or `null`.");
    }
    declarations.push({ property, value });
  }
  return { ok: true, value: { declarations } };
}

/** A declaration of a `StyleSource`: `important` only ever from its `style` text. */
export type SourceDeclaration = { property: string; value: string | null; important: boolean };

/**
 * Passes each declaration of `source` to `declaration`, in order, and for `style` text what the
 * parser cannot read to `diagnostic`, where it is read: the order of `parseInlineStyle`.
 */
export function readDeclarations(
  source: StyleSource,
  declaration: (each: SourceDeclaration) => void,
  diagnostic: (each: CssDiagnostic) => void,
): void {
  if ("style" in source) {
    readDeclarationList(source.style, {
      declaration: ({ property, value, important }) => declaration({ property, value, important }),
      diagnostic,
    });
    return;
  }
  for (const { property, value } of source.declarations) {
    declaration({ property, value, important: false });
  }
}
