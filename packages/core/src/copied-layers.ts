import { assetHash, backgroundAssetReferences } from "./assets.ts";
import { readDeclarationList } from "./css-parse.ts";
import type { Document, NodeId } from "./document.ts";
import { escapeAttribute, escapeText, exportHtml } from "./html-export.ts";
import { exactKeys, isFields } from "./message-fields.ts";
import {
  isModeName,
  isTokenType,
  readVarUses,
  replaceVarUses,
  resolveToken,
  type TokenName,
  TOKEN_NAME_PATTERN,
  tokenReferences,
  type Tokens,
  type TokenType,
  validateTokenValue,
} from "./tokens.ts";
import { childrenIndex, getDescendants } from "./tree.ts";

/**
 * Layers on the clipboard (#118): what a copy puts there, and what a paste reads. A copy is whole:
 * the HTML of the layers as the export writes it, the values of the tokens they use and the bytes of
 * their images, so a paste asks nothing of where they came from, which may be closed, signed out or
 * away by then. What it lacks, it says. It names no file, server, project or person.
 *
 * What a clipboard holds is anyone's to write: it is `unknown` until `readCopiedLayers`, and its HTML
 * then goes through the import, as any that is pasted.
 */
export type CopiedLayers = {
  /** Drawn at random: tells one copy from another. */
  id: string;
  /** The layers one after the other, in the order of the document. */
  html: string;
  /** One of them at least was an artboard. */
  artboards: boolean;
  /** The mode the values of `tokens` are those of: the one its author was looking at. */
  mode: string;
  /** The tokens the layers use that their document has. */
  tokens: ReadonlyMap<TokenName, CopiedToken>;
  /** The images the layers show, by hash. */
  images: ReadonlyMap<string, CopiedImage>;
};

/** `value`: a literal, aliases followed. `varies`: it has another one in another mode. */
export type CopiedToken = { type: TokenType; value: string; varies: boolean };

/** The bytes of an image in base64, or why they are not there. */
export type CopiedImage = { data: string } | { lacks: ImageLack };
export const IMAGE_LACKS = [
  /** The copy was just made: another one, whole, takes its place in a moment. */
  "reading",
  /** Where it was copied from did not give it. */
  "unread",
  /** The library of where it was copied from does not have it. */
  "absent",
  /** The copy would hold more than `MAX_COPIED_BYTES`. */
  "too-large",
] as const;
export type ImageLack = (typeof IMAGE_LACKS)[number];

/** The most bytes of images a copy holds, all together. */
export const MAX_COPIED_BYTES = 32 * 1024 * 1024;
/** The longest text read as a copy: that many bytes in base64, and layers longer than any edit. */
export const MAX_COPIED_LENGTH = 64 * 1024 * 1024;
const MAX_COPIED_IMAGES = 5000;
const MAX_COPIED_TOKENS = 5000;

/** The ID of a copy: `readCopiedLayers` takes no other. */
export const COPY_ID = /^[0-9a-z]{16,40}$/;
const VERSION = 1;
/** Holds the copy in the clipboard's HTML. An attribute: what cleans HTML on its way keeps it. */
const ATTRIBUTE = "data-agentdesign-layers";
const HASH = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `nodeIds` of `doc`, none inside another, as `mode` shows them. Their images are still to be read. */
export function copyLayers(
  doc: Document,
  nodeIds: readonly NodeId[],
  mode: string,
  id: string,
): CopiedLayers {
  const children = childrenIndex(doc);
  const tokens = new Map<TokenName, CopiedToken>();
  const images = new Map<string, CopiedImage>();
  let html = "";
  const use = (styles: Readonly<Record<string, string>>) => {
    for (const value of Object.values(styles)) {
      for (const name of tokenReferences(value)) {
        const token = tokens.has(name) ? undefined : copyToken(doc.tokens, name, mode);
        if (token !== undefined) tokens.set(name, token);
      }
    }
  };
  for (const root of nodeIds) {
    const written = exportHtml(doc, root);
    if (!written.ok) continue;
    html += written.html;
    for (const each of [root, ...getDescendants(doc, root, children)]) {
      const node = doc.nodes[each];
      if (node === undefined) continue;
      use(node.styles);
      if (node.type === "Text") for (const range of node.ranges ?? []) use(range.styles);
      const shown = backgroundAssetReferences(node);
      if (node.type === "Image") shown.push(node.src);
      for (const src of shown) {
        const hash = assetHash(src);
        if (hash !== undefined) images.set(hash, { lacks: "reading" });
      }
    }
  }
  const artboards = nodeIds.some((each) => doc.relations[each]?.position !== undefined);
  return { id, html, artboards, mode, tokens, images };
}

