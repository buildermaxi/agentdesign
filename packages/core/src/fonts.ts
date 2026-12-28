import { asciiLowercase, parseCssValue } from "./css-parse.ts";
import { ident } from "./css-tree.js";
import type { Document } from "./document.ts";
import { resolveStyleValue } from "./css-styles.ts";

/**
 * Fonts (#70, #136): reading the families a `font-family` value names, the families a
 * document uses, and the faces the canvas registers. Which families are available is the app's
 * (installed fonts, the Google Fonts cache): `core` only reads values.
 */

/**
 * Unquoted, these name no family but one the browser picks: never missing. `-apple-system` and
 * `BlinkMacSystemFont` are the old names of `system-ui`.
 */
export const GENERIC_FONT_FAMILIES: ReadonlySet<string> = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "-apple-system",
  "blinkmacsystemfont",
]);

/** One entry of a `font-family` list. */
export type FontFamilyEntry = {
  /** The family's name: a quoted string's text, or its identifiers joined by one space. */
  name: string;
  /** An unquoted generic family (`sans-serif`, `system-ui`…): not a family that can be missing. */
  generic: boolean;
};

/** How CSS matches family names: ASCII case-insensitively. Two names with one key are one family. */
export function fontFamilyKey(name: string): string {
  return asciiLowercase(name);
}

/**
 * The entries of a literal `font-family` value, in order, escapes decoded; `undefined` when it is
 * not a list of names (a `var()`, or a value that does not parse). Never throws.
 */
export function fontFamilyList(value: string): FontFamilyEntry[] | undefined {
  const ast = parseCssValue(value);
  if (ast === null || ast.type !== "Value") return undefined;
  const entries: FontFamilyEntry[] = [];
  let words: string[] = [];
  let quoted: string | null = null;
  const end = (): boolean => {
    if (quoted !== null) {
      if (words.length > 0) return false;
      entries.push({ name: quoted, generic: false });
    } else {
      if (words.length === 0) return false;
      const name = words.join(" ");
      entries.push({
        name,
        generic: words.length === 1 && GENERIC_FONT_FAMILIES.has(fontFamilyKey(name)),
      });
    }
    words = [];
    quoted = null;
    return true;
  };
  for (const node of ast.children) {
    if (node.type === "Identifier" && quoted === null) {
      // css-tree keeps an identifier's escapes (`Int\65 r`); the browser reads `Inter`.
      words.push(ident.decode(node.name));
    } else if (node.type === "String" && quoted === null && words.length === 0) {
      quoted = node.value;
    } else if (node.type === "Operator" && node.value === ",") {
      if (!end()) return undefined;
    } else if (node.type !== "WhiteSpace") {
      return undefined;
    }
  }
  return end() ? entries : undefined;
}

/**
 * The family a `font-family` value means: its first entry that is not generic, or `undefined`
 * when it has none (or is not a list of names). The families after it are fallbacks.
 */
export function firstNamedFamily(value: string): string | undefined {
  return fontFamilyList(value)?.find((entry) => !entry.generic)?.name;
}

/**
 * The literal `font-family` values `value` stands for in `doc`: itself, or when it names tokens
 * (`var(--font)`, `var(--font), serif`), what it reads as in each mode, aliases followed (none for a
 * token that does not resolve).
 */
export function fontFamilyValues(doc: Pick<Document, "tokens">, value: string): string[] {
  const values = new Set<string>();
  for (const mode of doc.tokens.modes) {
    const literal = resolveStyleValue("font-family", value, doc.tokens, mode);
    if (literal !== undefined) values.add(literal);
  }
  return [...values];
}

/** `font-style` of a face: the app keeps no oblique angle. */
export type FontStyle = "normal" | "italic";

/** A weight and a style, as `@font-face` declares a face. */
export type FontFaceStyle = { weight: number; style: FontStyle };

/** The least and greatest `font-weight` of a face (CSS Fonts 4). */
export const MIN_FONT_WEIGHT = 1;
export const MAX_FONT_WEIGHT = 1000;

/**
 * A face of the Google Fonts cache, as the main process sends it to the canvas: its family, weight
 * and style, and `src`, the URL the canvas loads it from (`font://<sha256>`).
 */
export type CachedFontFace = FontFaceStyle & { family: string; src: string };

/** An installed face, as Chrome's Local Font Access lists it: its family and its style's name. */
export type InstalledFontFace = { family: string; style: string };

/** What the canvas could list of the installed fonts: `ok: false` when Chrome refused. */
export type InstalledFonts =
  | { ok: true; faces: InstalledFontFace[] }
  | { ok: false; message: string };

/** A family and the faces it has, as the font picker lists it. */
export type FontFamilyFaces = { family: string; faces: FontFaceStyle[] };

/**
 * The families the font picker offers besides those of the cache, which the canvas already has
 * (`CachedFontFace`): the installed ones, or why they could not be listed, and the whole catalog of
 * Google Fonts.
 */
export type FontFamilies = {
  installed: FontFamilyFaces[];
  installedError: string | null;
  google: FontFamilyFaces[];
};

/** What came of a Google Fonts family the human picked: in the cache, or why it is not. */
export type FontAdded = { ok: true } | { ok: false; message: string };

/**
 * The URL of a face of the cache: `font://` then the SHA-256 of its bytes, lowercase. Served to the
 * canvas only, by the main process.
 */
export const FONT_FACE_URL = /^font:\/\/([0-9a-f]{64})$/;

/**
 * A Google Fonts family name as the catalog writes them: letters, digits and single spaces, at
 * most 64 characters. Nothing else reaches a stylesheet or a URL as a cached family.
 */
export const GOOGLE_FAMILY_NAME = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/;
export const MAX_GOOGLE_FAMILY_LENGTH = 64;

export function isGoogleFamilyName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_GOOGLE_FAMILY_LENGTH &&
    GOOGLE_FAMILY_NAME.test(value)
  );
}

/**
 * The weights a style's name says, compound words first (`ExtraBold` before `Bold`), matched in the
 * name lowercased without spaces or hyphens.
 */
const WEIGHT_WORDS: readonly [readonly string[], number][] = [
  [["extralight", "ultralight"], 200],
  [["semibold", "demibold"], 600],
  [["extrabold", "ultrabold"], 800],
  [["thin", "hairline"], 100],
  [["light"], 300],
  [["medium"], 500],
  [["bold"], 700],
  [["black", "heavy"], 900],
];

/**
 * The weight and style a face's style name says (`Bold Italic`: 700, italic), as Local Font Access
 * gives no numbers: 400 and normal when it names neither.
 */
export function faceOfStyleName(name: string): FontFaceStyle {
  const squeezed = fontFamilyKey(name).replaceAll(/[\s_-]+/g, "");
  const style: FontStyle = /italic|oblique/.test(squeezed) ? "italic" : "normal";
  for (const [words, weight] of WEIGHT_WORDS) {
    if (words.some((word) => squeezed.includes(word))) return { weight, style };
  }
  return { weight: 400, style };
}
