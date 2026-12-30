import {
  assetHash,
  type ChosenImage,
  type CopiedLayers,
  type Document,
  findDeclarationImages,
  findImageSources,
  fitLayers,
  getDescendants,
  type InsertHtmlOutput,
  isBeingRead,
  isSvgSource,
  listAssetReferences,
  MAX_IMAGE_BYTES,
  MAX_RESOLVED_IMAGES,
  type NodeId,
  readCopiedLayers,
  readImageHeader,
  replaceImageSources,
  type ResolvedImage,
  type Timers,
  type Tokens,
} from "@opendesign/core";
import { readPasted } from "./clipboard.ts";
import type { HumanSession } from "./app.ts";
import type { Editor, InsertedImage, InsertPlace } from "./editor.ts";
import { fromBase64, LACK_WORDS } from "./layer-copy.ts";
import { imageUsers, missingFonts, shownInstead } from "./missing-resources.ts";

/** What the canvas says about what was dropped or pasted on it (#171), until it is closed. */
export type CanvasMessage = {
  title: string;
  /** What was refused or left out, one line each. */
  lines: readonly string[];
};

/** The open document an insertion goes to: another one, or none, by the time it is ready drops it. */
export type InsertTarget = {
  /** The same when the document is shown again, after another one. */
  readonly generation: number;
  readonly session: { readonly document: Document } & Pick<HumanSession, "opening">;
  editor: Editor;
};

export type InserterHost = {
  /** The open document, the same object as long as it is open; `null` for none. */
  target(): InsertTarget | null;
  /** Adds an image's bytes to the library. */
  addImage(bytes: Uint8Array<ArrayBuffer>): Promise<ChosenImage>;
  /** Asks the human for an image file, added to the library. */
  chooseImage(): Promise<ChosenImage>;
  /** Adds the outside images of pasted HTML to the library: one result per source. */
  resolveImages(sources: string[]): Promise<ResolvedImage[]>;
  /** The layers of the open document that copy `id` was made from, if it was in this page. */
  copiedAs(id: string): readonly NodeId[];
  /** Copy `id` once its images are read, as the clipboard's HTML; `null` when they never will be. */
  wholeCopy(id: string): Promise<string | null>;
  /** Whether a font family shows here now: installed, or downloaded. */
  hasFont(family: string): boolean;
  /** Shows `message` over the canvas, instead of the last one; `null` takes it away. */
  say(message: CanvasMessage | null): void;
  timers: Timers;
};

/** What is said of one insertion, while more may be found out about it or it still shows. */
type Telling = { target: InsertTarget; message: CanvasMessage | null; done: boolean };

/** Brings images and markup from outside to the canvas: dropped, pasted or picked. */
export type Inserter = {
  drop(files: readonly File[], place: InsertPlace | null): Promise<void>;
  paste(data: DataTransfer): Promise<void>;
  placeImage(): Promise<void>;
};

/** How long an insertion takes before the canvas says that images are being added. */
export const INSERT_WAIT_MS = 400;
/** Between two looks at whether the server has what was pasted. */
const ANSWER_LOOK_MS = 250;
/** How long a font is waited for before it is said to be missing: its server may be downloading it. */
export const FONT_WAIT_MS = 5_000;
/** The most tokens a line names. */
const MAX_NAMED_TOKENS = 20;
/** The most lines a message has: past them, it says how many more. */
const MAX_LINES = 50;
/** The most characters of an image's source a line quotes: a `data:` URL is its whole image. */
const SOURCE_CHARS = 80;
/** The first bytes of a file, enough to tell what it is: the rest of a video is never read. */
const HEAD_BYTES = 4096;

const PASTED_WITH_CHANGES = "Pasted with changes";
const IMAGE_FORMATS = "PNG, JPEG, WebP, GIF or AVIF";