function copyToken(tokens: Tokens, name: TokenName, mode: string): CopiedToken | undefined {
  const type = Object.hasOwn(tokens.items, name) ? tokens.items[name]?.type : undefined;
  const shown = resolveToken(tokens, name, mode);
  // One the design lacks too stays as it is written.
  if (type === undefined || !shown.ok) return undefined;
  const varies = tokens.modes.some((each) => {
    const there = resolveToken(tokens, name, each);
    return there.ok && there.value !== shown.value;
  });
  return { type, value: shown.value, varies };
}

/** The text of `nodeIds` and what they hold, a line each: what a program that takes no layer pastes. */
export function layersText(doc: Document, nodeIds: readonly NodeId[]): string {
  const children = childrenIndex(doc);
  return nodeIds
    .flatMap((root) => [root, ...getDescendants(doc, root, children)])
    .flatMap((id) => {
      const node = doc.nodes[id];
      return node?.type === "Text" && node.text !== "" ? [node.text] : [];
    })
    .join("\n");
}

/** `copied` as the clipboard's HTML, `text` being what another program shows of it. */
export function writeCopiedLayers(copied: CopiedLayers, text: string): string {
  const { id, html, artboards, mode, tokens, images } = copied;
  const fields = {
    version: VERSION,
    id,
    html,
    artboards,
    mode,
    tokens: [...tokens].map(([name, token]) => Object.assign({ name }, token)),
    images: [...images].map(([hash, image]) => Object.assign({ hash }, image)),
  };
  // `encodeURIComponent` leaves nothing that HTML or an encoding would read otherwise.
  const held = encodeURIComponent(JSON.stringify(fields));
  const shown = escapeText(text).replaceAll("\n", "<br>");
  return `<meta charset="utf-8"><div ${ATTRIBUTE}="${held}">${shown}</div>`;
}

/** Whether a paste would read `copied`, written as `html`: not past the limits of `readCopiedLayers`. */
export const isReadable = ({ tokens, images }: CopiedLayers, html: string): boolean =>
  images.size <= MAX_COPIED_IMAGES &&
  tokens.size <= MAX_COPIED_TOKENS &&
  html.length <= MAX_COPIED_LENGTH;

/**
 * The layers in the clipboard's `html`. `none`: it holds none. `unreadable`: it says that it does, and
 * they are not what this version writes.
 */
export function readCopiedLayers(html: unknown): CopiedLayers | "none" | "unreadable" {
  if (typeof html !== "string") return "none";
  const opening = `${ATTRIBUTE}="`;
  const at = html.indexOf(opening);
  if (at === -1) return "none";
  const start = at + opening.length;
  const end = html.indexOf('"', start);
  if (end === -1 || end - start > MAX_COPIED_LENGTH) return "unreadable";
  let fields: unknown;
  try {
    fields = JSON.parse(decodeURIComponent(html.slice(start, end)));
  } catch {
    return "unreadable";
  }
  return readFields(fields) ?? "unreadable";
}

const FIELDS = ["version", "id", "html", "artboards", "mode", "tokens", "images"];

function readFields(value: unknown): CopiedLayers | undefined {
  if (!isFields(value) || exactKeys(value, FIELDS) !== undefined) return undefined;
  const { version, id, html, artboards, mode } = value;
  if (version !== VERSION || typeof id !== "string" || !COPY_ID.test(id)) return undefined;
  if (typeof html !== "string" || typeof artboards !== "boolean" || !isModeName(mode)) {
    return undefined;
  }
  const tokens = readMap(value.tokens, "name", MAX_COPIED_TOKENS, readToken);
  const images = readMap(value.images, "hash", MAX_COPIED_IMAGES, readImage);
  if (tokens === undefined || images === undefined) return undefined;
  return { id, html, artboards, mode, tokens, images };
}

