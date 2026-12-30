import {
  type CachedFontFace,
  type Document,
  fontFamilyKey,
  fontFamilyList,
  fontFamilyValues,
  nodeFontFamilies,
  type NodeId,
  nodeNameIn,
} from "@opendesign/core";
import { quotedFamily } from "./font-list.ts";
import type { CanvasMessage } from "./insert.ts";

/**
 * What a design uses that this page cannot show (#266), so that whoever looks at it knows it is not
 * the design's own doing: a font that is neither installed here nor downloaded, an image the host's
 * library lacks.
 */

/**
 * A family the design means and what shows in its place, `null` for the browser's own choice.
 * `failed`: the server lists it, but its file did not load.
 */
export type MissingFont = { family: string; shownAs: string | null; failed: boolean };

/** The most layers named for one missing image. */
const MAX_NAMED = 3;

/**
 * The families meant (the first of a value that is not generic) that are not `known`, or have a file
 * that `failed` to load (by key), each once, with the next of its value that shows. In every mode: another one is a click away.
 */
export function missingFonts(
  doc: Document,
  known: (family: string) => boolean,
  failed: ReadonlySet<string> = new Set(),
): MissingFont[] {
  // A family with a file that failed shows in the next one, even where it is installed.
  const has = (family: string) => !failed.has(fontFamilyKey(family)) && known(family);
  const values = new Set<string>();
  for (const node of Object.values(doc.nodes)) {
    for (const value of nodeFontFamilies(node)) {
      for (const one of fontFamilyValues(doc, value)) values.add(one);
    }
  }
  const missing = new Map<string, MissingFont>();
  for (const value of values) {
    const list = fontFamilyList(value) ?? [];
    const at = list.findIndex((entry) => !entry.generic);
    const meant = list[at];
    // A generic family before it is what shows, wherever the design is opened.
    if (meant === undefined || at > 0 || has(meant.name)) continue;
    const shown = list.slice(1).find((entry) => entry.generic || has(entry.name));
    const key = fontFamilyKey(meant.name);
    if (!missing.has(key)) {
      missing.set(key, {
        family: meant.name,
        shownAs: shown?.name ?? null,
        failed: failed.has(key),
      });
    }
  }
  return [...missing.values()].toSorted((a, b) => a.family.localeCompare(b.family));
}

/** The layers that show each of the images `hashes`, by hash, as a person reads them; `""` for none. */
export function imageUsers(doc: Document, hashes: readonly string[]): Map<string, string> {
  if (hashes.length === 0) return new Map();
  const users = new Map<string, Set<NodeId>>(hashes.map((hash) => [hash, new Set()]));
  for (const [id, node] of Object.entries(doc.nodes)) {
    const shown = [node.type === "Image" ? node.src : "", ...Object.values(node.styles)].join(" ");
    for (const [, hash = ""] of shown.matchAll(ASSET)) users.get(hash)?.add(id);
  }
  return new Map([...users].map(([hash, ids]) => [hash, namesOf(doc, [...ids])]));
}

const ASSET = /asset:\/\/([0-9a-f]{64})/g;

function namesOf(doc: Document, ids: readonly NodeId[]): string {
  const names = [...new Set(ids.map((id) => `“${nodeNameIn(doc, id)}”`))];
  const more = names.length - MAX_NAMED;
  return names.slice(0, MAX_NAMED).join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** What the texts of a missing font look like. */
export const shownInstead = ({ shownAs }: MissingFont) =>
  `its text shows in ${shownAs === null ? "the browser's own font" : `“${shownAs}”`} and may wrap differently.`;

/** What is missing as a message for the person, `null` when nothing is. */
export function describeMissing(
  doc: Document,
  fonts: readonly MissingFont[],
  images: readonly string[],
): CanvasMessage | null {
  const lines = fonts.map(
    (font) =>
      (font.failed
        ? `The file of the font “${font.family}” did not load from the server: `
        : `The font “${font.family}” is not on this computer, nor downloaded on the server: `) +
      shownInstead(font),
  );
  for (const named of imageUsers(doc, images).values()) {
    // Named by a change that came since: the next look says it.
    if (named === "") continue;
    lines.push(`An image of ${named} is not in the server's image library: its place is empty.`);
  }
  return lines.length === 0 ? null : { title: "Some of this design cannot show here", lines };
}

/** Whether a family shows here: a downloaded one, or an installed one. */
export function familyCheck(
  faces: readonly CachedFontFace[],
  installed: (family: string) => boolean,
): (family: string) => boolean {
  const cached = new Set(faces.map(({ family }) => fontFamilyKey(family)));
  return (family) => cached.has(fontFamilyKey(family)) || installed(family);
}

/** Wide and narrow letters: two fonts seldom give them all the same width. */
const PROBE_TEXT = "mmmMMMwwwWWWlliiI1|@#0OQ";
const PROBE_FONT_PX = 72;
/** Two families that never have the same widths: a font is one of them at most. */
const PROBE_BASES = ["monospace", "serif"] as const;

/**
 * Whether the browser has a family of its own, told by the width of a text: a page may not list the
 * installed fonts. Asked with each base behind it, a family that is not there is the base.
 */
export function installedProbe(dom: globalThis.Document): (family: string) => boolean {
  const context = dom.createElement("canvas").getContext?.("2d") ?? null;
  const known = new Map<string, boolean>();
  const width = (font: string) => {
    if (context === null) return 0;
    context.font = `${PROBE_FONT_PX}px ${font}`;
    return context.measureText(PROBE_TEXT).width;
  };
  return (family) => {
    let found = known.get(family);
    if (found === undefined) {
      const quoted = quotedFamily(family);
      // With no canvas to measure on, nothing is said rather than something wrong.
      found =
        context === null || PROBE_BASES.some((base) => width(`${quoted}, ${base}`) !== width(base));
      known.set(family, found);
    }
    return found;
  };
}
