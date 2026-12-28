import {
  type ImageType,
  isAssetReference,
  MAX_IMAGE_BYTES,
  readImageHeader,
} from "@opendesign/core";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export { MAX_IMAGE_BYTES };
/**
 * The largest image the library takes, in pixels (width × height), read from its header before
 * anything is decoded: a small file can still be huge in memory.
 */
export const MAX_IMAGE_PIXELS = 100_000_000;
/** The most outside images one `insert_html` call resolves; the next ones are refused. */
export const MAX_IMAGES_PER_CALL = 50;
/** The most bytes one `insert_html` call adds to the library; the next images are refused. */
export const MAX_BYTES_PER_CALL = 200 * 1024 * 1024;

/** Why an image could not be added to the library. */
export type ImageFailureReason =
  /** Not a URL, a `data:` URL or an absolute path: a relative path, an empty `src`… */
  | "invalid-source"
  /** A scheme other than `http(s)`, `data:` and `file:`; a local file from HTML; a refused address. */
  | "not-allowed"
  /** The server or the file could not be reached, or answered with an error. */
  | "unreachable"
  | "timeout"
  | "too-many-redirects"
  /** More bytes than `MAX_IMAGE_BYTES`, or than what is left of the call's budget. */
  | "too-large"
  /** More pixels than `MAX_IMAGE_PIXELS`. */
  | "too-many-pixels"
  /** Not a PNG, JPEG, WebP, AVIF or GIF, read from the content: an SVG file is one. */
  | "unsupported-type"
  /** It starts like a supported image, but its size cannot be read. */
  | "invalid-image"
  /** The library could not write it. */
  | "storage-failed"
  /** The `insert_html` call already resolved as many images, or bytes, as it may. */
  | "call-limit"
  /** The caller downloads more than a remote host lets one do in this time: later, it may. */
  | "too-many-requests";

export type ImageFailure = {
  ok: false;
  reason: ImageFailureReason;
  message: string;
  /** The bytes read before it failed: an `insert_html` call counts them against its budget. */
  bytes?: number;
};

/** An image now in the library. */
export type AddedImage = {
  ok: true;
  /** Its asset reference: `asset://` then the SHA-256 of its bytes. */
  src: string;
  type: ImageType;
  width: number;
  height: number;
  /** Its size in bytes. */
  bytes: number;
};

/**
 * Where a source comes from, which sets what it may be. `request`: an explicit `add_image`, which
 * may also read a local file. `html`: an `<img src>` of HTML given to `insert_html`, which can come
 * from anywhere (a page the agent copied): `http(s)` and `data:` only.
 */
export type ImageOrigin = "request" | "html";

export type AddImageOptions = {
  origin: ImageOrigin;
  /** Refuses an image of more bytes, below `MAX_IMAGE_BYTES`: what is left of a call's budget. */
  maxBytes?: number;
  /** Whether the caller may still add one, asked before it is read and once it is: a download lasts. */
  allowed?(): boolean;
};

/**
 * The image library, as tools see it: resolves a source (a URL, a `data:` URL, a local path) into
 * an image of the library. The same bytes always give the same reference; the same URL may not,
 * since what it serves can change. Never throws: every failure is a result with a reason.
 */
export type AssetStore = {
  add(source: string, options: AddImageOptions): Promise<AddedImage | ImageFailure>;
  /**
   * Whether the library holds the image of SHA-256 `hash` (lowercase hexadecimal), its file there
   * too: what a render can show.
   */
  has(hash: string): Promise<boolean>;
};

/** What a source is, once read: a URL to download, a `data:` URL to decode, a file to read. */
export type ImageSource =
  | { kind: "url"; url: URL }
  | { kind: "data"; url: string }
  | { kind: "file"; path: string };

export function imageFailure(reason: ImageFailureReason, message: string): ImageFailure {
  return { ok: false, reason, message };
}