/** A list of at most `most` things, each named by its field `key`, once. */
function readMap<T>(
  value: unknown,
  key: string,
  most: number,
  read: (name: string, fields: Record<string, unknown>) => T | undefined,
): Map<string, T> | undefined {
  if (!Array.isArray(value) || value.length > most) return undefined;
  const found = new Map<string, T>();
  for (const item of value as unknown[]) {
    if (!isFields(item)) return undefined;
    const { [key]: name, ...fields } = item;
    if (typeof name !== "string" || found.has(name)) return undefined;
    const one = read(name, fields);
    if (one === undefined) return undefined;
    found.set(name, one);
  }
  return found;
}

function readToken(name: string, fields: Record<string, unknown>): CopiedToken | undefined {
  if (!TOKEN_NAME_PATTERN.test(name)) return undefined;
  if (exactKeys(fields, ["type", "value", "varies"]) !== undefined) return undefined;
  const { type, value, varies } = fields;
  if (!isTokenType(type) || typeof value !== "string" || typeof varies !== "boolean") {
    return undefined;
  }
  const checked = validateTokenValue(type, value);
  // An alias would name a token that is not here.
  if (!checked.ok || checked.alias !== undefined) return undefined;
  return { type, value: checked.value, varies };
}

function readImage(hash: string, fields: Record<string, unknown>): CopiedImage | undefined {
  if (!HASH.test(hash)) return undefined;
  if (exactKeys(fields, ["data"]) === undefined) {
    const { data } = fields;
    return typeof data === "string" && data.length % 4 === 0 && BASE64.test(data)
      ? { data }
      : undefined;
  }
  if (exactKeys(fields, ["lacks"]) !== undefined) return undefined;
  const lacks = IMAGE_LACKS.find((one) => one === fields.lacks);
  return lacks === undefined ? undefined : { lacks };
}

export type FittedLayers = {
  html: string;
  /** Tokens of the target used in place of the source's, though their value differs. */
  taken: TokenName[];
  /** Tokens written as one value that had others in other modes of the source. */
  flattened: TokenName[];
};

/**
 * The HTML of `copied` for a document whose tokens are `tokens`, which shows `mode`. A token it has,
 * of the same type, is kept by name: the layers follow the design they are now in, its value being
 * its own. Any other one the copy knows is written in place, as its value. What the copy does not know
 * stays, for the import to say. Values are compared in the mode of the copy, where there is one.
 */
export function fitLayers(copied: CopiedLayers, tokens: Tokens, mode: string): FittedLayers {
  const written = new Map<TokenName, string>();
  const taken: TokenName[] = [];
  const flattened: TokenName[] = [];
  const compared = tokens.modes.includes(copied.mode) ? copied.mode : mode;
  for (const [name, token] of copied.tokens) {
    const there = Object.hasOwn(tokens.items, name) ? tokens.items[name] : undefined;
    if (there?.type === token.type) {
      const now = resolveToken(tokens, name, compared);
      if (!now.ok || now.value !== token.value) taken.push(name);
      continue;
    }
    written.set(name, token.value);
    if (token.varies) flattened.push(name);
  }
  const html = written.size === 0 ? copied.html : writeValues(copied.html, written);
  return { html, taken, flattened };
}

