import { inflateSync } from "node:zlib";

/** Pixels, row by row from the top left: four bytes each, red, green, blue and alpha. */
export type Bitmap = { width: number; height: number; data: Uint8Array };

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Color types read: truecolor, and truecolor with alpha. */
const CHANNELS: Record<number, number> = { 2: 3, 6: 4 };
/** The most pixels one bitmap holds: past it, the PNG is not decoded. */
export const MAX_BITMAP_PIXELS = 50_000_000;

/**
 * Decodes a PNG as Chrome writes screenshots: 8 bits per channel, truecolor with or without alpha,
 * not interlaced. Anything else, or a damaged file, is `undefined`.
 */
export function decodePng(png: Uint8Array): Bitmap | undefined {
  if (png.length < 8 || SIGNATURE.some((byte, i) => png[i] !== byte)) return undefined;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  const data: Uint8Array[] = [];
  for (let at = 8; at + 12 <= png.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    const body = png.subarray(at + 8, at + 8 + length);
    if (body.length !== length) return undefined;
    if (type === "IHDR") {
      if (length !== 13) return undefined;
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      const [depth, color, compression, filter, interlace] = body.subarray(8);
      channels = CHANNELS[color ?? -1] ?? 0;
      if (depth !== 8 || channels === 0 || compression !== 0 || filter !== 0 || interlace !== 0) {
        return undefined;
      }
    } else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    at += 12 + length;
  }
  if (width === 0 || height === 0 || width * height > MAX_BITMAP_PIXELS) return undefined;
  let raw: Uint8Array;
  try {
    raw = inflateSync(Buffer.concat(data));
  } catch {
    return undefined;
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return undefined;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? (rows[out + i - channels] as number) : 0;
      const up = y > 0 ? (rows[out - stride + i] as number) : 0;
      const corner = y > 0 && i >= channels ? (rows[out - stride + i - channels] as number) : 0;
      const value = line[i] as number;
      let predicted: number;
      if (filter === 0) predicted = 0;
      else if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) predicted = paeth(left, up, corner);
      else return undefined;
      rows[out + i] = (value + predicted) & 0xff;
    }
  }
  if (channels === 4) return { width, height, data: rows };
  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    rgba.set(rows.subarray(p * 3, p * 3 + 3), p * 4);
    rgba[p * 4 + 3] = 255;
  }
  return { width, height, data: rgba };
}

function paeth(left: number, up: number, corner: number): number {
  const estimate = left + up - corner;
  const toLeft = Math.abs(estimate - left);
  const toUp = Math.abs(estimate - up);
  const toCorner = Math.abs(estimate - corner);
  if (toLeft <= toUp && toLeft <= toCorner) return left;
  return toUp <= toCorner ? up : corner;
}
