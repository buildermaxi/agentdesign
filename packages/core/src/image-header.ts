/**
 * The type and pixel size of an image, read from its first bytes: the formats the image library
 * accepts, nothing decoded. The type always comes from the content, never from a file name or a
 * `Content-Type` header. Pure.
 */

/** The media types the image library accepts. */
export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** The largest image the library takes, in bytes (#52). */
export const MAX_IMAGE_BYTES = 100 * 1024 * 1024;

export type ImageHeader = { ok: true; type: ImageType; width: number; height: number };

export type ImageHeaderFailure = {
  ok: false;
  /**
   * `unsupported-type`: not one of `IMAGE_TYPES` (an SVG file included: it goes inline, as an
   * `<svg>`). `invalid-image`: it starts like one of them, but its size cannot be read.
   */
  reason: "unsupported-type" | "invalid-image";
  message: string;
};

export function isImageType(value: unknown): value is ImageType {
  return typeof value === "string" && (IMAGE_TYPES as readonly string[]).includes(value);
}

/**
 * Reads the type and size of `bytes`. The size is the one Chrome shows: a JPEG or a PNG that its
 * EXIF orientation turns on its side has its width and height swapped. A size of zero is refused.
 * Never throws.
 */
export function readImageHeader(bytes: Uint8Array): ImageHeader | ImageHeaderFailure {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = new Reader(bytes, view);
  let found: { type: ImageType; size: [number, number] | null } | null = null;
  if (startsWith(bytes, 0, PNG_SIGNATURE)) {
    found = { type: "image/png", size: turned(pngSize(read), pngExif(read), read) };
  } else if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) {
    const { size, exif } = jpegFrame(read);
    found = { type: "image/jpeg", size: turned(size, exif, read) };
  } else if (ascii(bytes, 0, 6) === "GIF87a" || ascii(bytes, 0, 6) === "GIF89a") {
    found = { type: "image/gif", size: gifSize(read) };
  } else if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    found = { type: "image/webp", size: webpSize(read) };
  } else if (isAvif(read)) found = { type: "image/avif", size: avifSize(read) };

  if (found === null) {
    return {
      ok: false,
      reason: "unsupported-type",
      message: isSvgSource(bytes)
        ? "An SVG file is not an image of the library: insert it as inline `<svg>` with " +
          "insert_html, where it becomes an Svg node."
        : "Not an image of a supported type: PNG, JPEG, WebP, AVIF or GIF, read from its content.",
    };
  }
  const name = found.type.slice("image/".length).toUpperCase();
  if (found.size === null || found.size[0] <= 0 || found.size[1] <= 0) {
    return {
      ok: false,
      reason: "invalid-image",
      message: `Starts like a ${name} image, but its size cannot be read from its header.`,
    };
  }
  return { ok: true, type: found.type, width: found.size[0], height: found.size[1] };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Bounds-checked reads: past the end, `undefined`. */
class Reader {
  constructor(
    readonly bytes: Uint8Array,
    private readonly view: DataView,
  ) {}
  get length(): number {
    return this.bytes.length;
  }
  u8(at: number): number | undefined {
    return at >= 0 && at < this.bytes.length ? this.bytes[at] : undefined;
  }
  u16be(at: number): number | undefined {
    return at >= 0 && at + 2 <= this.bytes.length ? this.view.getUint16(at) : undefined;
  }
  u16le(at: number): number | undefined {
    return at >= 0 && at + 2 <= this.bytes.length ? this.view.getUint16(at, true) : undefined;
  }
  u24le(at: number): number | undefined {
    const low = this.u16le(at);
    const high = this.u8(at + 2);
    return low === undefined || high === undefined ? undefined : low + high * 0x10000;
  }
  u32be(at: number): number | undefined {
    return at >= 0 && at + 4 <= this.bytes.length ? this.view.getUint32(at) : undefined;
  }
  u32le(at: number): number | undefined {
    return at >= 0 && at + 4 <= this.bytes.length ? this.view.getUint32(at, true) : undefined;
  }
}

function startsWith(bytes: Uint8Array, at: number, expected: readonly number[]): boolean {
  if (at + expected.length > bytes.length) return false;
  return expected.every((byte, i) => bytes[at + i] === byte);
}

