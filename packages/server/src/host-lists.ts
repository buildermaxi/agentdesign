import {
  type AgentsActivity,
  type AgentReads,
  type CachedFontFace,
  type LibraryReport,
  type ProjectsReport,
} from "@opendesign/core";
import { type Renderer, sha256 } from "@opendesign/mcp";
import { homedir } from "node:os";
import type { ImageLibrary } from "./image-library.ts";
import type { Library } from "./library.ts";
import { THUMBNAIL_SIDE, thumbnailPage } from "./thumbnail-page.ts";
import type { KnownDesign, Workspace } from "./workspace.ts";

/**
 * What a page shows of the folder served, apart from one document (#266): its designs and their
 * thumbnails, the images they use, the downloaded fonts. An image no design of the folder uses is
 * never told nor given: the library may hold those of the machine's other projects.
 */
export type HostLists = {
  files(): Promise<ProjectsReport>;
  /** The thumbnail of the listed file of that hash, a PNG rendered when asked. `null`: none. */
  thumbnail(hash: string): Promise<Uint8Array | null>;
  library(): Promise<LibraryReport>;
  libraryImage: Library["image"];
  fonts(): Promise<CachedFontFace[]>;
  font: Library["font"];
  /** The agents that called this server, and their last calls. */
  agents(): Promise<AgentsActivity>;
  /** What they last read of the open documents: `agentReadsAnswer` is what is answered. */
  work(): Promise<AgentReads>;
};

export type HostListsOptions = {
  folder: string;
  designs: Workspace["designs"];
  designAt: Workspace["designAt"];
  /** Reads a design of the folder, `null` when it cannot be. */
  readDesign(path: string): Promise<string | null>;
  library: Pick<ImageLibrary, "get">;
  resources: Library;
  renderer: Pick<Renderer, "capture">;
};

/** The most thumbnails kept, some 50 KB each: the one made first goes first. */
const MAX_THUMBNAILS = 500;

export function createHostLists(options: HostListsOptions): Omit<HostLists, "agents" | "work"> {
  const { folder, resources } = options;
  /** The designs of the last list. */
  let listed: readonly KnownDesign[] = [];
  const thumbnails = new Map<string, Uint8Array>();
  const rendering = new Map<string, Promise<Uint8Array | null>>();
  /** One render at a time: an agent's capture never waits behind a whole list. */
  let queue: Promise<unknown> = Promise.resolve();

  const list = async () => (listed = await options.designs());

  /** A design that `is` so now: one of the last list that still is, else one of a new list. */
  async function find(is: (design: KnownDesign) => boolean): Promise<KnownDesign | undefined> {
    for (const { path } of listed.filter(is)) {
      // oxlint-disable-next-line no-await-in-loop -- the first is the one, unless it just changed
      const now = await options.designAt(path);
      if (now !== undefined && is(now)) return now;
    }
    return (await list()).find(is);
  }

  async function render(path: string, hash: string): Promise<Uint8Array | null> {
    const text = await options.readDesign(path);
    // Changed since it was listed: the next list names the new one.
    if (text === null || sha256(Buffer.from(text)) !== hash) return null;
    const shown = thumbnailPage(text);
    if (shown === null) return null;
    const captured = await options.renderer.capture({
      ...shown.page,
      nodeId: shown.nodeId,
      ...(shown.region === undefined ? {} : { region: shown.region }),
      scale: 1,
      maxSize: THUMBNAIL_SIDE,
      background: "white",
    });
    if (!captured.ok) return null;
    thumbnails.set(hash, captured.bytes);
    for (const oldest of thumbnails.keys()) {
      if (thumbnails.size <= MAX_THUMBNAILS) break;
      thumbnails.delete(oldest);
    }
    return captured.bytes;
  }

  /** The image `hash`, when a design of the folder uses it. */
  const image: HostLists["libraryImage"] = async (hash) =>
    (await find(({ images }) => images.includes(hash))) === undefined
      ? null
      : resources.image(hash);

  return {
    async files() {
      const projects = (await list()).map(
        ({ path, name, modified, pages, missing, hash, empty }) => ({
          path,
          name,
          modified,
          opened: null,
          pages,
          missing,
          empty,
          thumbnail: pages === null || empty ? null : hash,
        }),
      );
      return { folder, home: homedir(), projects };
    },
    async thumbnail(hash) {
      const design = await find((one) => one.hash === hash);
      if (design === undefined) return null;
      const known = thumbnails.get(hash);
      if (known !== undefined) return known;
      const running = rendering.get(hash);
      if (running !== undefined) return running;
      const made = (async () => {
        const turn = queue.then(() => render(design.path, hash));
        queue = turn.catch(() => undefined);
        return turn;
      })().finally(() => rendering.delete(hash));
      rendering.set(hash, made);
      return made;
    },
    async library() {
      const designs = await list();
      const users = new Map<string, string[]>();
      for (const { path, images } of designs) {
        for (const hash of images) users.set(hash, [...(users.get(hash) ?? []), path]);
      }
      const images: LibraryReport["images"] = [];
      for (const [hash, usedBy] of users) {
        // Asked first: one the app added since is in this index once it was read.
        // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
        const entry = (await resources.has(hash)) ? options.library.get(hash) : undefined;
        if (entry !== undefined) images.push({ hash, ...entry, usedBy, inWindow: false });
      }
      const files = designs.map(({ path, missing }) => ({ path, vanished: missing }));
      return {
        known: true,
        images: images.toSorted(
          (a, b) => b.added.localeCompare(a.added) || a.hash.localeCompare(b.hash),
        ),
        files,
        unused: [],
      };
    },
    libraryImage: image,
    ...hostFonts(resources),
  };
}

/** The downloaded fonts alone, which say nothing of where they are nor of any design. */
const hostFonts = (resources: Library): Pick<HostLists, "fonts" | "font"> => ({
  fonts: async () =>
    (await resources.families()).flatMap(({ family, faces }) =>
      faces.map(({ weight, style, hash }) => ({ family, weight, style, src: `font://${hash}` })),
    ),
  font: (hash) => resources.font(hash),
});
