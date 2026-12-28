import {
  type CachedFontFace,
  type Document,
  fontFamilyKey,
  fontFamilyList,
  fontFamilyValues,
  type InstalledFonts,
  isGoogleFamilyName,
  MAX_FONT_NAME_LENGTH,
  MAX_INSTALLED_FACES,
  MAX_USED_FAMILIES,
  type Patch,
} from "@opendesign/core";

/**
 * Fonts on the canvas (#70, #136): the installed fonts, listed through Chrome's Local
 * Font Access, and the faces of the Google Fonts cache, registered with the `FontFace` API for the
 * families the document uses. The document has no stylesheet: this is the only way a face of the
 * cache reaches the scene.
 */

/** What `queryLocalFonts` gives of a face (Local Font Access). */
type LocalFontData = { family: string; style: string };
type LocalFontAccess = { queryLocalFonts?: () => Promise<readonly LocalFontData[]> };

/** Lists the installed fonts with Local Font Access. Never rejects: a refusal is a result. */
export async function listInstalledFonts(view: object | null): Promise<InstalledFonts> {
  const query = (view as LocalFontAccess | null)?.queryLocalFonts;
  if (typeof query !== "function") {
    return { ok: false, message: "This window cannot list the installed fonts." };
  }
  try {
    const fonts = await query.call(view);
    const faces = fonts
      .map(({ family, style }) => ({ family, style }))
      .filter(
        ({ family, style }) =>
          typeof family === "string" &&
          typeof style === "string" &&
          family !== "" &&
          style !== "" &&
          family.length <= MAX_FONT_NAME_LENGTH &&
          style.length <= MAX_FONT_NAME_LENGTH,
      )
      .slice(0, MAX_INSTALLED_FACES);
    return { ok: true, faces };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The part of a `FontFaceSet` the registry uses: `document.fonts`. */
export type FontSet = { add(face: FontFace): unknown };
/** Makes a `FontFace`: `new FontFace(...)` of the page. */
export type MakeFontFace = (
  family: string,
  source: string,
  descriptors: { weight: string; style: string },
) => FontFace;

export type FontRegistry = {
  /** The faces of the cache, as the main process last sent them. */
  setFaces(faces: readonly CachedFontFace[]): void;
  /** Registers the faces of `family` too, to show its name in it: the font picker lists it. */
  preview(family: string): void;
  /** The open document, read again for the families it uses. */
  setDocument(doc: Document | null): void;
  /** After a change: read again only if `patches` may change the families used. */
  changed(doc: Document, patches: readonly Patch[]): void;
  /** The keys (`fontFamilyKey`) of the families with a face whose file did not load. */
  failed(): ReadonlySet<string>;
  /** Asks again for those files. */
  retry(): void;
};

/**
 * Registers in `fonts` each face of the cache whose family the document uses (in a style, a part
 * of a text or a token, fallbacks included), once. A face loads only when the scene needs it; one
 * registered for a document stays for the next: it changes nothing where its family is not used.
 * Reports to `onMeant` the families the document means that may be Google Fonts families (the
 * first named family of each value, `isGoogleFamilyName`): all of them when a document is set (a
 * file opened again may download what failed before), then, after a change, only those it brings
 * (one removed asks for nothing; brought back, it is new again). The main process downloads those
 * the app lacks.
 */
export function createFontRegistry(
  fonts: FontSet,
  make: MakeFontFace,
  onMeant: (families: string[]) => void = () => {},
  /** Where the file of a face loads from, by its source (`font://<hash>`). */
  urlOf: (source: string) => string = (source) => source,
  /** Called once the file of a face did not load: its texts show in the next family. */
  onFailed: () => void = () => {},
): FontRegistry {
  let faces: readonly CachedFontFace[] = [];
  let used = new Set<string>();
  /** The keys of the families the font picker showed. */
  const previewed = new Set<string>();
  /** The keys of the families the document meant when last read. */
  let meantBefore = new Set<string>();
  /** What each `font-family` value seen names: values repeat across nodes. */
  const parsed = new Map<string, { keys: readonly string[]; meant: string | undefined }>();
  const registered = new Set<string>();
  /** Of `registered`, those whose file did not load, and the key of their family. */
  const failed = new Map<string, string>();

  const parse = (value: string) => {
    let entry = parsed.get(value);
    if (entry === undefined) {
      const named = (fontFamilyList(value) ?? []).filter((each) => !each.generic);
      const [first] = named;
      entry = {
        keys: named.map((each) => fontFamilyKey(each.name)),
        meant: first !== undefined && isGoogleFamilyName(first.name) ? first.name : undefined,
      };
      parsed.set(value, entry);
    }
    return entry;
  };

  const register = () => {
    for (const face of faces) {
      // One file may hold several faces (a variable font): each is its own `FontFace`.
      const id = `${face.src} ${face.family} ${face.weight} ${face.style}`;
      const key = fontFamilyKey(face.family);
      if (registered.has(id) || !(used.has(key) || previewed.has(key))) continue;
      registered.add(id);
      const made = make(face.family, `url("${urlOf(face.src)}")`, {
        weight: String(face.weight),
        style: face.style,
      });
      fonts.add(made);
      // Settled only once a text needs the face: this does not load it.
      Promise.resolve(made.loaded).catch(() => {
        failed.set(id, key);
        onFailed();
      });
    }
  };

  /** `whole`: the document was set, so every family it means is reported. */
  const read = (doc: Document | null, whole: boolean) => {
    used = new Set();
    if (doc === null) {
      meantBefore = new Set();
      return;
    }
    /** By key: the families meant. */
    const meant = new Map<string, string>();
    const add = (value: string) => {
      const entry = parse(value);
      for (const key of entry.keys) used.add(key);
      if (entry.meant !== undefined) meant.set(fontFamilyKey(entry.meant), entry.meant);
    };
    // A style may name tokens beside families (`var(--body), serif`): read in each mode.
    const addStyle = (value: string | undefined) => {
      if (value !== undefined) for (const literal of fontFamilyValues(doc, value)) add(literal);
    };
    for (const node of Object.values(doc.nodes)) {
      addStyle(node.styles["font-family"]);
      if (node.type !== "Text") continue;
      for (const { styles } of node.ranges ?? []) addStyle(styles["font-family"]);
    }
    for (const token of Object.values(doc.tokens.items)) {
      if (token.type !== "fontFamily") continue;
      for (const value of Object.values(token.values)) add(value);
    }
    const brought = [...meant].filter(([key]) => whole || !meantBefore.has(key));
    meantBefore = new Set(meant.keys());
    if (brought.length > 0) {
      onMeant(brought.map(([, family]) => family).slice(0, MAX_USED_FAMILIES));
    }
  };

  return {
    setFaces(next) {
      faces = next;
      register();
    },
    preview(family) {
      const key = fontFamilyKey(family);
      if (previewed.has(key)) return;
      previewed.add(key);
      register();
    },
    setDocument(doc) {
      read(doc, true);
      register();
    },
    changed(doc, patches) {
      // A style, a part of a text's, a token, or a node added whole: text and order do not
      // change the families.
      const may = patches.some(
        ({ path }) =>
          path[0] === "tokens" ||
          (path[0] === "nodes" &&
            (path.length === 2 || path[2] === "styles" || path[2] === "ranges")),
      );
      if (!may) return;
      read(doc, false);
      register();
    },
    failed: () => new Set(failed.values()),
    retry() {
      for (const id of failed.keys()) registered.delete(id);
      failed.clear();
      register();
    },
  };
}
