// What moves with a project between the app's folders and a remote server's (#270), by the command
// that does it.

import { sha256 } from "@opendesign/mcp";
import { encodePng } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessCommand } from "../src/access-command.ts";
import { FONT_INDEX_FILE, readFontIndex } from "../src/font-cache.ts";
import { designWith } from "./library-fixtures.ts";

const FONT = join(import.meta.dir, "fixtures/fonts/Redacted-Regular.ttf");
const png = (red: number) =>
  encodePng({ width: 1, height: 1, data: new Uint8Array([red, 0, 0, 255]) });
const [USED, SHARED, PRIVATE, LOST] = [png(1), png(2), png(3), png(4)];

let base: string;
let app: { assets: string; fonts: string };
let designs: string;
let project: string;

const at = (...names: string[]) => join(base, ...names);
async function run(...args: string[]) {
  const said: string[] = [];
  const say = (text: string) => void said.push(text);
  const code = await accessCommand([at("data"), ...args], { say, fail: say });
  return { code, text: said.join("\n") };
}
const names = async (folder: string) =>
  (await fs.readdir(folder)).filter((name) => /^[0-9a-f]{64}$/.test(name)).toSorted();
/** Of an image, a background and a text. */
const design = (image: Uint8Array, background: Uint8Array, font: string) =>
  designWith(
    [sha256(image)],
    [sha256(background)],
    `<p style="margin: 0; font-family: ${font}">Text</p>`,
  );
