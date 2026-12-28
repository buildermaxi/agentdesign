import {
  type Document,
  firstNamedFamily,
  fontFamilyKey,
  type FontFaceStyle,
  fontFamilyValues,
  type NodeId,
  resolveStyleValue,
} from "@opendesign/core";

/**
 * The service `list_fonts` and `add_google_font` reach the fonts through, that writes check the
 * families they set against and start downloading, and that captures wait for (#70, #136): in the
 * app, the installed fonts the window lists and the Google Fonts cache of the main process; in the
 * tests of this package, a fake.
 */

/**
 * How long a capture waits for the downloads of the families its artboard uses before it renders:
 * past it, the text shows a fallback font and the capture says which families were still on their
 * way. Under a capture's own limit, so an agent waits at most about the sum of both.
 */
export const FONT_WAIT_MS = 15_000;

/** The most Google Fonts families `list_fonts` lists for a `query`. */
export const MAX_CATALOG_MATCHES = 50;

/**
 * How many installed and cached families `list_fonts` gives per list without `limit`, and the most
 * it takes (#129): a computer has hundreds.
 */
export const DEFAULT_FONT_LIMIT = 50;
export const MAX_FONT_LIMIT = 500;

/** A family that can be used, with its faces. */
export type ListedFamily = { family: string; faces: FontFaceStyle[] };

/** `family`, its faces as the catalog of Google Fonts writes them: `400,700i`, the `i` for italic. */
export function withCompactFaces<F extends ListedFamily>(family: F) {
  const faces = family.faces.map(
    ({ weight, style }) => `${weight}${style === "italic" ? "i" : ""}`,
  );
  return { ...family, faces: faces.join(",") };
}

export type FontList = {
  /**
   * The installed families, as Chrome lists them, by name; `null` when they could not be listed
   * (`installedError` says why).
   */
  installed: ListedFamily[] | null;
  installedError?: string;
  /** The Google Fonts families downloaded into the app's cache: they work offline. */
  cached: ListedFamily[];
};

/**
 * Why a Google family could not be added. `unknown-family`: not in the catalog the app ships.
 * `download-failed`: the font server could not be reached, or answered with something that is no
 * font. `storage-failed`: the files could not be written to the cache.
 */
export type FontFailureReason = "unknown-family" | "download-failed" | "storage-failed";
export type FontFailure = { ok: false; reason: FontFailureReason; message: string };

export type AddedFamily = {
  ok: true;
  /** The family's name as the catalog writes it: the name to use in `font-family`. */
  family: string;
  faces: FontFaceStyle[];
  /** False when the family was in the cache already: nothing was downloaded. */
  downloaded: boolean;
};

/** A family of the Google Fonts catalog the app ships: its faces, and whether it is cached. */
export type CatalogEntry = ListedFamily & { cached: boolean };

export type FontService = {
  /** The installed families and the cached ones. */
  list(): Promise<FontList>;
  /**
   * Of `families`, those neither installed nor cached, as given. Families match as CSS matches
   * them: ASCII case-insensitively.
   */
  missing(families: readonly string[]): Promise<string[]>;
  /**
   * Downloads every face of the Google Fonts family `name` (any case) into the cache, once: a
   * family already cached is not downloaded again. Never throws.
   */
  addGoogleFamily(name: string): Promise<AddedFamily | FontFailure>;
  /**
   * Starts downloading in the background, as `addGoogleFamily` does, each of `families` that is a
   * Google Fonts family of the catalog neither installed nor cached, unless its last background
   * download failed a short while ago. Returns, as given, those being downloaded now (by this call
   * or an earlier one). Does not wait for the downloads. Never throws.
   */
  fetch(families: readonly string[]): Promise<string[]>;
  /**
   * Waits until none of `families` is being downloaded, or for a bound (`FONT_WAIT_MS` in the
   * app), and returns, as given, those still being downloaded.
   */
  awaitDownloads(families: readonly string[]): Promise<string[]>;
  /**
   * The Google Fonts families of the catalog whose name holds `query` (case ignored), the one
   * named `query` first, then those it starts, then the others by name, at most
   * `MAX_CATALOG_MATCHES`; `total` counts them all. Reads the catalog the app ships: no network.
   */
  catalog(query: string): { families: CatalogEntry[]; total: number };
};

export function fontFailure(reason: FontFailureReason, message: string): FontFailure {
  return { ok: false, reason, message };
}

/**
 * A family a write set that is neither installed nor cached: the text shows a fallback font, so the
 * write says so. `missing-font`: it is nowhere; `font-downloading`: a Google Fonts family, being
 * downloaded in the background (information: captures wait for it). `nodeIds`: the nodes that use
 * it; `token`: the token whose value names it.
 */
export type FontDiagnostic = {
  reason: "missing-font" | "font-downloading";
  family: string;
  message: string;
  nodeIds?: NodeId[];
  token?: string;
};

