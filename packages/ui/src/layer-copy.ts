import {
  childrenIndex,
  type CopiedImage,
  type CopiedLayers,
  copyLayers,
  type CopyOutcome,
  type Document,
  getDescendants,
  type ImageLack,
  isReadable,
  layersText,
  MAX_COPIED_BYTES,
  MAX_COPIED_LENGTH,
  type NodeId,
  type Timers,
  writeCopiedLayers,
} from "@opendesign/core";
import type { HumanSession } from "./app.ts";
import type { CommandRun } from "./editor.ts";
import type { CanvasMessage, InsertTarget } from "./insert.ts";
import { imageUsers } from "./missing-resources.ts";

/** The bytes of an image; `absent` when its library does not have it, `null` when it was not given. */
export type ReadImage = Uint8Array | "absent" | null;

type CopyTarget = InsertTarget & { readonly session: HumanSession };

/** What a copy of layers needs from the page (#118). */
export type CopierHost = {
  /** The open document, the same object as long as it is open; `null` for none. */
  target(): CopyTarget | null;
  /**
   * What reads an image of the open document, from its server and with the access of the person there.
   * Another document may be open by the time it runs.
   */
  imageReader(hash: string): () => Promise<ReadImage>;
  /** Copy `id` is on the clipboard. `reads`: without its images, and `whole` follows. */
  began(id: string, reads: boolean): void;
  /** Puts the whole copy in place of the first, and tells what became of it. */
  whole(id: string, html: string, text: string): Promise<CopyOutcome>;
  /** Deletes `nodes` in a document that no longer shows, as the person's one history entry. */
  deleteAway(session: HumanSession, nodes: readonly NodeId[]): CommandRun;
  say(message: CanvasMessage | null): void;
  /** Takes `message` away, if it is still what is said. */
  unsay(message: CanvasMessage): void;
  timers: Timers;
  newId?: () => string;
};

export type Copier = {
  /**
   * Puts the selected layers in `data`, the clipboard's during its event, and with `cut` takes them
   * out of the design. False when nothing was put there: the event is then not ours.
   */
  copy(data: Pick<DataTransfer, "setData">, cut: boolean): boolean;
  /** The layers copy `id` was made from, if it was here, in the open document. */
  copiedAs(id: string): readonly NodeId[];
};

/** How long a cut waits for its images before the canvas says so. */
export const CUT_WAIT_MS = 400;
/** How long a copy waits for the server to have the person's last changes. */
export const ANSWER_WAIT_MS = 20_000;
/** Between two looks at whether it has them. */
const ANSWER_LOOK_MS = 250;
/** How many images are read at once. */
const READ_AT_ONCE = 4;
const MB = 1024 * 1024;
/** What a copy keeps of its length for what is not known before its images are: why some lack. */
const SPARE_LENGTH = 64 * 1024;

export const LACK_WORDS: Readonly<Record<ImageLack, string>> = {
  reading: "it was still being read as you pasted. Copy the layers again, then paste them",
  unread: "it could not be read where it was copied from",
  absent: "it is not in the library of the design it was copied from",
  "too-large": `a copy holds at most ${MAX_COPIED_BYTES / MB} MB of images`,
};

const NOT_CUT = "The layers were copied, not cut";

type Copied = { id: string; generation: number; nodes: readonly NodeId[]; cut: boolean };

