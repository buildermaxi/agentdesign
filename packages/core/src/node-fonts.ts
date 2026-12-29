import type { Node } from "./document.ts";
import { svgFontFamilies } from "./svg.ts";

/**
 * The `font-family` values a node is written with, in order: its own style's, those of its parts of
 * text, those in its markup. The one list of the places a design names a font: what looks for the
 * fonts of a design (to download, to register, to copy, to say missing) reads it here.
 */
export function nodeFontFamilies(node: Node): string[] {
  const values: string[] = [];
  const add = (value: string | undefined) => {
    if (value !== undefined) values.push(value);
  };
  add(node.styles["font-family"]);
  if (node.type === "Text") {
    for (const { styles } of node.ranges ?? []) add(styles["font-family"]);
  }
  if (node.type === "Svg") for (const value of svgFontFamilies(node.markup)) add(value);
  return values;
}
