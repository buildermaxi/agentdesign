import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE_TYPES, isSvgSource, readImageHeader } from "../src/index.ts";
import { growthRatio } from "./helpers.ts";

const IMAGES = join(import.meta.dir, "fixtures/images");
const fixture = (name: string) => new Uint8Array(readFileSync(join(IMAGES, name)));
const bytes = (text: string) => new TextEncoder().encode(text);

/** A TIFF block whose one tag is the orientation `value`, in either byte order. */
const exif = (value: number, little: boolean) =>
  little
    ? [0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, value, 0, 0, 0, 0, 0, 0, 0]
    : [
        0x4d,
        0x4d,
        0,
        0x2a,
        0,
        0,
        0,
        8,
        0,
        1,
        1,
        0x12,
        0,
        3,
        0,
        0,
        0,
        1,
        0,
        value,
        0,
        0,
        0,
        0,
        0,
        0,
      ];

const turnedJpeg = (tiff: readonly number[]) => {
  const [start, rest] = [fixture("image.jpg").slice(0, 2), fixture("image.jpg").slice(2)];
  const body = [...bytes("Exif"), 0, 0, ...tiff];
  return new Uint8Array([...start, 0xff, 0xe1, 0, body.length + 2, ...body, ...rest]);
};
const turnedPng = (tiff: readonly number[]) => {
  // After the signature and the `IHDR` chunk. Its checksum is not read.
  const [start, rest] = [fixture("image.png").slice(0, 33), fixture("image.png").slice(33)];
  const chunk = [0, 0, 0, tiff.length, ...bytes("eXIf"), ...tiff, 0, 0, 0, 0];
  return new Uint8Array([...start, ...chunk, ...rest]);
};

describe("the size of a photo turned by its EXIF orientation", () => {
  test.each([
    [1, 5, 3],
    [3, 5, 3],
    [5, 3, 5],
    [6, 3, 5],
    [8, 3, 5],
    // Not an orientation.
    [9, 5, 3],
  ])("orientation %i shows as %i×%i", (value, width, height) => {
    for (const little of [true, false]) {
      const tiff = exif(value, little);
      expect(readImageHeader(turnedJpeg(tiff))).toEqual({
        ok: true,
        type: "image/jpeg",
        width,
        height,
      });
      expect(readImageHeader(turnedPng(tiff))).toEqual({
        ok: true,
        type: "image/png",
        width,
        height,
      });
    }
  });

  test("EXIF data that is cut or wrong turns nothing", () => {
    const tiff = exif(6, true);
    const far = tiff.with(4, 0xff);
    for (const bad of [[], tiff.slice(0, 6), tiff.slice(0, 18), far, [1, 2, 3, 4, ...tiff]]) {
      expect(readImageHeader(turnedJpeg(bad))).toMatchObject({ width: 5, height: 3 });
      expect(readImageHeader(turnedPng(bad))).toMatchObject({ width: 5, height: 3 });
    }
  });
});