export function createCopier(host: CopierHost): Copier {
  let last: Copied | null = null;
  const newId = host.newId ?? randomId;

  /**
   * Waits for the server of `session` to have what the person changed, for a while. Until then it may
   * say that it has no image which the design uses since. False when it does not have it all.
   */
  async function answered(session: HumanSession): Promise<boolean> {
    for (let waited = 0; isUnanswered(session); waited += ANSWER_LOOK_MS) {
      if (waited >= ANSWER_WAIT_MS) return false;
      // oxlint-disable-next-line no-await-in-loop -- looked at again a moment later
      await new Promise<void>((resolve) => host.timers.setTimeout(resolve, ANSWER_LOOK_MS));
    }
    return true;
  }

  /** What `read` gives, asked again when it is not certain that the image is nowhere. */
  async function readOne(
    read: () => Promise<ReadImage>,
    session: HumanSession,
  ): Promise<ReadImage> {
    const early = isUnanswered(session);
    const given = await read().catch(() => null);
    if (given !== "absent" || !early) return given;
    return (await answered(session)) ? read().catch(() => null) : null;
  }

  /** The bytes of the images of `copied`, as many as a copy holds beside `length` characters. */
  async function readImages(
    copied: CopiedLayers,
    length: number,
    session: HumanSession,
  ): Promise<{ whole: CopiedLayers; lacking: [hash: string, why: ImageLack][] }> {
    // Each knows where to read before anything waits: another design may show by then.
    const waiting = [...copied.images.keys()].map((hash) => ({
      hash,
      read: host.imageReader(hash),
    }));
    const images = new Map<string, CopiedImage>(copied.images);
    const lacking: [string, ImageLack][] = [];
    let total = 0;
    let room = MAX_COPIED_LENGTH - SPARE_LENGTH - length;
    const work = async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        const { hash, read } = next;
        // oxlint-disable-next-line no-await-in-loop -- a few at a time
        const bytes = await readOne(read, session);
        const lacks = (why: ImageLack) => {
          images.set(hash, { lacks: why });
          lacking.push([hash, why]);
        };
        if (bytes === "absent") lacks("absent");
        else if (bytes === null || bytes.byteLength === 0) lacks("unread");
        else if (total + bytes.byteLength > MAX_COPIED_BYTES) lacks("too-large");
        else {
          const data = toBase64(bytes);
          const written = encodeURIComponent(data).length;
          if (written > room) {
            lacks("too-large");
            continue;
          }
          total += bytes.byteLength;
          room -= written;
          images.set(hash, { data });
        }
      }
    };
    await Promise.all(Array.from({ length: READ_AT_ONCE }, work));
    return { whole: { ...copied, images }, lacking };
  }

  /**
   * Takes what was copied out of the design, which may no longer be the one that shows: `null`, or why
   * it was not. `before`: what `contentOf` gave then, when time passed since.
   */
  function takeOut(target: CopyTarget, nodes: readonly NodeId[], before?: string) {
    const now = host.target();
    // Shown again since, it has another editor.
    const shown = now?.generation === target.generation ? now : null;
    const { session } = shown ?? target;
    if (!session.writable) {
      return "Their design was closed, or can no longer be changed, before their images were read.";
    }
    if (before !== undefined && contentOf(session.document, nodes) !== before) {
      return "They changed while their images were read: the copy has them as they were. Cut them again.";
    }
    const deleted = shown?.editor.deleteNodes(nodes) ?? host.deleteAway(session, nodes);
    return deleted.ok ? null : deleted.message;
  }

  async function finish(
    target: CopyTarget,
    copied: CopiedLayers,
    text: string,
    of: Copied,
    length: number,
  ): Promise<void> {
    // Named now: what is cut has no name later.
    const users = imageUsers(target.session.document, [...copied.images.keys()]);
    const before = of.cut ? contentOf(target.session.document, of.nodes) : undefined;
    const progress: CanvasMessage = { title: "Reading the images of what you cut…", lines: [] };
    const timer = of.cut
      ? host.timers.setTimeout(() => {
          if (last === of) host.say(progress);
        }, CUT_WAIT_MS)
      : null;
    const { whole, lacking } = await readImages(copied, length, target.session);
    const outcome = await host.whole(copied.id, writeCopiedLayers(whole, text), text);
    if (timer !== null) host.timers.clearTimeout(timer);
    host.unsay(progress);
    const lines = lacking.map(
      ([hash, why]) => `The image of ${users.get(hash)}: ${LACK_WORDS[why]}.`,
    );
    if (outcome === "failed") {
      lines.unshift(
        "The clipboard did not take their images. Copy the layers again, and stay here until it has them.",
      );
    }
    if (outcome === "replaced") {
      // Pressed again on the same layers, Cut has them.
      const again = last !== of && last?.cut === true && sameLayers(last, of);
      if (of.cut && !again) {
        host.say({
          title: "The layers were not cut",
          lines: ["Something else was copied before their images were read."],
        });
      }
      return;
    }
    if (of.cut) {
      // An image that is nowhere is not lost with its layer. Any other would be.
      const loses = outcome === "failed" || lacking.some(([, why]) => why !== "absent");
      const why = loses ? null : takeOut(target, of.nodes, before);
      if (loses || why !== null) {
        host.say({ title: NOT_CUT, lines: why === null ? lines : [why, ...lines] });
        return;
      }
    }
    if (lines.length === 0) return;
    if (lacking.some(([, why]) => why !== "absent")) {
      lines.push("Pasted in a design of the same project, they show all the same.");
    }
    host.say({ title: "Some images are not in the copy", lines });
  }

  return {
    copy(data, cut) {
      const target = host.target();
      const nodes = target?.editor.copied() ?? [];
      if (target === null || nodes.length === 0) return false;
      if (cut && !target.session.writable) {
        host.say({ title: "Nothing was cut", lines: ["You can only look at this design here."] });
        return false;
      }
      const { document } = target.session;
      const copied = copyLayers(document, nodes, target.editor.shownMode(), newId());
      const text = layersText(document, nodes);
      const html = writeCopiedLayers(copied, text);
      if (!isReadable(copied, html)) {
        host.say({
          title: `Nothing was ${cut ? "cut" : "copied"}`,
          lines: [
            "This is more than the clipboard can carry to another design. Select fewer layers.",
          ],
        });
        return false;
      }
      last = { id: copied.id, generation: target.generation, nodes, cut };
      host.say(null);
      data.setData("text/html", html);
      data.setData("text/plain", text);
      const reads = copied.images.size > 0;
      host.began(copied.id, reads);
      if (reads) void finish(target, copied, text, last, html.length);
      else if (cut) {
        const why = takeOut(target, nodes);
        if (why !== null) host.say({ title: NOT_CUT, lines: [why] });
      }
      return true;
    },
    copiedAs: (id) =>
      last?.id === id && last.generation === host.target()?.generation ? last.nodes : [],
  };
}

