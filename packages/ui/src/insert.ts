import {
  type ChosenImage,
  type Document,
  findDeclarationImages,
  findImageSources,
  type InsertHtmlOutput,
  isSvgSource,
  MAX_IMAGE_BYTES,
  MAX_RESOLVED_IMAGES,
  readImageHeader,
  replaceImageSources,
  type ResolvedImage,
  type Timers,
  type Tokens,
} from "@opendesign/core";
import { readPasted } from "./clipboard.ts";
import type { HumanSession } from "./app.ts";
import type { Editor, InsertedImage, InsertPlace } from "./editor.ts";

/** What the canvas says about what was dropped or pasted on it (#171), until it is closed. */
export type CanvasMessage = {
  title: string;
  /** What was refused or left out, one line each. */
  lines: readonly string[];
};

/** The open document an insertion goes to: another one, or none, by the time it is ready drops it. */
export type InsertTarget = {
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
  /** Shows `message` over the canvas, instead of the last one; `null` takes it away. */
  say(message: CanvasMessage | null): void;
  timers: Timers;
};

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
/** The most lines a message has: past them, it says how many more. */
const MAX_LINES = 50;
/** The most characters of an image's source a line quotes: a `data:` URL is its whole image. */
const SOURCE_CHARS = 80;
/** The first bytes of a file, enough to tell what it is: the rest of a video is never read. */
const HEAD_BYTES = 4096;

const PASTED_WITH_CHANGES = "Pasted with changes";
const IMAGE_FORMATS = "PNG, JPEG, WebP, GIF or AVIF";

export function createInserter(host: InserterHost): Inserter {
  /** The last insertion: what an earlier one finds out late is no longer said. */
  let last = 0;

  /** The outcome of `work`, the canvas saying that images are being added if it takes a while. */
  async function waiting<T>(work: Promise<T>): Promise<T> {
    const timer = host.timers.setTimeout(
      () => host.say({ title: "Adding images…", lines: [] }),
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
    target: InsertTarget,
    place: InsertPlace,
    pasted?: { html: string; added: ReadonlyMap<string, string> },
  ): Promise<boolean> {
    const reading = target.editor.readImageSizes(place, pasted);
    if (reading !== null) await waiting(reading);
    return host.target() === target;
  }

  /** Inserts what was added of `files` at `place`, and says what was not, and why. */
  async function insertFiles(
    files: readonly File[],
    place: InsertPlace,
    target: InsertTarget,
  ): Promise<void> {
    last += 1;
    host.say(null);
    const results = await waiting(Promise.all(files.map(addFile)));
    if (host.target() !== target || !(await sized(target, place))) return;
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
    if (lines.length === 0) host.say(null);
    else if (files.length === 1) host.say({ title: "The image was not added", lines });
    else host.say({ title: `${count} of ${files.length} files were not added`, lines });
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
  async function insertMarkup(
    html: string,
    place: InsertPlace,
    target: InsertTarget,
  ): Promise<void> {
    const insertion = ++last;
    host.say(null);
    const { tokens } = target.session.document;
    const sources = findImageSources(html, tokens);
    const asked = sources.slice(0, MAX_RESOLVED_IMAGES);
    const results = asked.length === 0 ? [] : await waiting(host.resolveImages(asked));
    if (host.target() !== target) return;
    const added = new Map<string, string>();
    const failures = new Map<string, string>();
    for (const [i, source] of sources.entries()) {
      const result = results[i];
      if (result?.ok === true) added.set(source, result.src);
      else failures.set(source, result?.message ?? "One paste adds no more images.");
    }
    if (!(await sized(target, place, { html, added }))) return;
    // Read again: they may have changed while the images were added.
    const now = target.session.document.tokens;
    const run = target.editor.insertMarkup(place, {
      html: replaceImageSources(html, added, now),
      notAdded: [...failures.keys()],
    });
    if (!run.ok) {
      host.say({ title: "It was not pasted", lines: [run.message] });
      return;
    }
    const { nodeIds, diagnostics } = run.output;
    const lines = [
      ...[...failures].map(([source, why]) => `Image ${quoteSource(source)} was not added: ${why}`),
      ...diagnosticLines(diagnostics, failures, now),
    ];
    if (nodeIds.length === 0) {
      host.say({ title: "Nothing of it can be pasted here", lines: capped(lines) });
      return;
    }
    const sayChanges = () =>
      host.say(lines.length === 0 ? null : { title: PASTED_WITH_CHANGES, lines: capped(lines) });
    sayChanges();
    const isOver = () => insertion !== last || host.target() !== target;
    // Only once it is in the design does its server give an image of it. While it is away, it gives none,
    // which says nothing of its library.
    while (target.session.opening()?.unanswered !== false) {
      // oxlint-disable-next-line no-await-in-loop -- looked at again a moment later
      await new Promise<void>((resolve) => host.timers.setTimeout(resolve, ANSWER_LOOK_MS));
      if (isOver()) return;
    }
    const missing = await target.editor.countMissingImages(nodeIds, new Set(added.values()));
    if (missing === 0 || isOver()) return;
    const [what, places] =
      missing === 1
        ? ["An image is", "its place is"]
        : [`${missing} images are`, "their places are"];
    lines.unshift(`${what} not in the library of this design's project: ${places} empty.`);
    sayChanges();
  }

  return {
    async drop(files, place) {
      const target = host.target();
      if (target === null) return;
      if (place === null) {
        host.say({ title: "The image was not added", lines: ["Nothing here can hold an image."] });
        return;
      }
      await insertFiles(files, place, target);
    },
    async paste(data) {
      // Before anything waits: the clipboard's data is there during its event only.
      const pasted = readPasted(data);
      const target = host.target();
      const place = target?.editor.insertPlace() ?? null;
      if (target === null || place === null) return;
      if (pasted.kind === "images") await insertFiles(pasted.files, place, target);
      else if (pasted.kind === "markup") await insertMarkup(pasted.html, place, target);
      else host.say({ title: "The clipboard has no image, SVG or HTML", lines: [] });
    },
    async placeImage() {
      const target = host.target();
      const place = target?.editor.insertPlace() ?? null;
      if (target === null || place === null) return;
      last += 1;
      host.say(null);
      const chosen = await host.chooseImage();
      if (host.target() !== target) return;
      if (!chosen.ok) {
        if (chosen.reason === "failed") {
          host.say({ title: "The image was not added", lines: [chosen.message] });
        }
        return;
      }
      if (!(await sized(target, place))) return;
      const { src, width, height } = chosen;
      const run = target.editor.insertImages(place, [{ src, width, height }]);
      if (!run.ok) host.say({ title: "The image was not added", lines: [run.message] });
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

function capped(lines: readonly string[]): string[] {
  if (lines.length <= MAX_LINES) return [...lines];
  return [...lines.slice(0, MAX_LINES), `And ${lines.length - MAX_LINES} more.`];
}

function quoteSource(source: string): string {
  return `“${source.length > SOURCE_CHARS ? `${source.slice(0, SOURCE_CHARS)}…` : source}”`;
}