describe("readImageHeader", () => {
  test.each([
    ["image.png", "image/png", 5, 3],
    ["photo.png", "image/png", 64, 48],
    ["image.jpg", "image/jpeg", 5, 3],
    ["image.gif", "image/gif", 5, 3],
    ["image.webp", "image/webp", 5, 3],
    ["image-lossless.webp", "image/webp", 5, 3],
    ["image-alpha.webp", "image/webp", 7, 4],
    ["image.avif", "image/avif", 5, 3],
  ] as const)("reads %s as %s, %i×%i", (name, type, width, height) => {
    expect(readImageHeader(fixture(name))).toEqual({ ok: true, type, width, height });
  });

  test("every accepted type has a fixture", () => {
    const types = ["image.png", "image.jpg", "image.gif", "image.webp", "image.avif"].map(
      (name) => {
        const header = readImageHeader(fixture(name));
        return header.ok ? header.type : null;
      },
    );
    expect(types.toSorted()).toEqual([...IMAGE_TYPES].toSorted());
  });

  test("the type comes from the content: a text file named like an image is refused", () => {
    expect(readImageHeader(bytes("hello, I am not a picture\n"))).toMatchObject({
      ok: false,
      reason: "unsupported-type",
    });
    expect(readImageHeader(new Uint8Array())).toMatchObject({ reason: "unsupported-type" });
  });

  test("an SVG file is refused with a pointer to inline svg", () => {
    for (const text of [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
      '﻿<?xml version="1.0"?>\n<!-- icon -->\n<!DOCTYPE svg>\n<svg>',
    ]) {
      const header = readImageHeader(bytes(text));
      expect(header).toMatchObject({ ok: false, reason: "unsupported-type" });
      expect(header.ok ? "" : header.message).toContain("inline `<svg>`");
    }
  });

  test("a header cut short, or with a size of zero, is an invalid image", () => {
    for (const name of ["image.png", "image.jpg", "image.gif", "image.webp", "image.avif"]) {
      const whole = fixture(name);
      // Long enough to be recognized, too short to hold the size.
      const length = name.endsWith(".avif") ? 40 : name.endsWith(".gif") ? 8 : 14;
      const cut = whole.slice(0, length);
      expect({ name, header: readImageHeader(cut) }).toMatchObject({
        name,
        header: { ok: false, reason: "invalid-image" },
      });
    }
    const png = fixture("image.png");
    png.fill(0, 16, 20);
    expect(readImageHeader(png)).toMatchObject({ ok: false, reason: "invalid-image" });
  });

  test("a frame segment too short for a size is no size, not the next segment's bytes", () => {
    // SOI, then an SOF0 of length 2 (no room for a size), then an APP0 segment.
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x02, 0xff, 0xe0, 0x00, 0x08, 0x00, 0x10, 0x00, 0x20, 0, 0,
    ]);
    expect(readImageHeader(jpeg)).toMatchObject({ ok: false, reason: "invalid-image" });
  });

  test("an AVIF ispe box too short for a size is skipped, not read past its end", () => {
    const box = (type: string, body: number[]) => {
      const size = 8 + body.length;
      return [
        size >>> 24,
        (size >>> 16) & 255,
        (size >>> 8) & 255,
        size & 255,
        ...bytes(type),
        ...body,
      ];
    };
    const ftyp = box("ftyp", [...bytes("avif"), 0, 0, 0, 0, ...bytes("mif1")]);
    // A 4-byte ispe (version and flags only), then a box whose bytes would read as a size.
    const ispe = box("ispe", [0, 0, 0, 0]);
    const next = box("free", [0, 0, 0, 9, 0, 0, 0, 9]);
    const ipco = box("ipco", [...ispe, ...next]);
    const iprp = box("iprp", ipco);
    const meta = box("meta", [0, 0, 0, 0, ...iprp]);
    expect(readImageHeader(new Uint8Array([...ftyp, ...meta]))).toMatchObject({
      ok: false,
      reason: "invalid-image",
    });
  });

  test("a huge size is read from the header alone, nothing decoded", () => {
    const png = fixture("image.png");
    const view = new DataView(png.buffer);
    view.setUint32(16, 100_000);
    view.setUint32(20, 50_000);
    expect(readImageHeader(png)).toEqual({
      ok: true,
      type: "image/png",
      width: 100_000,
      height: 50_000,
    });
  });

  test("random bytes never throw", () => {
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31);
    const prefixes = [
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      [0xff, 0xd8, 0xff],
      [...bytes("RIFF\0\0\0\0WEBPVP8 ")],
      [...bytes("RIFF\0\0\0\0WEBPVP8L")],
      [...bytes("GIF89a")],
      [0, 0, 0, 24, ...bytes("ftypavif")],
    ];
    for (let i = 0; i < 2000; i++) {
      const prefix = prefixes[i % prefixes.length] as number[];
      const tail = Array.from({ length: next() % 64 }, () => next() % 256);
      expect(() => readImageHeader(new Uint8Array([...prefix, ...tail]))).not.toThrow();
    }
  });
});

const source = (text: string) => isSvgSource(bytes(text));
/** Comments that open one after the other, and no `<svg>`. */
const readComments = (count: number) => void source(`<!--${"--><!--".repeat(count)}`);

describe("isSvgSource", () => {
  test("an `<svg>` is found after what may come before it", () => {
    for (const text of [
      "<svg>",
      '\ufeff \n<SVG viewBox="0 0 1 1">',
      '<?xml version="1.0"?>\n<svg>',
      '<?xml version="1.0"?><!-- a > b --> <!---->\n<!DOCTYPE svg PUBLIC "a" "b">\n<!-- c --><svg\n>',
    ]) {
      expect([text, source(text)]).toEqual([text, true]);
    }
    for (const text of [
      "",
      "svg",
      "<svgx>",
      "<html><svg>",
      "a <svg>",
      "<!-- <svg>",
      "<!-- <svg> -->",
      "<!-- a --> b --><svg>",
      // An XML declaration comes first, and once.
      '<!-- a --><?xml version="1.0"?><svg>',
      '<?xml version="1.0"?><?xml version="1.0"?><svg>',
      "<!doctype svg",
      `<!--${" ".repeat(1024)}--><svg>`,
    ]) {
      expect([text, source(text)]).toEqual([text, false]);
    }
  });

  test("comments that lead to no `<svg>` are read in linear time", () => {
    // Four times as many: about four times as long.
    expect(growthRatio(readComments, 3, 12)).toBeLessThan(9);
  }, 60_000);
});
