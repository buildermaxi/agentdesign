import { MAX_IMAGE_BYTES } from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import { encodePng } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FONT_INDEX_FILE, FONT_INDEX_VERSION } from "../src/font-cache.ts";
import { type ImageLibrary, openImageLibrary } from "../src/image-library.ts";
import { type Library, renderResources } from "../src/library.ts";

const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  ),
);

let folder: string;
let images: ImageLibrary;
let library: Library;
const image = (name: string) => join(folder, "assets", name);
const font = (name: string) => join(folder, "fonts", name);

beforeEach(async () => {
  folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-library-")));
  await fs.mkdir(join(folder, "assets"));
  await fs.mkdir(join(folder, "fonts"));
  images = await openImageLibrary(join(folder, "assets"));
  library = renderResources(images, join(folder, "fonts"));
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

test("an image is read by its hash, one added later too", async () => {
  const hash = sha256(PNG);
  expect(await library.has(hash)).toBe(false);
  expect(await library.image(hash)).toBeNull();
  await fs.writeFile(image(hash), PNG);
  expect(await library.has(hash)).toBe(true);
  expect(await library.image(hash)).toEqual({ type: "image/png", bytes: PNG });
});

test("bytes that are not those of the hash, or no image, are never shown", async () => {
  const hash = sha256(PNG);
  await fs.writeFile(image(hash), PNG);
  expect(await library.has(hash)).toBe(true);
  // Damaged after it was found whole: missing from the render, so it is missing for `lint` too.
  await fs.writeFile(image(hash), new Uint8Array([...PNG, 0]));
  expect(await library.image(hash)).toBeNull();
  expect(await library.has(hash)).toBe(false);
  await fs.writeFile(image(hash), PNG);
  expect(await library.has(hash)).toBe(true);
  const text = new TextEncoder().encode("<svg onload='alert(1)'/>");
  await fs.writeFile(image(sha256(text)), text);
  expect(await library.image(sha256(text))).toBeNull();
  expect(await library.has(sha256(text))).toBe(false);
});

test("images asked about together are read one at a time, and each once", async () => {
  const pictures = Array.from({ length: 12 }, (_, i) =>
    encodePng({ width: 1, height: 1, data: new Uint8Array([i, 0, 0, 255]) }),
  );
  const hashes = pictures.map((bytes) => sha256(bytes));
  await Promise.all(hashes.map((hash, i) => fs.writeFile(image(hash), pictures[i] as Uint8Array)));
  let reading = 0;
  let most = 0;
  let reads = 0;
  const watched = renderResources(
    {
      folder: images.folder,
      async read(hash) {
        reads++;
        most = Math.max(most, ++reading);
        await Bun.sleep(1);
        const bytes = await images.read(hash);
        reading--;
        return bytes;
      },
    },
    join(folder, "fonts"),
  );
  const held = await Promise.all([...hashes, ...hashes].map((hash) => watched.has(hash)));
  expect(held).toEqual(held.map(() => true));
  expect({ most, reads }).toEqual({ most: 1, reads: hashes.length });
});

test("a file too large is not read", async () => {
  const hash = "0a".repeat(32);
  await fs.writeFile(image(hash), "");
  await fs.truncate(image(hash), MAX_IMAGE_BYTES + 1);
  expect(await library.image(hash)).toBeNull();
  expect(await library.has(hash)).toBe(false);
});

test("only a hash names a file: no path leads out of the folder", async () => {
  await fs.writeFile(join(folder, "secret"), PNG);
  await fs.mkdir(image("0b".repeat(32)));
  for (const name of ["../secret", "", ".", "index.json", "0b".repeat(32)]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect([await library.has(name), await library.image(name), await library.font(name)]).toEqual([
      false,
      null,
      null,
    ]);
  }
});

test("the fonts are those of the cache's index, and their files its hashes", async () => {
  expect(await library.families()).toEqual([]);
  const bytes = new Uint8Array([0, 1, 0, 0]);
  const hash = sha256(bytes);
  const faces = [{ weight: 400, style: "normal", hash, type: "font/ttf" }];
  const families = [
    { family: "Inter", faces },
    { family: 'Bad"; } body { color: red', faces },
    { family: "Path", faces: [{ ...faces[0], hash: "../../secret" }] },
  ];
  await fs.writeFile(
    font(FONT_INDEX_FILE),
    JSON.stringify({ version: FONT_INDEX_VERSION, families }),
  );
  expect(await library.families()).toEqual([{ family: "Inter", faces }] as never);
  expect(await library.font(hash)).toBeNull();
  await fs.writeFile(font(hash), bytes);
  expect(await library.font(hash)).toEqual(bytes);
  await fs.writeFile(font(FONT_INDEX_FILE), "{");
  expect(await library.families()).toEqual([]);
});