/** A start tag as the export writes one: each value of an attribute in `"`, with none inside. */
const TAG = /<[a-z][^\s<>"]*(?:\s+[^\s<=>"]+(?:="[^"]*")?)*\s*>/gi;
/** One space alone before the name: any before it would be tried again from each of them. */
const TAG_ATTRIBUTE = /(\s)([^\s<=>"]+)="([^"]*)"/g;

/** `html` with each `var()` of its styles that names one of `values` replaced with that value. */
function writeValues(html: string, values: ReadonlyMap<TokenName, string>): string {
  return html.replace(TAG, (tag) =>
    tag.includes("var(")
      ? tag.replace(TAG_ATTRIBUTE, (attribute, space: string, name: string, value: string) =>
          name === "style" && value.includes("var(")
            ? `${space}style="${escapeAttribute(writeStyle(unescapeAttribute(value), values))}"`
            : attribute,
        )
      : tag,
  );
}

function writeStyle(style: string, values: ReadonlyMap<TokenName, string>): string {
  let out = "";
  let from = 0;
  readDeclarationList(style, {
    declaration({ value }, at) {
      const { uses, whole } = readVarUses(value);
      const known = uses.filter(({ name }) => values.has(name));
      const [first] = known;
      if (first === undefined) return;
      out +=
        style.slice(from, at.valueStart) +
        (whole
          ? values.get(first.name)
          : replaceVarUses(value, known, ({ name }) => values.get(name) as string));
      from = at.valueStart + value.length;
    },
    diagnostic() {},
  });
  return out + style.slice(from);
}

const unescapeAttribute = (value: string) =>
  value.replaceAll("&quot;", '"').replaceAll("&amp;", "&");

/** Whether `copied` is the first version of a copy, whose images are still to come. */
export const isBeingRead = ({ images }: CopiedLayers) =>
  [...images.values()].some((image) => "lacks" in image && image.lacks === "reading");

/** The system's clipboard, as what holds it for the pages reaches it. */
export type CopyBoard = {
  /** The HTML it holds; `null` when that cannot be known. */
  read(): Promise<string | null>;
  /** Throws when it cannot. */
  write(html: string, text: string): Promise<void>;
};

/** `replaced`: something else was copied since. `failed`: the clipboard did not take it. */
export const COPY_OUTCOMES = ["written", "replaced", "failed"] as const;
/** What became of a copy that was finished. */
export type CopyOutcome = (typeof COPY_OUTCOMES)[number];

/** The copies whose images are still being read, for every page there is. */
export type Copies<Owner> = {
  /** `owner` put copy `id` on the clipboard. `reads`: it reads its images, and `finished` follows. */
  began(id: string, owner: Owner, reads: boolean): void;
  /** Something that is no copy of layers was copied: none of those takes its place. */
  other(): void;
  /**
   * All of copy `id` was read: it goes on the clipboard in place of its first version, unless something
   * else was copied since.
   */
  finished(id: string, html: string, text: string): Promise<CopyOutcome>;
  /** Copy `id` once it is whole; `null` when it never will be. */
  whole(id: string): Promise<string | null>;
  /** `owner` went: it reads nothing more. */
  gone(owner: Owner): void;
};

/** Copy `id` in the clipboard's `html`; `undefined` when it holds another one, or none. */
function copyIn(html: string, id: string): CopiedLayers | undefined {
  const there = readCopiedLayers(html);
  return typeof there === "object" && there.id === id ? there : undefined;
}

export function createCopies<Owner>(board: CopyBoard): Copies<Owner> {
  const reading = new Map<
    string,
    { owner: Owner; done: Promise<string | null>; end(html: string | null): void }
  >();
  let newest: string | null = null;
  /** The last one, when the clipboard may not have it: a paste of its first version finds it here. */
  let kept: { id: string; html: string } | null = null;
  return {
    began(id, owner, reads) {
      newest = id;
      kept = null;
      if (!reads) return;
      const { promise: done, resolve: end } = Promise.withResolvers<string | null>();
      reading.set(id, { owner, done, end });
    },
    other() {
      newest = null;
      kept = null;
    },
    async finished(id, html, text) {
      const one = reading.get(id);
      if (one === undefined) return "replaced";
      reading.delete(id);
      one.end(html);
      // In another page, or in this one.
      if (id !== newest) return "replaced";
      kept = { id, html };
      try {
        const now = await board.read();
        if (newest !== id) return "replaced";
        if (now !== null && copyIn(now, id) === undefined) {
          kept = null;
          return "replaced";
        }
        await board.write(html, text);
        // Where it can be read again, it need not be held twice.
        if (now !== null && newest === id) kept = null;
        return "written";
      } catch {
        return "failed";
      }
    },
    async whole(id) {
      const read = await reading.get(id)?.done;
      if (typeof read === "string") return read;
      if (kept?.id === id) return kept.html;
      const now = await board.read().catch(() => null);
      const there = now === null ? undefined : copyIn(now, id);
      const isWhole = there !== undefined && !isBeingRead(there);
      return isWhole ? now : null;
    },
    gone(owner) {
      for (const [id, one] of reading) {
        if (one.owner !== owner) continue;
        reading.delete(id);
        one.end(null);
      }
    },
  };
}