const isUnanswered = (session: HumanSession) => session.opening()?.unanswered !== false;

/** All of `nodes`, with where they are and what they hold: another one once any of it changed. */
function contentOf(doc: Document, nodes: readonly NodeId[]): string {
  const children = childrenIndex(doc);
  return JSON.stringify(
    nodes
      .flatMap((root) => [root, ...getDescendants(doc, root, children)])
      .map((id) => [doc.nodes[id], doc.relations[id]]),
  );
}

const sameLayers = (a: Copied, b: Copied) =>
  a.generation === b.generation &&
  a.nodes.length === b.nodes.length &&
  a.nodes.every((id, i) => id === b.nodes[i]);

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A multiple of 3: each piece ends where a group of base64 does. */
const PIECE = 0x6000;

export function toBase64(bytes: Uint8Array): string {
  const pieces: string[] = [];
  for (let at = 0; at < bytes.length; at += PIECE) {
    pieces.push(btoa(String.fromCharCode(...bytes.subarray(at, at + PIECE))));
  }
  return pieces.join("");
}

/** The bytes of `data`, or `null` when it is no base64. */
export function fromBase64(data: string): Uint8Array<ArrayBuffer> | null {
  try {
    const text = atob(data);
    const bytes = new Uint8Array(text.length);
    for (let at = 0; at < text.length; at++) bytes[at] = text.charCodeAt(at);
    return bytes;
  } catch {
    return null;
  }
}
