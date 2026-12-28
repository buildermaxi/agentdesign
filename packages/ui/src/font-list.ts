import {
  type CachedFontFace,
  fontFamilyKey,
  fontFamilyList,
  type FontFaceStyle,
  type FontFamilies,
} from "@opendesign/core";

/**
 * What the font picker lists and what picking a family writes (#61).
 * Pure: the families come from the main process (`FontFamilies`) and the canvas (the cache's faces).
 */

/** Where a family is: on the computer, in the Google Fonts cache, or to download. */
export type FontSource = "installed" | "cached" | "google";
export type FontEntry = {
  readonly family: string;
  readonly source: FontSource;
  readonly faces: readonly FontFaceStyle[];
};

/**
 * Every family once: the ones the computer has (installed, or in the cache), by name, then the
 * rest of Google Fonts, by name. Installed wins over cached, as on the canvas.
 */
export function fontEntries(
  families: FontFamilies | null,
  cached: readonly CachedFontFace[],
): FontEntry[] {
  const found = new Map<string, FontEntry>();
  for (const { family, faces } of families?.installed ?? []) {
    // macOS names its own hidden families with a dot.
    if (!family.startsWith("."))
      found.set(fontFamilyKey(family), { family, source: "installed", faces });
  }
  const inCache = new Map<string, { family: string; faces: FontFaceStyle[] }>();
  for (const { family, weight, style } of cached) {
    const key = fontFamilyKey(family);
    const entry = inCache.get(key) ?? { family, faces: [] };
    entry.faces.push({ weight, style });
    inCache.set(key, entry);
  }
  for (const [key, entry] of inCache) {
    if (!found.has(key)) found.set(key, { ...entry, source: "cached" });
  }
  const here = [...found.values()].toSorted(byName);
  const rest = (families?.google ?? [])
    .filter(({ family }) => !found.has(fontFamilyKey(family)))
    .map(({ family, faces }): FontEntry => ({ family, source: "google", faces }))
    .toSorted(byName);
  return [...here, ...rest];
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const byName = (a: FontEntry, b: FontEntry) => collator.compare(a.family, b.family);

/** The entries whose name holds `query`, those it starts first, else in their order. */
export function matchFonts(entries: readonly FontEntry[], query: string): readonly FontEntry[] {
  const wanted = fontFamilyKey(query.trim());
  if (wanted === "") return entries;
  const starts: FontEntry[] = [];
  const holds: FontEntry[] = [];
  for (const entry of entries) {
    const at = fontFamilyKey(entry.family).indexOf(wanted);
    if (at === 0) starts.push(entry);
    else if (at > 0) holds.push(entry);
  }
  return [...starts, ...holds];
}

/** The family a `font-family` value shows as: its first name, or the value itself. */
export function shownFamily(value: string): string {
  return fontFamilyList(value)?.[0]?.name ?? value;
}

/** Whether all of `stacks` have the same first family, though their fallbacks may differ. */
export function sharesFamily(stacks: readonly (string | null)[]): boolean {
  const families = new Set(
    stacks.map((stack) => (stack === null ? null : fontFamilyKey(shownFamily(stack)))),
  );
  return families.size === 1 && !families.has(null);
}

/** The weights `value`'s first family has, in order; `null` when the app does not know it. */
export function familyWeights(
  value: string | null,
  entries: readonly FontEntry[],
): readonly number[] | null {
  const first = value === null ? undefined : fontFamilyList(value)?.[0];
  if (first === undefined || first.generic) return null;
  const key = fontFamilyKey(first.name);
  const entry = entries.find((one) => fontFamilyKey(one.family) === key);
  if (entry === undefined || entry.faces.length === 0) return null;
  return [...new Set(entry.faces.map((face) => face.weight))].toSorted((a, b) => a - b);
}

/** `name` as CSS writes a family: a quoted string. */
export function quotedFamily(name: string): string {
  return `"${name.replaceAll(/["\\]/g, (char) => `\\${char}`)}"`;
}

/**
 * The `font-family` that shows `family` in place of the one `value` means: the families after it
 * stay its fallbacks, and so do the generic ones. Nothing to keep, it falls back to `sans-serif`.
 */
export function fontStack(value: string | null, family: string): string {
  const list = (value === null ? undefined : fontFamilyList(value)) ?? [];
  const meant = list.findIndex((entry) => !entry.generic);
  const key = fontFamilyKey(family);
  const rest = list.filter(
    (entry, i) => i !== meant && (entry.generic || fontFamilyKey(entry.name) !== key),
  );
  const fallbacks = rest.map((entry) => (entry.generic ? entry.name : quotedFamily(entry.name)));
  return [quotedFamily(family), ...(fallbacks.length === 0 ? ["sans-serif"] : fallbacks)].join(
    ", ",
  );
}

const WEIGHT_NAMES: Readonly<Record<number, string>> = {
  100: "Thin",
  200: "Extra light",
  300: "Light",
  400: "Regular",
  500: "Medium",
  600: "Semibold",
  700: "Bold",
  800: "Extra bold",
  900: "Black",
};
const ALL_WEIGHTS = Object.keys(WEIGHT_NAMES).map(Number);

/** The weights to pick from with the font `value`: its family's, or all when the app knows none. */
export function weightsFor(
  value: string | null,
  entries: readonly FontEntry[],
): { value: string; label: string }[] {
  return (familyWeights(value, entries) ?? ALL_WEIGHTS).map((weight) => {
    const name = WEIGHT_NAMES[weight];
    return { value: `${weight}`, label: name === undefined ? `${weight}` : `${weight} ${name}` };
  });
}