/** Reads `source` as an image source, checking what `origin` allows. */
export function readImageSource(source: string, origin: ImageOrigin): ImageSource | ImageFailure {
  const trimmed = source.trim();
  if (/^data:/i.test(trimmed)) return { kind: "data", url: trimmed };
  let path: string | null = null;
  if (isAbsolute(trimmed)) path = trimmed;
  else {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return imageFailure(
        "invalid-source",
        `\`${source}\` is not a URL, a \`data:\` URL or an absolute path.`,
      );
    }
    if (url.protocol === "http:" || url.protocol === "https:") return { kind: "url", url };
    if (url.protocol !== "file:") {
      return imageFailure(
        "not-allowed",
        `\`${url.protocol}\` sources are not read: use an http(s) URL, a \`data:\` URL or a file.`,
      );
    }
    try {
      path = fileURLToPath(url);
    } catch {
      return imageFailure("invalid-source", `\`${source}\` is not a file on this computer.`);
    }
  }
  if (origin === "html") {
    return imageFailure(
      "not-allowed",
      "A local file is not read from HTML, which can come from anywhere: add it with add_image " +
        "first, then use the `asset://` reference it returns.",
    );
  }
  return { kind: "file", path };
}

/** Decodes a `data:` URL: base64 or percent-encoded. Its media type is ignored. */
export function decodeDataUrl(
  url: string,
  limit: number = MAX_IMAGE_BYTES,
): Uint8Array | ImageFailure {
  const comma = url.indexOf(",");
  if (comma === -1) return imageFailure("invalid-source", "A `data:` URL needs a comma.");
  const meta = url.slice("data:".length, comma);
  const body = url.slice(comma + 1);
  if (/;\s*base64\s*$/i.test(meta)) {
    const compact = body.replaceAll(/[\t\n\f\r ]/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
      return imageFailure("invalid-source", "The `data:` URL's base64 is not valid.");
    }
    // Checked on the decoded size, before anything is decoded.
    const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
    if (Math.floor((compact.length * 3) / 4) - padding > limit) return tooLarge(limit);
    return new Uint8Array(Buffer.from(compact, "base64"));
  }
  const decoded = percentDecode(body);
  return decoded.byteLength > limit ? tooLarge(limit) : decoded;
}

/** The value of a hexadecimal digit's byte, or -1. */
function hex(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const lower = byte | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x61 + 10 : -1;
}

/**
 * Percent-decoding as the URL standard does it, to bytes: `%XX` is that byte, any other character
 * its UTF-8 bytes, a `%` not followed by two hexadecimal digits itself.
 */
function percentDecode(text: string): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  const bytes = new Uint8Array(encoded.length);
  const PERCENT = 0x25;
  let length = 0;
  for (let i = 0; i < encoded.length; i++) {
    const byte = encoded[i] as number;
    const high = byte === PERCENT ? hex(encoded[i + 1]) : -1;
    const low = high === -1 ? -1 : hex(encoded[i + 2]);
    if (low === -1) bytes[length++] = byte;
    else {
      bytes[length++] = high * 16 + low;
      i += 2;
    }
  }
  return bytes.slice(0, length);
}

/** The SHA-256 of `bytes`, in lowercase hexadecimal. */
export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export type CheckedImage = {
  ok: true;
  hash: string;
  type: ImageType;
  width: number;
  height: number;
};

/**
 * What the library checks before keeping `bytes`: no more than `maxBytes` (and never more than
 * `MAX_IMAGE_BYTES`), a supported type read from the content, at most `MAX_IMAGE_PIXELS`.
 */
export function checkImage(
  bytes: Uint8Array,
  maxBytes: number = MAX_IMAGE_BYTES,
): CheckedImage | ImageFailure {
  const limit = Math.min(maxBytes, MAX_IMAGE_BYTES);
  if (bytes.byteLength > limit) return tooLarge(limit);
  const header = readImageHeader(bytes);
  if (!header.ok) return imageFailure(header.reason, header.message);
  if (header.width * header.height > MAX_IMAGE_PIXELS) {
    return imageFailure(
      "too-many-pixels",
      `The image is ${header.width}×${header.height} pixels: at most ` +
        `${MAX_IMAGE_PIXELS / 1_000_000} megapixels are accepted.`,
    );
  }
  return {
    ok: true,
    hash: sha256(bytes),
    type: header.type,
    width: header.width,
    height: header.height,
  };
}