export function createInserter(host: InserterHost): Inserter {
  /** The insertions something is said of: one never takes away what another lost. */
  const tellings = new Set<Telling>();
  /** What the last copy pasted became: pasted again, it goes beside it. */
  let pastedAs: { id: string; generation: number; nodes: readonly NodeId[] } | null = null;

  /** Runs an insertion in `target`: what was said of those that are over goes. */
  async function inserting(
    target: InsertTarget,
    run: (telling: Telling) => Promise<void>,
  ): Promise<void> {
    for (const one of tellings) if (one.done || one.target !== target) tellings.delete(one);
    const telling: Telling = { target, message: null, done: false };
    tellings.add(telling);
    say(telling, null);
    try {
      await run(telling);
    } finally {
      telling.done = true;
    }
  }

  /** Says `message` of an insertion, with what is still said of the others. */
  function say(telling: Telling, message: CanvasMessage | null): void {
    telling.message = message;
    if (host.target() !== telling.target) return;
    const all = [...tellings].flatMap((one) => one.message ?? []);
    const lost = all.filter(({ lines }) => lines.length > 0);
    const [first] = lost;
    if (first === undefined) return host.say(all.at(-1) ?? null);
    const title = lost.every((one) => one.title === first.title)
      ? first.title
      : PASTED_WITH_CHANGES;
    host.say({ title, lines: capped([...new Set(lost.flatMap(({ lines }) => lines))]) });
  }

  /** The outcome of `work`, the canvas saying that images are being added if it takes a while. */
  async function waiting<T>(telling: Telling, work: Promise<T>): Promise<T> {
    const timer = host.timers.setTimeout(
      () => say(telling, { title: "Adding images…", lines: [] }),
      INSERT_WAIT_MS,
    );
    try {
      return await work;
    } finally {
      host.timers.clearTimeout(timer);
    }
  }

  /**
   * Waits for the images whose size says where artboards go (`Editor.readImageSizes`). False when
   * the document is no longer the open one.
   */
  async function sized(
    telling: Telling,
    place: InsertPlace,
    pasted?: { html: string; added: ReadonlyMap<string, string> },
  ): Promise<boolean> {
    const { target } = telling;
    const reading = target.editor.readImageSizes(place, pasted);
    if (reading !== null) await waiting(telling, reading);
    return host.target() === target;
  }

  /** Inserts what was added of `files` at `place`, and says what was not, and why. */
  async function insertFiles(
    files: readonly File[],
    place: InsertPlace,
    telling: Telling,
  ): Promise<void> {
    const { target } = telling;
    const results = await waiting(telling, Promise.all(files.map(addFile)));
    if (host.target() !== target || !(await sized(telling, place))) return;
    const images: InsertedImage[] = [];
    const lines: string[] = [];
    for (const result of results) {
      if (result.ok) images.push({ src: result.src, width: result.width, height: result.height });
      else if (result.reason === "failed") lines.push(result.message);
    }
    let count = lines.length;
    if (images.length > 0) {
      const run = target.editor.insertImages(place, images);
      if (!run.ok) {
        lines.push(run.message);
        count += images.length;
      }
    }
    if (lines.length === 0) say(telling, null);
    else if (files.length === 1) say(telling, { title: "The image was not added", lines });
    else say(telling, { title: `${count} of ${files.length} files were not added`, lines });
  }

  async function addFile(file: File): Promise<ChosenImage> {
    const failed = (why: string): ChosenImage => ({
      ok: false,
      reason: "failed",
      // An image copied from another app is a file with a made up name.
      message: file.name === "" ? why : `“${file.name}”: ${why}`,
    });
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      // Its content says what it is, as for the library, never its name or its type.
      const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
      const header = readImageHeader(head);
      if (!header.ok && header.reason === "unsupported-type") {
        return failed(
          isSvgSource(head) || file.type === "image/svg+xml"
            ? "an SVG is not an image of the library. Copy its markup and paste it instead."
            : `not an image. The canvas takes ${IMAGE_FORMATS} files.`,
        );
      }
      if (file.size > MAX_IMAGE_BYTES) {
        return failed(`larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
      }
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      // A folder, or a file that went away.
      return failed("it could not be read.");
    }
    const added = await host.addImage(bytes);
    return added.ok || added.reason !== "failed" ? added : failed(added.message);
  }

  /** Imports `html` at `place`, its images added first, and says what was not kept as written. */
  async function insertMarkup(html: string, place: InsertPlace, telling: Telling): Promise<void> {
    const { target } = telling;
    const { tokens } = target.session.document;
    const sources = findImageSources(html, tokens);
    const asked = sources.slice(0, MAX_RESOLVED_IMAGES);
    const results = asked.length === 0 ? [] : await waiting(telling, host.resolveImages(asked));
    if (host.target() !== target) return;
    const added = new Map<string, string>();
    const failures = new Map<string, string>();
    for (const [i, source] of sources.entries()) {
      const result = results[i];
      if (result?.ok === true) added.set(source, result.src);
      else failures.set(source, result?.message ?? "One paste adds no more images.");
    }
    if (!(await sized(telling, place, { html, added }))) return;
    // Read again: they may have changed while the images were added.
    const now = target.session.document.tokens;
    const run = target.editor.insertMarkup(place, {
      html: replaceImageSources(html, added, now),
      notAdded: [...failures.keys()],
    });
    if (!run.ok) {
      say(telling, { title: "It was not pasted", lines: [run.message] });
      return;
    }
    const { nodeIds, diagnostics } = run.output;
    const lines = [
      ...[...failures].map(([source, why]) => `Image ${quoteSource(source)} was not added: ${why}`),
      ...diagnosticLines(diagnostics, failures, now),
    ];
    if (nodeIds.length === 0) {
      say(telling, { title: "Nothing of it can be pasted here", lines });
      return;
    }
    const sayChanges = () =>
      say(telling, lines.length === 0 ? null : { title: PASTED_WITH_CHANGES, lines: [...lines] });
    sayChanges();
    const isOver = () => host.target() !== target;
    if (!(await answered(target, isOver))) return;
    const { length: missing } = await target.editor.missingImages(nodeIds, new Set(added.values()));
    if (missing === 0 || isOver()) return;
    const [what, places] =
      missing === 1
        ? ["An image is", "its place is"]
        : [`${missing} images are`, "their places are"];
    lines.unshift(`${what} not in the library of this design's project: ${places} empty.`);
    sayChanges();
  }

  /** What the layers of copy `id` are here: pasted while they are selected, it goes beside them. */
  const ownNodes = (id: string) => [
    ...host.copiedAs(id),
    ...(pastedAs?.id === id && pastedAs.generation === host.target()?.generation
      ? pastedAs.nodes
      : []),
  ];

  const pause = () =>
    new Promise<void>((resolve) => host.timers.setTimeout(resolve, ANSWER_LOOK_MS));

  /**
   * Waits for the server to have what was inserted: only then does it give an image of it. While it is
   * away, it gives none, which says nothing of its library. False once it is `isOver`.
   */
  async function answered(target: InsertTarget, isOver: () => boolean): Promise<boolean> {
    while (target.session.opening()?.unanswered !== false) {
      // oxlint-disable-next-line no-await-in-loop -- looked at again a moment later
      await pause();
      if (isOver()) return false;
    }
    return true;
  }

  /**
   * Adds the images of `copied` to the library, one after the other as a server takes few at once,
   * but for those `there`, which the design shows already. By reference: what each was added from, and
   * why others were not.
   */
  async function addCopied({ images }: CopiedLayers, there: ReadonlySet<string>) {
    const added = new Map<string, string>();
    const refused = new Map<string, string>();
    for (const [hash, image] of images) {
      const src = `asset://${hash}`;
      if (there.has(src)) continue;
      if ("lacks" in image) {
        refused.set(hash, `did not come: ${LACK_WORDS[image.lacks]}.`);
        continue;
      }
      const bytes = fromBase64(image.data);
      const header = bytes === null ? null : readImageHeader(bytes);
      if (bytes === null || header?.ok !== true) {
        refused.set(hash, "was not added: what was copied is no image.");
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const result = await host.addImage(bytes);
      if (!result.ok) refused.set(hash, `was not added: ${result.message}`);
      // The library names it by its bytes: another name is another image.
      else if (result.src !== src) refused.set(hash, "was not added: it is another image.");
      else added.set(`data:${header.type};base64,${image.data}`, src);
    }
    return { added, refused };
  }

  /** Pastes layers copied from this design or another, and says what of them could not come. */
  async function insertLayers(
    copied: CopiedLayers,
    place: InsertPlace,
    telling: Telling,
  ): Promise<void> {
    const { target } = telling;
    const isOver = () => host.target() !== target;
    /** Named by the design, though its library lacks them. */
    let lacking: string[] = [];
    const { added, refused } = await waiting(
      telling,
      (async () => {
        const named = listAssetReferences(target.session.document).filter((src) =>
          copied.images.has(assetHash(src) ?? ""),
        );
        lacking = await target.editor.notLoading(named);
        const there = new Set(named.filter((src) => !lacking.includes(src)));
        const needed = [...copied.images.keys()].some((hash) => !there.has(`asset://${hash}`));
        if (needed && isBeingRead(copied)) {
          const whole = readCopiedLayers(await host.wholeCopy(copied.id));
          if (typeof whole === "object" && whole.id === copied.id) copied = whole;
        }
        return addCopied(copied, there);
      })(),
    );
    if (isOver()) return;
    // Those layers were there before, with an empty place.
    if ([...added.values()].some((src) => lacking.includes(src))) target.editor.reloadImages();
    if (!(await sized(telling, place, { html: copied.html, added }))) return;
    // Read now: they may have changed while the images were added.
    const { tokens } = target.session.document;
    const fitted = fitLayers(copied, tokens, target.editor.shownMode());
    const run = target.editor.insertMarkup(place, { html: fitted.html, notAdded: [] });
    if (!run.ok) {
      say(telling, { title: "It was not pasted", lines: [run.message] });
      return;
    }
    const { nodeIds, diagnostics } = run.output;
    const lines = diagnosticLines(diagnostics, new Map(), tokens);
    if (nodeIds.length === 0) {
      say(telling, { title: "Nothing of it can be pasted here", lines });
      return;
    }
    pastedAs = { id: copied.id, generation: target.generation, nodes: nodeIds };
    if (fitted.taken.length > 0) {
      lines.push(
        `This design has its own value for ${tokenNames(fitted.taken)}: the layers have it now.`,
      );
    }
    if (fitted.flattened.length > 0) {
      lines.push(
        `This design has no ${tokenNames(fitted.flattened)}: the layers have the value of the mode ` +
          `“${copied.mode}”, and not those of the others.`,
      );
    }
    const sayWith = (missing: readonly string[]) => {
      const all = [...missing, ...lines];
      say(telling, all.length === 0 ? null : { title: PASTED_WITH_CHANGES, lines: all });
    };
    sayWith([]);
    if (!(await answered(target, isOver))) return;
    const missing = await target.editor.missingImages(nodeIds, new Set(added.values()));
    if (isOver()) return;
    const hashes = missing.flatMap((src) => assetHash(src) ?? []);
    const lost = Array.from(
      imageUsers(target.session.document, hashes),
      ([hash, users]) =>
        `The image of ${users} ${refused.get(hash) ?? "is not in the library of this design's project."} ` +
        "Its place is empty.",
    );
    if (lost.length > 0) sayWith(lost);
    const fonts = await fontsLacking(target, nodeIds, isOver);
    if (fonts.length > 0) sayWith([...lost, ...fonts]);
  }

  /** A line for each font of `nodeIds` that is still not here after a while. */
  async function fontsLacking(
    target: InsertTarget,
    nodeIds: readonly NodeId[],
    isOver: () => boolean,
  ): Promise<string[]> {
    for (let waited = 0; ; waited += ANSWER_LOOK_MS) {
      const { document } = target.session;
      const pasted = nodeIds.flatMap((id) => [id, ...getDescendants(document, id)]);
      const nodes = Object.fromEntries(
        pasted.flatMap((id) => {
          const node = document.nodes[id];
          return node === undefined ? [] : [[id, node]];
        }),
      );
      const lacking = missingFonts({ ...document, nodes }, host.hasFont);
      if (lacking.length === 0) return [];
      if (waited >= FONT_WAIT_MS) {
        return lacking.map(
          (font) =>
            `The font “${font.family}” is not on this computer, nor downloaded for this design: ` +
            shownInstead(font),
        );
      }
      // oxlint-disable-next-line no-await-in-loop -- looked at again a moment later
      await pause();
      if (isOver()) return [];
    }
  }

  return {
    async drop(files, place) {
      const target = host.target();
      if (target === null) return;
      if (place === null) {
        host.say({ title: "The image was not added", lines: ["Nothing here can hold an image."] });
        return;
      }
      await inserting(target, (telling) => insertFiles(files, place, telling));
    },
    async paste(data) {
      // Before anything waits: the clipboard's data is there during its event only.
      const pasted = readPasted(data);
      const target = host.target();
      const layers =
        pasted.kind === "layers"
          ? { artboards: pasted.layers.artboards, own: ownNodes(pasted.layers.id) }
          : undefined;
      const place = target?.editor.insertPlace(layers) ?? null;
      if (target === null || place === null) return;
      await inserting(target, async (telling) => {
        if (pasted.kind === "layers") await insertLayers(pasted.layers, place, telling);
        else if (pasted.kind === "unreadable-layers") {
          say(telling, {
            title: "The copied layers cannot be read",
            lines: ["They may come from another version of agentdesign."],
          });
        } else if (pasted.kind === "images") await insertFiles(pasted.files, place, telling);
        else if (pasted.kind === "markup") await insertMarkup(pasted.html, place, telling);
        else say(telling, { title: "The clipboard has no layer, image, SVG or HTML", lines: [] });
      });
    },
    async placeImage() {
      const target = host.target();
      const place = target?.editor.insertPlace() ?? null;
      if (target === null || place === null) return;
      await inserting(target, async (telling) => {
        const failed = (why: string) =>
          say(telling, { title: "The image was not added", lines: [why] });
        const chosen = await host.chooseImage();
        if (host.target() !== target) return;
        if (!chosen.ok) {
          if (chosen.reason === "failed") failed(chosen.message);
          return;
        }
        if (!(await sized(telling, place))) return;
        const { src, width, height } = chosen;
        const run = target.editor.insertImages(place, [{ src, width, height }]);
        if (run.ok) say(telling, null);
        else failed(run.message);
      });
    },
  };
}

/**
 * The import's diagnostics as lines, each once with how many times it came. One about a background
 * whose image is in `failures` is left out: the image's own line says why.
 */
function diagnosticLines(
  diagnostics: InsertHtmlOutput["diagnostics"],
  failures: ReadonlyMap<string, string>,
  tokens: Tokens,
): string[] {
  const counts = new Map<string, number>();
  for (const diagnostic of diagnostics) {
    if (
      failures.size > 0 &&
      "property" in diagnostic &&
      diagnostic.property !== undefined &&
      diagnostic.value !== undefined &&
      findDeclarationImages(diagnostic.property, diagnostic.value, tokens).some((url) =>
        failures.has(url),
      )
    ) {
      continue;
    }
    counts.set(diagnostic.message, (counts.get(diagnostic.message) ?? 0) + 1);
  }
  return Array.from(counts, ([line, count]) => (count === 1 ? line : `${line} (${count} times)`));
}

function tokenNames(names: readonly string[]): string {
  const more = names.length - MAX_NAMED_TOKENS;
  const shown = names.slice(0, MAX_NAMED_TOKENS).join(", ") + (more > 0 ? ` and ${more} more` : "");
  return names.length === 1 ? `the token ${shown}` : `the tokens ${shown}`;
}

function capped(lines: readonly string[]): string[] {
  if (lines.length <= MAX_LINES) return [...lines];
  return [...lines.slice(0, MAX_LINES), `And ${lines.length - MAX_LINES} more.`];
}

function quoteSource(source: string): string {
  return `“${source.length > SOURCE_CHARS ? `${source.slice(0, SOURCE_CHARS)}…` : source}”`;
}
