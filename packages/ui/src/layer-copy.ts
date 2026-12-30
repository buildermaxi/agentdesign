import {
  type CopiedImage,
  type CopiedLayers,
  copyLayers,
  type ImageLack,
  layersText,
  MAX_COPIED_BYTES,
  type NodeId,
  type Timers,
  writeCopiedLayers,
} from "@opendesign/core";
import type { CanvasMessage, InsertTarget } from "./insert.ts";
import { imageUsers } from "./missing-resources.ts";

/** What a copy of layers needs from the page (#118). */
export type CopierHost = {
  /** The open document, the same object as long as it is open; `null` for none. */
  target(): (InsertTarget & { readonly writable: boolean }) | null;
  /**
   * What reads the bytes of an image of the open document, from its server and with the access of the
   * person there: `null` when it does not give them. Another document may be open by the time it runs.
   */
  imageReader(hash: string): () => Promise<Uint8Array | null>;
  /** Copy `id` is on the clipboard without its images: `whole` follows, or takes a while. */
  began(id: string): void;
  whole(id: string, html: string, text: string): void;
  say(message: CanvasMessage | null): void;
  timers: Timers;
  newId?: () => string;
};

export type Copier = {
  /**
   * Puts the selected layers in `data`, the clipboard's during its event, and with `cut` takes them
   * out of the design. False when no layer is selected: the event is then not ours.
   */
  copy(data: Pick<DataTransfer, "setData">, cut: boolean): boolean;
  /** The layers copy `id` was made from, if it was here. */
  copiedAs(id: string): readonly NodeId[];
};

/** How long a cut waits for its images before the canvas says so. */
export const CUT_WAIT_MS = 400;
/** How many images are read at once. */
const READ_AT_ONCE = 4;
const MB = 1024 * 1024;

export const LACK_WORDS: Readonly<Record<ImageLack, string>> = {
  reading: "it was still being read as you pasted. Copy the layers again, then paste them",
  unread: "it could not be read where it was copied from",
  "too-large": `a copy holds at most ${MAX_COPIED_BYTES / MB} MB of images`,
};

export function createCopier(host: CopierHost): Copier {
  let last: { id: string; nodes: readonly NodeId[] } | null = null;
  const newId = host.newId ?? randomId;

  /** The bytes of the images of `copied`, as many as a copy holds. */
  async function readImages(
    copied: CopiedLayers,
  ): Promise<{ whole: CopiedLayers; lacking: [hash: string, why: ImageLack][] }> {
    // Each knows where to read before anything waits: another design may show by then.
    const waiting = [...copied.images.keys()].map((hash) => ({
      hash,
      read: host.imageReader(hash),
    }));
    const images = new Map<string, CopiedImage>(copied.images);
    const lacking: [string, ImageLack][] = [];
    let total = 0;
    const work = async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        const { hash, read } = next;
        // oxlint-disable-next-line no-await-in-loop -- a few at a time
        const bytes = await read().catch(() => null);
        const lacks =
          bytes === null || bytes.byteLength === 0
            ? "unread"
            : total + bytes.byteLength > MAX_COPIED_BYTES
              ? "too-large"
              : null;
        if (lacks !== null || bytes === null) {
          images.set(hash, { lacks: lacks ?? "unread" });
          lacking.push([hash, lacks ?? "unread"]);
          continue;
        }
        total += bytes.byteLength;
        images.set(hash, { data: toBase64(bytes) });
      }
    };
    await Promise.all(Array.from({ length: READ_AT_ONCE }, work));
    return { whole: { ...copied, images }, lacking };
  }

  /** Takes `nodes` out of the design, which may be another one by now. */
  function takeOut(target: InsertTarget, nodes: readonly NodeId[]): void {
    const title = "The layers were copied, not cut";
    if (host.target() !== target) {
      host.say({ title, lines: ["Their design was closed before their images were read."] });
      return;
    }
    const deleted = target.editor.deleteNodes(nodes);
    if (!deleted.ok) host.say({ title, lines: [deleted.message] });
  }

  async function finish(
    target: InsertTarget,
    copied: CopiedLayers,
    text: string,
    cut: readonly NodeId[] | null,
  ): Promise<void> {
    const { document } = target.session;
    // Named now: what is cut has no name later.
    const users = imageUsers(document, [...copied.images.keys()]);
    let said = false;
    const timer =
      cut === null
        ? null
        : host.timers.setTimeout(() => {
            said = true;
            host.say({ title: "Reading the images of what you cut…", lines: [] });
          }, CUT_WAIT_MS);
    const { whole, lacking } = await readImages(copied);
    if (timer !== null) host.timers.clearTimeout(timer);
    if (said) host.say(null);
    host.whole(copied.id, writeCopiedLayers(whole, text), text);
    if (lacking.length > 0) {
      host.say({
        title: "Some images are not in the copy",
        lines: [
          ...lacking.map(([hash, why]) => `The image of ${users.get(hash)}: ${LACK_WORDS[why]}.`),
          "Pasted in a design of the same project, they show all the same.",
        ],
      });
    }
    if (cut !== null) takeOut(target, cut);
  }

  return {
    copy(data, cut) {
      const target = host.target();
      const nodes = target?.editor.copied() ?? [];
      if (target === null || nodes.length === 0) return false;
      if (cut && !target.writable) {
        host.say({ title: "Nothing was cut", lines: ["You can only look at this design here."] });
        return true;
      }
      const { document } = target.session;
      const copied = copyLayers(document, nodes, target.editor.shownMode(), newId());
      const text = layersText(document, nodes);
      last = { id: copied.id, nodes };
      host.say(null);
      data.setData("text/html", writeCopiedLayers(copied, text));
      data.setData("text/plain", text);
      if (copied.images.size > 0) {
        host.began(copied.id);
        void finish(target, copied, text, cut ? nodes : null);
      } else if (cut) takeOut(target, nodes);
      return true;
    },
    copiedAs: (id) => (last?.id === id ? last.nodes : []),
  };
}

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