/** `length` bytes at `at` as Latin-1 text, shorter at the end of `bytes`. */
function ascii(bytes: Uint8Array, at: number, length: number): string {
  let text = "";
  for (let i = at; i < Math.min(at + length, bytes.length); i++) {
    text += String.fromCharCode(bytes[i] as number);
  }
  return text;
}

function pair(width: number | undefined, height: number | undefined): [number, number] | null {
  return width === undefined || height === undefined ? null : [width, height];
}

/** The `IHDR` chunk comes first: width and height, 32-bit big-endian. */
function pngSize(read: Reader): [number, number] | null {
  if (ascii(read.bytes, 12, 4) !== "IHDR") return null;
  return pair(read.u32be(16), read.u32be(20));
}

/** Where the TIFF block of the `eXIf` chunk starts. One after the pixels is not looked for. */
function pngExif(read: Reader): number | null {
  for (let at = 8; ;) {
    const length = read.u32be(at);
    const type = ascii(read.bytes, at + 4, 4);
    if (length === undefined || type === "IDAT") return null;
    if (type === "eXIf") return at + 8;
    // The length and the type before the data, the checksum after it.
    at += 12 + length;
  }
}

/** `size` as it shows: on its side for the orientations 5 to 8 of the TIFF block at `exif`. */
function turned(
  size: [number, number] | null,
  exif: number | null,
  read: Reader,
): [number, number] | null {
  if (size === null || exif === null) return size;
  const orientation = exifOrientation(read, exif);
  return orientation >= 5 && orientation <= 8 ? [size[1], size[0]] : size;
}

/** The orientation (tag 0x0112) in the first directory of the TIFF block at `start`, else 1. */
function exifOrientation(read: Reader, start: number): number {
  const order = ascii(read.bytes, start, 4);
  const little = order === "II*\0";
  if (!little && order !== "MM\0*") return 1;
  const u16 = (at: number) => (little ? read.u16le(at) : read.u16be(at));
  const offset = little ? read.u32le(start + 4) : read.u32be(start + 4);
  if (offset === undefined) return 1;
  const directory = start + offset;
  const count = u16(directory) ?? 0;
  for (let i = 0; i < count; i++) {
    const entry = directory + 2 + i * 12;
    const tag = u16(entry);
    if (tag === undefined) return 1;
    // Its type and its count come before the value.
    if (tag === 0x0112) return u16(entry + 8) ?? 1;
  }
  return 1;
}

/** The logical screen: width and height, 16-bit little-endian. */
function gifSize(read: Reader): [number, number] | null {
  return pair(read.u16le(6), read.u16le(8));
}

/**
 * Walks the segments up to the first start-of-frame marker (`SOF0`…`SOF15` but `DHT`, `JPG` and
 * `DAC`), which holds the height then the width, 16-bit big-endian. `exif` is where the TIFF block
 * of an `APP1` segment before it starts.
 */
function jpegFrame(read: Reader): { size: [number, number] | null; exif: number | null } {
  let at = 2;
  let exif: number | null = null;
  const none = { size: null, exif };
  while (at < read.length) {
    if (read.u8(at) !== 0xff) return none;
    let marker = read.u8(at + 1);
    // Fill bytes: any number of 0xff before a marker.
    while (marker === 0xff) {
      at++;
      marker = read.u8(at + 1);
    }
    if (marker === undefined) return none;
    at += 2;
    // Markers with no length: TEM and the restart markers.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    // End of image, or start of scan before any frame: no size.
    if (marker === 0xd9 || marker === 0xda) return none;
    const length = read.u16be(at);
    if (length === undefined || length < 2) return none;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    // A frame segment holds its precision, then height and width: 7 bytes with its length.
    if (isFrame) {
      return length < 7 ? none : { size: pair(read.u16be(at + 5), read.u16be(at + 3)), exif };
    }
    if (marker === 0xe1 && ascii(read.bytes, at + 2, 6) === "Exif\0\0") exif ??= at + 8;
    at += length;
  }
  return none;
}

