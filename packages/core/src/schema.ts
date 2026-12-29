/**
 * Version of the `.opendesign` file format this build reads and writes. 2 adds the Image node, 3
 * the Svg node, 4 the second wave of the CSS subset (properties, values, the `gradient` token type),
 * 5 the position of each artboard on its page's canvas, 6 the comments, 7 rich text (ranges, line
 * breaks, preserved whitespace), 8 no token inside an Svg's markup, 9 `symbol`, `pattern`, filters
 * and converted `style` declarations in an Svg's markup, 10 tokens inside a value, 11 the
 * third wave of the CSS subset (properties, values, `color-mix()`), 12 a name only on the nodes that
 * were given one, 13 `text` and `tspan` in an Svg's markup, 14 the project notes: an older build
 * refuses such a file as too new rather than as an invalid document.
 */
export const SCHEMA_VERSION = 14;

export type SchemaVersionResult =
  | { ok: true; version: number }
  | { ok: false; reason: "invalid" | "too-new"; message: string };

/**
 * Reads the `schema` field of a parsed `.opendesign` file.
 * The input comes from disk, so nothing about its shape is assumed.
 * `latest` is the newest version accepted; only tests of the migration runner change it.
 */
export function readSchemaVersion(file: unknown, latest = SCHEMA_VERSION): SchemaVersionResult {
  const version =
    typeof file === "object" && file !== null && "schema" in file ? file.schema : undefined;

  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return {
      ok: false,
      reason: "invalid",
      message: "Not an .opendesign file: `schema` must be a positive integer.",
    };
  }
  if (version > latest) {
    return {
      ok: false,
      reason: "too-new",
      message: `File uses schema ${version}, but this build only supports up to ${latest}.`,
    };
  }
  return { ok: true, version };
}