export function tooLarge(limit: number): ImageFailure {
  const shown = limit >= 1024 * 1024 ? `${Math.floor(limit / (1024 * 1024))} MB` : `${limit} bytes`;
  return imageFailure("too-large", `The image is larger than ${shown}.`);
}

/**
 * Adds the outside images of `sources` to the library, each once, in order, within the limits
 * of one call: what each became, or why it could not be added. Asset references are left out.
 * `call` names it in what is said: a tool's call, or a paste in the window (#171).
 */
export async function addImages(
  sources: readonly string[],
  assets: AssetStore,
  call: string,
): Promise<{ replacements: Map<string, string>; failures: Map<string, ImageFailure> }> {
  const replacements = new Map<string, string>();
  const failures = new Map<string, ImageFailure>();
  let count = 0;
  let bytes = 0;
  for (const source of new Set(sources)) {
    if (isAssetReference(source)) continue;
    let added: Awaited<ReturnType<AssetStore["add"]>>;
    const left = MAX_BYTES_PER_CALL - bytes;
    if (count >= MAX_IMAGES_PER_CALL || left <= 0) {
      added = imageFailure(
        "call-limit",
        `One ${call} adds at most ${MAX_IMAGES_PER_CALL} images and ` +
          `${MAX_BYTES_PER_CALL / (1024 * 1024)} MB: add the rest in another one.`,
      );
    } else {
      count++;
      // oxlint-disable-next-line no-await-in-loop -- one download at a time keeps the byte budget exact
      added = await assets.add(source, { origin: "html", maxBytes: left });
      if (!added.ok && added.reason === "too-large" && left < MAX_IMAGE_BYTES) {
        added = {
          ...imageFailure(
            "call-limit",
            `The image is larger than what is left of the ${MAX_BYTES_PER_CALL / (1024 * 1024)} MB ` +
              `one ${call} may add: add it in another one.`,
          ),
          // Read up to what was left: that spends the budget.
          bytes: added.bytes,
        };
      }
    }
    // What was read counts, image or not: failed downloads cannot pass the budget either.
    bytes += added.bytes ?? 0;
    if (added.ok) replacements.set(source, added.src);
    else failures.set(source, added);
  }
  return { replacements, failures };
}

/**
 * An image library in memory, for tests: an `http(s)` source is looked up in `responses` (absent:
 * `unreachable`), a `data:` URL decoded, a file looked up in `files`. Checks and origins as the
 * app's library. `requests` lists every source looked up, in order; `images` what was stored.
 */
export function createMemoryAssetStore(
  responses: Readonly<Record<string, Uint8Array>> = {},
  files: Readonly<Record<string, Uint8Array>> = {},
) {
  const requests: string[] = [];
  const images = new Map<string, Uint8Array>();
  const store: AssetStore = {
    async add(source, { origin, maxBytes }) {
      const read = readImageSource(source, origin);
      if ("ok" in read) return read;
      let bytes: Uint8Array | ImageFailure | undefined;
      if (read.kind === "data") bytes = decodeDataUrl(read.url, maxBytes);
      else {
        const key = read.kind === "url" ? read.url.href : read.path;
        requests.push(key);
        bytes = read.kind === "url" ? responses[key] : files[key];
      }
      if (bytes === undefined)
        return imageFailure("unreachable", `\`${source}\` cannot be reached.`);
      if ("ok" in bytes) return bytes;
      const checked = checkImage(bytes, maxBytes);
      if (!checked.ok) return { ...checked, bytes: bytes.byteLength };
      images.set(checked.hash, bytes);
      const { hash, type, width, height } = checked;
      return { ok: true, src: `asset://${hash}`, type, width, height, bytes: bytes.byteLength };
    },
    has: async (hash) => images.has(hash),
  };
  return { store, requests, images };
}