/** The first chunk after `WEBP`: `VP8 ` (lossy), `VP8L` (lossless) or `VP8X` (extended). */
function webpSize(read: Reader): [number, number] | null {
  const chunk = ascii(read.bytes, 12, 4);
  if (chunk === "VP8 ") {
    // A key frame: its start code, then 14-bit width and height.
    if (!startsWith(read.bytes, 23, [0x9d, 0x01, 0x2a])) return null;
    const width = read.u16le(26);
    const height = read.u16le(28);
    return width === undefined || height === undefined ? null : [width & 0x3fff, height & 0x3fff];
  }
  if (chunk === "VP8L") {
    if (read.u8(20) !== 0x2f) return null;
    const bits = read.u32le(21);
    if (bits === undefined) return null;
    return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
  }
  if (chunk === "VP8X") {
    const width = read.u24le(24);
    const height = read.u24le(27);
    return width === undefined || height === undefined ? null : [width + 1, height + 1];
  }
  return null;
}

/** An ISO media file whose `ftyp` box names `avif` or `avis`, as its major or a compatible brand. */
function isAvif(read: Reader): boolean {
  if (ascii(read.bytes, 4, 4) !== "ftyp") return false;
  const size = read.u32be(0);
  if (size === undefined || size < 16 || size > read.length) return false;
  for (let at = 8; at + 4 <= size; at += 4) {
    // Offset 12 is the minor version, not a brand.
    if (at === 12) continue;
    const brand = ascii(read.bytes, at, 4);
    if (brand === "avif" || brand === "avis") return true;
  }
  return false;
}

type Box = { type: string; start: number; end: number };

/** The boxes between `start` and `end`, stopping at the first that does not fit. */
function boxes(read: Reader, start: number, end: number): Box[] {
  const found: Box[] = [];
  let at = start;
  while (at + 8 <= end) {
    let size = read.u32be(at);
    let header = 8;
    if (size === 1) {
      // A 64-bit size: the high half must be 0 for anything this reader looks at.
      if (read.u32be(at + 8) !== 0) break;
      size = read.u32be(at + 12);
      header = 16;
    } else if (size === 0) size = end - at;
    if (size === undefined || size < header || at + size > end) break;
    found.push({ type: ascii(read.bytes, at + 4, 4), start: at + header, end: at + size });
    at += size;
  }
  return found;
}

/**
 * The largest `ispe` (image spatial extents) property of `meta` > `iprp` > `ipco`: the primary
 * image, or the whole grid when the image is made of tiles. `meta` is a full box (4 bytes of
 * version and flags before its children), and so is `ispe`.
 */
function avifSize(read: Reader): [number, number] | null {
  let best: [number, number] | null = null;
  for (const meta of boxes(read, 0, read.length).filter((box) => box.type === "meta")) {
    for (const iprp of boxes(read, meta.start + 4, meta.end).filter((b) => b.type === "iprp")) {
      for (const ipco of boxes(read, iprp.start, iprp.end).filter((b) => b.type === "ipco")) {
        for (const ispe of boxes(read, ipco.start, ipco.end).filter((b) => b.type === "ispe")) {
          // Version and flags, width, height: a shorter box holds no size.
          if (ispe.end - ispe.start < 12) continue;
          const size = pair(read.u32be(ispe.start + 4), read.u32be(ispe.start + 8));
          if (size !== null && (best === null || size[0] * size[1] > best[0] * best[1])) {
            best = size;
          }
        }
      }
    }
  }
  return best;
}

/**
 * Text that opens with an `<svg` element, after an optional BOM, XML declaration, doctype or comments.
 * Each of these ends at the first place it can, so what comes before the element is read once.
 */
export function isSvgSource(bytes: Uint8Array): boolean {
  // A UTF-8 byte order mark, read as Latin-1.
  let rest = ascii(bytes, 0, 1024)
    .replace(/^\xEF\xBB\xBF/, "")
    .trimStart();
  if (/^<\?xml/i.test(rest) && rest.includes(">"))
    rest = rest.slice(rest.indexOf(">") + 1).trimStart();
  for (;;) {
    if (/^<svg[\s>]/i.test(rest)) return true;
    const close = rest.startsWith("<!--") ? "-->" : /^<!doctype/i.test(rest) ? ">" : null;
    const end = close === null ? -1 : rest.indexOf(close, "<!--".length);
    if (close === null || end === -1) return false;
    rest = rest.slice(end + close.length).trimStart();
  }
}