/** Where a `font-family` value was set: on nodes, or as a token's value. */
type FontUse = { value: string; nodeId?: NodeId; token?: string };

/**
 * The font diagnostics of `uses`: one per family that is meant (the first named family of a value,
 * a token's value in every mode) and that `fonts` does not have, with the nodes or the token that
 * use it. Such a family that is a Google Fonts family starts downloading (`fetch`) and is
 * `font-downloading`; any other is `missing-font`. Generic families and fallbacks are never
 * reported, nor downloaded.
 */
export async function missingFontDiagnostics(
  doc: Pick<Document, "tokens">,
  uses: readonly FontUse[],
  fonts: FontService,
): Promise<FontDiagnostic[]> {
  /** By family key: the name first written, and where it is used. */
  const meant = new Map<string, { family: string; nodeIds: NodeId[]; tokens: string[] }>();
  for (const use of uses) {
    for (const value of fontFamilyValues(doc, use.value)) {
      const family = firstNamedFamily(value);
      if (family === undefined) continue;
      const key = fontFamilyKey(family);
      let entry = meant.get(key);
      if (entry === undefined) {
        entry = { family, nodeIds: [], tokens: [] };
        meant.set(key, entry);
      }
      if (use.nodeId !== undefined && !entry.nodeIds.includes(use.nodeId)) {
        entry.nodeIds.push(use.nodeId);
      }
      if (use.token !== undefined && !entry.tokens.includes(use.token)) {
        entry.tokens.push(use.token);
      }
    }
  }
  if (meant.size === 0) return [];
  const missingFamilies = await fonts.missing([...meant.values()].map((entry) => entry.family));
  const downloading = new Set(
    (missingFamilies.length === 0 ? [] : await fonts.fetch(missingFamilies)).map(fontFamilyKey),
  );
  // A family whose download ended between the two calls is not downloading, and not missing
  // either: asked again, only the families still missing are reported so.
  const rest = missingFamilies.filter((family) => !downloading.has(fontFamilyKey(family)));
  const missing = new Set(
    [
      ...missingFamilies.filter((family) => downloading.has(fontFamilyKey(family))),
      ...(rest.length === 0 ? [] : await fonts.missing(rest)),
    ].map(fontFamilyKey),
  );
  const diagnostics: FontDiagnostic[] = [];
  for (const [key, { family, nodeIds, tokens }] of meant) {
    if (!missing.has(key)) continue;
    const diagnostic: FontDiagnostic = downloading.has(key)
      ? {
          reason: "font-downloading",
          family,
          message:
            `The Google Fonts family \`${family}\` is being downloaded in the background: the ` +
            "canvas shows it once it is there, and screenshot, lint and the other captures wait " +
            `for it (up to ${FONT_WAIT_MS / 1000} s).`,
        }
      : missingFontDiagnostic(family);
    if (nodeIds.length > 0) diagnostic.nodeIds = nodeIds;
    const [token] = tokens;
    if (token !== undefined) diagnostic.token = token;
    diagnostics.push(diagnostic);
  }
  return diagnostics;
}

function missingFontDiagnostic(family: string): FontDiagnostic {
  return {
    reason: "missing-font",
    family,
    message:
      `The font family \`${family}\` is neither installed nor downloaded: the text shows a ` +
      "fallback font. A Google Fonts family that could not be downloaded can be asked for again " +
      "with add_google_font, which says why it fails; list_fonts with `query` lists the families " +
      "there are.",
  };
}

/**
 * The families nodes `ids` of `doc` mean: the first named family of their `font-family` and of
 * their parts of text's, a token's value in `mode` (in every mode when absent), each once (by
 * `fontFamilyKey`).
 */
export function meantFamilies(doc: Document, ids: Iterable<NodeId>, mode?: string): string[] {
  const families = new Map<string, string>();
  for (const id of ids) {
    const node = doc.nodes[id];
    if (node === undefined) continue;
    const values = [node.styles["font-family"]];
    if (node.type === "Text") {
      for (const { styles } of node.ranges ?? []) values.push(styles["font-family"]);
    }
    for (const value of values) {
      if (value === undefined) continue;
      for (const literal of valuesIn(doc, value, mode)) {
        const family = firstNamedFamily(literal);
        if (family !== undefined && !families.has(fontFamilyKey(family))) {
          families.set(fontFamilyKey(family), family);
        }
      }
    }
  }
  return [...families.values()];
}

/** The literal values `value` stands for in `mode`, or in every mode when absent. */
function valuesIn(doc: Document, value: string, mode: string | undefined): string[] {
  if (mode === undefined) return fontFamilyValues(doc, value);
  const literal = resolveStyleValue("font-family", value, doc.tokens, mode);
  return literal === undefined ? [] : [literal];
}

/**
 * Waits for the downloads of the families nodes `ids` of `doc` mean in `mode` (every mode when
 * absent: `render_modes`), and returns a `font-downloading` diagnostic for each still on its way:
 * the capture that follows shows a fallback font for it.
 */
