import {
  type FontAdded,
  type FontFamilies,
  type LibraryReport,
  type ResolvedImage,
  SCHEMA_VERSION,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import { type CachedFace, readFace } from "./font-cache.ts";

/**
 * What a program of this machine asks the server of its documents, beside the views and the MCP
 * (#268): which server it is, and what the app's menus and dialogs do to files. The same for the
 * server the app starts and for `agentdesign serve`, which has not all of it. A project of a remote
 * server has `open` and `new` alone, for the app of a person it let in. Never for a page of a browser.
 */

/**
 * `app`: the server of an agentdesign window, which ends with it. `folder`: `agentdesign serve`, which
 * no window owns. `project`: one project of a remote server.
 */
export type HostKind = "app" | "folder" | "project";

export type HostIdentity = {
  name: "agentdesign";
  version: string;
  protocols: number[];
  /** The document format it reads and writes. */
  schema: number;
  /** Another at each start: what is known of a former one is not true of it. */
  environment: string;
  kind: HostKind;
  /** The folder new files go in; the only one served, for `folder`. The project's name, for one. */
  folder: string;
};

/** What answered at a server's address, or `undefined` when that is no agentdesign. */
export function readIdentity(value: unknown): HostIdentity | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, version, protocols, schema, environment, kind, folder } = value as HostIdentity;
  if (name !== "agentdesign" || typeof version !== "string") return undefined;
  if (!Array.isArray(protocols) || !protocols.every(Number.isSafeInteger)) return undefined;
  if (!Number.isSafeInteger(schema) || typeof environment !== "string") return undefined;
  if (kind !== "app" && kind !== "folder" && kind !== "project") return undefined;
  if (typeof folder !== "string") return undefined;
  return { name, version, protocols, schema, environment, kind, folder };
}

const update = (serverIsOlder: boolean) =>
  serverIsOlder
    ? "the server is the older of the two: update it."
    : "this app is the older of the two: update it.";

/**
 * Why this build cannot use the server, if so, and which of the two to update. Its version is only said:
 * what tells is the protocol, then the format of the designs, each on its own.
 */
export function incompatibility({ version, protocols, schema }: HostIdentity): string | undefined {
  if (!SYNC_PROTOCOLS.some((one) => protocols.includes(one))) {
    return (
      `it is version ${version}, and speaks version ${protocols.join(", ")} of the protocol, not ` +
      `${SYNC_PROTOCOLS.join(", ")}: ${update(Math.max(...protocols) < Math.max(...SYNC_PROTOCOLS))}`
    );
  }
  if (schema !== SCHEMA_VERSION) {
    return (
      `it is version ${version}, and its designs are of format ${schema}, not ${SCHEMA_VERSION}: ` +
      update(schema < SCHEMA_VERSION)
    );
  }
  return undefined;
}

export type HostDocument = { id: string; path: string };
export type ActionFailure = { ok: false; reason: string; message: string };
export type Done = { ok: true } | ActionFailure;
export type Said = { message: string };

/**
 * What a design needs to show as it is, given by the server that lets go of it to the one that takes
 * it (`handover.ts`).
 */
export type HandoverManifest = {
  /** The file, symbolic links resolved. */
  path: string;
  /** The SHA-256 of its text. */
  hash: string;
  /** The hashes of the images it shows. Those already missing are left out. */
  images: string[];
  /** The font files it shows and the face each one supplies in the font cache. */
  fonts: (CachedFace & { family: string })[];
  /** A copy of the design as it was let go of, beside it. */
  copy: string;
};

/** Each action, with what it is given and what it answers. Paths are absolute. */
export type HostActions = {
  /** Opens a file. The server of the app keeps it open until `leave`. */
  open(input: { path: string }): { ok: true; document: HostDocument } | ActionFailure;
  /** New: an untitled file in the folder of new files. */
  "new"(input: Record<string, never>): { ok: true; document: HostDocument } | ActionFailure;
  /**
   * The person closes the document. The server of the app closes it for everyone, its last changes on
   * disk first: when they cannot be (`unsaved`), it stays open, unless `discard` is the change that
   * failure told of. A server nobody owns goes on with it.
   */
  leave(input: {
    document: string;
    discard: number | null;
  }): { ok: true } | (ActionFailure & { change?: number });
  /** Writes its last changes, and gives where its file is. */
  save(input: { document: string }): { ok: true; path: string } | ActionFailure;
  rename(input: { document: string; name: string }): Done;
  /** `replace`: the person said that a file already there goes. */
  move(input: { document: string; to: string; replace: boolean }): Done;
  copy(input: { document: string; to: string; replace: boolean }): Done;
  /** Writes the document and its images as a bundle. `missing`: the images the library lacks. */
  export(input: {
    document: string;
    to: string;
  }): { ok: true; path: string; missing: string[] } | ActionFailure;
  /**
   * Writes nodes to files (#5), all of one state of the document. With no `names`, to the one file
   * `to`, an image or a PDF; `replace`: as for `move`. Else each node to the file of its name in the
   * folder `to`, or to the first free one after it (`Home 2.png`). `notice`: what the files could not
   * hold, for the person.
   */
  "export-nodes"(input: {
    document: string;
    nodes: string[];
    to: string;
    names: string[];
    format: string;
    scale: number;
    mode: string;
    replace: boolean;
  }): { ok: true; notice: string | null } | ActionFailure;
  /**
   * Extracts a bundle, its images into the library, and gives the design's file, to open. `taken`:
   * nothing was put anywhere, as the place, next to the bundle or `to`, is not free: `problem` says
   * why.
   */
  extract(input: {
    bundle: string;
    to: string | null;
  }):
    | { ok: true; path: string }
    | { ok: false; reason: "taken"; suggested: string; problem: string; message: string }
    | ActionFailure;

  // Home's.
  duplicate(input: { path: string }): Said;
  /** `path`: where the file is now, once it was renamed. */
  "rename-file"(input: { path: string; name: string }): Said & { path?: string };
  trash(input: { paths: string[] }): Said;
  forget(input: { paths: string[] }): Said;
  /** Another folder for new files. */
  folder(input: { path: string }): Done;

  // The Library screen's.
  "delete-images"(input: { hashes: string[]; forget: string[] }): Said & { report: LibraryReport };
  "empty-library"(input: { hashes: string[] }): Said & { report: LibraryReport };

  // Images and fonts for a document.
  "add-image"(input: { path: string }): AddedImage;
  /** Images of pasted HTML: one answer each, in order. */
  "add-images"(input: { sources: string[] }): { images: ResolvedImage[] };
  "font-families"(input: Record<string, never>): FontFamilies;
  "add-font"(input: { family: string }): FontAdded;
  /** The families a document names: those that lack are downloaded. */
  "want-fonts"(input: { families: string[] }): Done;

  // One project from one server to another (`handover.ts`).
  release(input: { path: string }): { ok: true; manifest: HandoverManifest } | ActionFailure;
  take(input: { manifest: HandoverManifest }): Done;
};
export type AddedImage =
  | { ok: true; src: string; width: number; height: number }
  | { ok: false; message: string };

