import {
  assetHash,
  fontFamilyKey,
  listAssetReferences,
  openDocument,
  serializeDocument,
} from "@opendesign/core";
import { meantFamilies, sha256 } from "@opendesign/mcp";
import { draftPathFor, writeDraft } from "./drafts.ts";
import { readTextFile } from "./files.ts";
import {
  type ActionHandlers,
  type ActionOutput,
  type HandoverManifest,
  readManifest,
} from "./host-protocol.ts";
import type { Library } from "./library.ts";
import type { Workspace } from "./workspace.ts";

/**
 * One design from one server to another (#268): the app's to `agentdesign serve`, or back. At any
 * time one process alone writes it. The one that lets go of it (`release`) stops the writes, saves,
 * reads its file again to check that it holds the last text, and says what it shows; it does not
 * open it again before `take`. The one that takes it (`take`) opens it only when the file, the
 * images and the fonts are those. When it cannot, nothing was written: the design and the copy made
 * beside it are both there, and the first one takes it back with the same manifest.
 */
export type HandoverOptions = {
  workspace: Workspace;
  resources: Library;
  /** Records the images of the copy, so that no cleanup deletes them. */
  record(path: string, text: string): Promise<void>;
  now?: () => Date;
};

export function handoverActions({
  workspace,
  resources,
  record,
  now = () => new Date(),
}: HandoverOptions): Required<Pick<ActionHandlers, "release" | "take">> {
  /** The images and the font files `text` shows, of those this server has. */
  async function shownIn(text: string): Promise<Pick<HandoverManifest, "images" | "fonts">> {
    const opened = openDocument(text);
    if (!opened.ok) return { images: [], fonts: [] };
    const { document } = opened;
    const used = new Set(listAssetReferences(document).flatMap((src) => assetHash(src) ?? []));
    const images: string[] = [];
    for (const hash of used) {
      // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
      if (await resources.has(hash)) images.push(hash);
    }
    const named = new Set(meantFamilies(document, Object.keys(document.nodes)).map(fontFamilyKey));
    const fonts = (await resources.families())
      .filter(({ family }) => named.has(fontFamilyKey(family)))
      .flatMap(({ family, faces }) => faces.map((face) => ({ family, ...face })));
    return { images: images.toSorted(), fonts };
  }

  async function release(path: string): Promise<ActionOutput<"release">> {
    let manifest: HandoverManifest | null = null;
    const released = await workspace.handOver(path, async (held) => {
      const read = await readTextFile(held.path);
      if (!read.ok) return `it cannot be read again: ${read.message}`;
      // A file only read may be written another way than the app writes it: what counts is that both
      // open as the same document.
      if (read.text !== held.text && normalized(read.text) !== held.text) {
        return "its file does not hold its last text.";
      }
      const copy = draftPathFor(held.path, now());
      const kept = await writeDraft(held.path, copy, read.text);
      if (!kept.ok) return `no copy of it could be kept: ${kept.message}`;
      await record(copy, read.text);
      const hash = sha256(Buffer.from(read.text));
      manifest = { path: held.path, hash, ...(await shownIn(read.text)), copy };
      return null;
    });
    if (!released.ok) return released;
    // Set by the check, which the compiler cannot see.
    return { ok: true, manifest: manifest as unknown as HandoverManifest };
  }

  async function take(given: HandoverManifest): Promise<ActionOutput<"take">> {
    const manifest = readManifest(given);
    const refuse = (why: string) => ({
      ok: false as const,
      reason: "not-taken",
      message:
        `\`${given.path}\` was not taken: ${why} Nothing was written: the design is as it was let ` +
        `go of, and \`${given.copy}\` is a copy of it.`,
    });
    if (manifest === undefined) return refuse("what was said of it makes no sense.");
    const { path } = manifest;
    const read = await readTextFile(path);
    if (!read.ok) return refuse(`it cannot be read (${read.message}).`);
    if (sha256(Buffer.from(read.text)) !== manifest.hash) {
      return refuse("its file changed since it was let go of.");
    }
    const lacking: string[] = [];
    for (const hash of manifest.images) {
      // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
      if (!(await resources.has(hash))) lacking.push(`asset://${hash}`);
    }
    if (lacking.length > 0) return refuse(`images it shows are not here (${lacking.join(", ")}).`);
    const families = new Set<string>();
    const available = new Map(
      (await resources.families()).map(({ family, faces }) => [fontFamilyKey(family), faces]),
    );
    for (const { family, hash, weight, style, type } of manifest.fonts) {
      const indexed = available
        .get(fontFamilyKey(family))
        ?.some(
          (face) =>
            face.hash === hash &&
            face.weight === weight &&
            face.style === style &&
            face.type === type,
        );
      // oxlint-disable-next-line no-await-in-loop -- one font in memory at a time
      if (!indexed || (await resources.font(hash)) === null) families.add(family);
    }
    if (families.size > 0)
      return refuse(`fonts it uses are not here (${[...families].join(", ")}).`);
    const opened = await workspace.takeBack(path);
    if (opened.ok) return { ok: true };
    return refuse(opened.message);
  }

  return { release: ({ path }) => release(path), take: ({ manifest }) => take(manifest) };
}

/** `text` as the app writes it, or `null` when it is no design. */
function normalized(text: string): string | null {
  const opened = openDocument(text);
  return opened.ok ? serializeDocument(opened.document) : null;
}