export async function awaitFonts(
  doc: Document,
  ids: Iterable<NodeId>,
  fonts: FontService | undefined,
  mode?: string,
): Promise<FontDiagnostic[]> {
  if (fonts === undefined) return [];
  const families = meantFamilies(doc, ids, mode);
  if (families.length === 0) return [];
  const late = await fonts.awaitDownloads(families);
  return late.map((family) => ({
    reason: "font-downloading",
    family,
    message:
      `The Google Fonts family \`${family}\` was still being downloaded after ` +
      `${FONT_WAIT_MS / 1000} s: its text was rendered with a fallback font. Capture again later.`,
  }));
}

export type MemoryFontOptions = {
  /**
   * How a background download (`fetch`) of a catalog family ends: true when it is cached. Default:
   * cached at once.
   */
  download?: (family: string) => Promise<boolean>;
  /** How long `awaitDownloads` waits. Default `FONT_WAIT_MS`. */
  waitMs?: number;
};

/**
 * A font service on fixed lists, for tests: `installed` (or `null`: they could not be listed) and
 * `google`, the catalog, whose families `addGoogleFamily` caches with the faces given.
 */
export function createMemoryFontService(
  installed: readonly ListedFamily[] | null,
  google: readonly ListedFamily[] = [],
  options: MemoryFontOptions = {},
): FontService & { readonly added: string[]; readonly fetched: string[] } {
  const cached: ListedFamily[] = [];
  const added: string[] = [];
  const fetched: string[] = [];
  /** By family key: the background downloads under way. */
  const pending = new Map<string, Promise<void>>();
  const download = options.download ?? (async () => true);
  const waitMs = options.waitMs ?? FONT_WAIT_MS;
  const has = (list: readonly ListedFamily[] | null, family: string) =>
    list?.some((entry) => fontFamilyKey(entry.family) === fontFamilyKey(family)) === true;
  const inCatalog = (name: string) =>
    google.find((each) => fontFamilyKey(each.family) === fontFamilyKey(name));
  const cache = (entry: ListedFamily): boolean => {
    if (has(cached, entry.family)) return false;
    cached.push(structuredClone(entry));
    added.push(entry.family);
    return true;
  };
  return {
    added,
    fetched,
    list: async () => ({
      installed: installed === null ? null : structuredClone([...installed]),
      ...(installed === null ? { installedError: "Chrome refused to list them." } : {}),
      cached: structuredClone(cached),
    }),
    missing: async (families) =>
      families.filter((family) => !has(installed, family) && !has(cached, family)),
    async addGoogleFamily(name) {
      const entry = inCatalog(name);
      if (entry === undefined) {
        return fontFailure("unknown-family", `\`${name}\` is not a Google Fonts family.`);
      }
      const downloaded = cache(entry);
      return { ok: true, family: entry.family, faces: structuredClone(entry.faces), downloaded };
    },
    async fetch(families) {
      const downloading: string[] = [];
      for (const family of families) {
        const key = fontFamilyKey(family);
        const entry = inCatalog(family);
        if (!pending.has(key)) {
          if (entry === undefined || has(installed, family) || has(cached, family)) continue;
          fetched.push(entry.family);
          pending.set(
            key,
            download(entry.family).then(
              (ok) => {
                pending.delete(key);
                if (ok) cache(entry);
              },
              () => {
                pending.delete(key);
              },
            ),
          );
        }
        downloading.push(family);
      }
      return downloading;
    },
    async awaitDownloads(families) {
      const waits = families.flatMap((family) => pending.get(fontFamilyKey(family)) ?? []);
      if (waits.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(waits),
          new Promise((resolve) => (timer = setTimeout(resolve, waitMs))),
        ]);
        clearTimeout(timer);
      }
      return families.filter((family) => pending.has(fontFamilyKey(family)));
    },
    catalog(query) {
      const wanted = fontFamilyKey(query);
      const matches = google
        .filter(({ family }) => fontFamilyKey(family).includes(wanted))
        .map(({ family, faces }) => ({
          family,
          faces: structuredClone(faces),
          cached: has(cached, family),
        }));
      return {
        families: sortMatches(matches, wanted).slice(0, MAX_CATALOG_MATCHES),
        total: matches.length,
      };
    },
  };
}

/**
 * `matches` of `wanted` (a family key) in the order `list_fonts` gives them: the family named
 * `wanted`, then those whose name starts with it, then the others, each group by name.
 */
export function sortMatches<T extends { family: string }>(
  matches: readonly T[],
  wanted: string,
): T[] {
  const rank = ({ family }: T) => {
    const key = fontFamilyKey(family);
    return key === wanted ? 0 : key.startsWith(wanted) ? 1 : 2;
  };
  return matches.toSorted(
    (a, b) => rank(a) - rank(b) || (a.family < b.family ? -1 : a.family > b.family ? 1 : 0),
  );
}