export type HostAction = keyof HostActions;
export type ActionInput<A extends HostAction> = Parameters<HostActions[A]>[0];
export type ActionOutput<A extends HostAction> = ReturnType<HostActions[A]>;

/** The actions of one server: those it does not have are not there. */
export type ActionHandlers = {
  [A in HostAction]?: (input: ActionInput<A>) => Promise<ActionOutput<A>>;
};

/** The image a program sends as bytes, not as JSON: it is not an action's input. */
export const IMAGE_BYTES_ACTION = "image-bytes";

type Shape = Readonly<
  Record<string, "text" | "text?" | "number" | "number?" | "flag" | "texts" | "object">
>;

/** What each action is given: anything else is refused before it runs. */
const SHAPES: Readonly<Record<HostAction, Shape>> = {
  open: { path: "text" },
  new: {},
  leave: { document: "text", discard: "number?" },
  save: { document: "text" },
  rename: { document: "text", name: "text" },
  move: { document: "text", to: "text", replace: "flag" },
  copy: { document: "text", to: "text", replace: "flag" },
  export: { document: "text", to: "text" },
  "export-nodes": {
    document: "text",
    nodes: "texts",
    to: "text",
    names: "texts",
    format: "text",
    scale: "number",
    mode: "text",
    replace: "flag",
  },
  extract: { bundle: "text", to: "text?" },
  duplicate: { path: "text" },
  "rename-file": { path: "text", name: "text" },
  trash: { paths: "texts" },
  forget: { paths: "texts" },
  folder: { path: "text" },
  "delete-images": { hashes: "texts", forget: "texts" },
  "empty-library": { hashes: "texts" },
  "add-image": { path: "text" },
  "add-images": { sources: "texts" },
  "font-families": {},
  "add-font": { family: "text" },
  "want-fonts": { families: "texts" },
  release: { path: "text" },
  take: { manifest: "object" },
};

export const isHostAction = (name: string): name is HostAction => Object.hasOwn(SHAPES, name);

/** The input of `action`, or `undefined` when `value` is not one. */
export function readActionInput<A extends HostAction>(
  action: A,
  value: unknown,
): ActionInput<A> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const shape = SHAPES[action];
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some((key) => !Object.hasOwn(shape, key))) return undefined;
  for (const [key, kind] of Object.entries(shape)) {
    if (!isOf(kind, Object.hasOwn(fields, key) ? fields[key] : undefined)) return undefined;
  }
  return fields as ActionInput<A>;
}

function isOf(kind: Shape[string], value: unknown): boolean {
  switch (kind) {
    case "text":
      return typeof value === "string";
    case "text?":
      return value === null || typeof value === "string";
    case "number":
      return Number.isFinite(value);
    case "number?":
      return value === null || Number.isSafeInteger(value);
    case "flag":
      return typeof value === "boolean";
    case "texts":
      return Array.isArray(value) && value.every((one) => typeof one === "string");
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

const HASH = /^[0-9a-f]{64}$/;

export function readManifest(value: unknown): HandoverManifest | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { path, hash, images, fonts, copy } = value as HandoverManifest;
  if (typeof path !== "string" || typeof copy !== "string") return undefined;
  if (typeof hash !== "string" || !HASH.test(hash)) return undefined;
  const isHash = (one: unknown) => typeof one === "string" && HASH.test(one);
  if (!Array.isArray(images) || !images.every(isHash) || !Array.isArray(fonts)) return undefined;
  const faces: HandoverManifest["fonts"] = [];
  for (const font of fonts) {
    const face = readFace(font);
    if (!face || typeof font.family !== "string") return undefined;
    faces.push({ family: font.family, ...face });
  }
  return {
    path,
    hash,
    images,
    fonts: faces,
    copy,
  };
}