const hashes = (...images: Uint8Array[]) => images.map((bytes) => sha256(bytes)).toSorted();

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-project-files-")));
  app = { assets: at("app/assets"), fonts: at("app/fonts") };
  designs = at("designs");
  await Promise.all(
    [app.assets, app.fonts, join(designs, "deep")].map((path) =>
      fs.mkdir(path, { recursive: true }),
    ),
  );
  await Promise.all(
    [USED, SHARED, PRIVATE].map((bytes) => fs.writeFile(join(app.assets, sha256(bytes)), bytes)),
  );
  const font = new Uint8Array(await fs.readFile(FONT));
  const families = ["Redacted", "Karla"].map((family, i) => {
    const bytes = i === 0 ? font : new Uint8Array([...font, i]);
    return { family, bytes, hash: sha256(bytes) };
  });
  await Promise.all(families.map(({ hash, bytes }) => fs.writeFile(join(app.fonts, hash), bytes)));
  await fs.writeFile(
    join(app.fonts, FONT_INDEX_FILE),
    JSON.stringify({
      version: 1,
      families: families.map(({ family, hash }) => ({
        family,
        faces: [{ weight: 400, style: "normal", hash, type: "font/ttf" }],
      })),
    }),
  );
  await fs.writeFile(join(designs, "a.opendesign"), design(USED, SHARED, "'Nowhere', Redacted"));
  await fs.writeFile(join(designs, "deep/b.opendesign"), design(SHARED, LOST, "Nowhere"));
  project = /\(([0-9a-f]{16})/.exec((await run("project", "add", "Shop", designs)).text)?.[1] ?? "";
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

test("a font only an svg's markup names is taken too (#7)", async () => {
  const lettered = `<svg><text font-family="Nowhere, &quot;Karla&quot;">Logo</text></svg>`;
  await fs.writeFile(join(designs, "c.opendesign"), designWith([], [], lettered));
  const { text } = await run("project", "import", "Shop", "--fonts", app.fonts);
  expect(text).toContain("fonts Redacted, Karla");
});

test("a project takes the images and fonts its designs use, no other, and says what is missing", async () => {
  const own = at("data/projects", project);
  const asked = ["project", "import", "Shop", "--assets", app.assets, "--fonts", app.fonts];
  const { code, text } = await run(...asked);
  expect({ code, text }).toEqual({
    code: 0,
    text:
      `Project Shop (${project}): 2 designs read, 2 images in place, fonts Redacted.\n` +
      `Missing: image ${sha256(LOST)}, in deep/b.opendesign.`,
  });
  expect(await names(join(own, "assets"))).toEqual(hashes(USED, SHARED));
  expect((await readFontIndex(join(own, "fonts", FONT_INDEX_FILE)))?.map((f) => f.family)).toEqual([
    "Redacted",
  ]);
  // Again: nothing more, and nothing lost.
  expect(await run(...asked)).toEqual({ code, text });
  expect(await names(join(own, "assets"))).toEqual(hashes(USED, SHARED));

  // And back, into folders of another machine.
  const back = { assets: at("back/assets"), fonts: at("back/fonts") };
  await fs.mkdir(at("back"));
  const returned = await run(
    "project",
    "export",
    project,
    "--assets",
    back.assets,
    "--fonts",
    back.fonts,
  );
  expect(returned.code).toBe(0);
  expect(await names(back.assets)).toEqual(hashes(USED, SHARED));
  expect((await readFontIndex(join(back.fonts, FONT_INDEX_FILE)))?.[0]?.family).toBe("Redacted");
  expect(await names(app.assets)).toEqual(hashes(USED, SHARED, PRIVATE));
});

test("a design that cannot be read is said, and what the others use is copied", async () => {
  await fs.writeFile(join(designs, "c.opendesign"), "{");
  const { code, text } = await run("project", "import", "Shop", "--assets", app.assets);
  expect(code).toBe(0);
  expect(text).toContain("2 designs read, 2 images in place, no downloaded font.");
  expect(text).toContain("Not read: c.opendesign: ");
});

test("a folder that cannot be one is refused, and stays as it is", async () => {
  await fs.mkdir(at("other"));
  await fs.writeFile(at("other/notes.txt"), "mine");
  expect(await run("project", "export", "Shop", "--assets", at("other"))).toMatchObject({
    text: expect.stringContaining("holds other files"),
  });
  expect(await fs.readdir(at("other"))).toEqual(["notes.txt"]);
  // Fonts go next to other files, but never over them.
  const own = ["project", "export", "Shop", "--fonts", at("other")];
  await run("project", "import", "Shop", "--fonts", app.fonts);
  await fs.writeFile(at("other/index.json"), '{"mine":true}');
  expect(await run(...own)).toMatchObject({
    code: 1,
    text: expect.stringContaining("index.json is no list of fonts"),
  });
  expect(await fs.readFile(at("other/index.json"), "utf8")).toBe('{"mine":true}');
  expect((await fs.readdir(at("other"))).toSorted()).toEqual(["index.json", "notes.txt"]);
  const nowhere = await run("project", "import", "Shop", "--assets", at("nowhere"));
  expect(nowhere).toMatchObject({ code: 1, text: expect.stringContaining("Cannot read") });
  expect((await run("project", "import", "Shop")).code).toBe(2);
  expect((await run("list", "--assets", app.assets)).code).toBe(2);
  expect((await run("project", "import", "Bank", "--assets", app.assets)).code).toBe(2);
});

test("a project whose folder now leads to another's gives nothing of it", async () => {
  await fs.mkdir(at("bank"));
  await fs.writeFile(at("bank/b.opendesign"), design(PRIVATE, PRIVATE, "Redacted"));
  expect((await run("project", "add", "Bank", at("bank"))).code).toBe(0);
  const asked = ["project", "import", "Shop", "--assets", app.assets];
  await Promise.all(["bank", "elsewhere"].map((name) => fs.mkdir(at(name), { recursive: true })));
  await fs.rename(designs, at("moved"));
  for (const target of [at("bank"), at("elsewhere")]) {
    // oxlint-disable no-await-in-loop -- one link after the other
    await fs.symlink(target, designs);
    const { code, text } = await run(...asked);
    expect({ target, code }).toEqual({ target, code: 1 });
    expect(text).not.toContain("read,");
    await fs.rm(designs);
    // oxlint-enable no-await-in-loop
  }
  expect(await fs.readdir(at("data/projects", project)).catch(() => [])).toEqual([]);
});

test("a weight a family got since is added to those there", async () => {
  const asked = ["project", "import", "Shop", "--fonts", app.fonts];
  expect((await run(...asked)).code).toBe(0);
  const index = join(app.fonts, FONT_INDEX_FILE);
  const families = (await readFontIndex(index))!;
  const bold = new Uint8Array([...(await fs.readFile(FONT)), 9]);
  await fs.writeFile(join(app.fonts, sha256(bold)), bold);
  families[0]!.faces.push({ weight: 700, style: "normal", hash: sha256(bold), type: "font/ttf" });
  await fs.writeFile(index, JSON.stringify({ version: 1, families }));
  expect((await run(...asked)).code).toBe(0);
  const there = await readFontIndex(at("data/projects", project, "fonts", FONT_INDEX_FILE));
  expect(there?.map(({ faces }) => faces.map(({ weight }) => weight))).toEqual([[400, 700]]);
});
