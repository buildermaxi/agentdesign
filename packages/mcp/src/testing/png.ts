import { crc32, deflateSync } from "node:zlib";

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/**
 * A PNG of `bitmap` (RGBA), as Chrome would write it: with alpha, or without (`rgb`), each row
 * filtered with `filters[row % filters.length]` (0 to 4). `level` 0 does not compress it: a file as
 * large as its pixels.
 */
export function encodePng(
  bitmap: { width: number; height: number; data: Uint8Array },
  { rgb = false, filters = [0], level }: { rgb?: boolean; filters?: number[]; level?: number } = {},
): Uint8Array {
  const { width, height, data } = bitmap;
  const channels = rgb ? 3 : 4;
  const stride = width * channels;
  const pixels = new Uint8Array(height * stride);
  for (let p = 0; p < width * height; p++) {
    for (let c = 0; c < channels; c++) pixels[p * channels + c] = data[p * 4 + c] as number;
  }
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const filter = filters[y % filters.length] as number;
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const at = y * stride + i;
      const left = i >= channels ? (pixels[at - channels] as number) : 0;
      const up = y > 0 ? (pixels[at - stride] as number) : 0;
      const corner = y > 0 && i >= channels ? (pixels[at - stride - channels] as number) : 0;
      const estimate = left + up - corner;
      const [toLeft, toUp, toCorner] = [left, up, corner].map((v) => Math.abs(estimate - v));
      const paeth =
        (toLeft as number) <= (toUp as number) && (toLeft as number) <= (toCorner as number)
          ? left
          : (toUp as number) <= (toCorner as number)
            ? up
            : corner;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter] as number;
      raw[y * (stride + 1) + 1 + i] = ((pixels[at] as number) - predicted) & 0xff;
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, rgb ? 2 : 6, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(raw, level === undefined ? {} : { level }))),
    chunk("IEND", new Uint8Array()),
  ];
  return new Uint8Array(Buffer.concat(parts));
}
