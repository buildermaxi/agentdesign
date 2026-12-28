import { FONT_INDEX_FILE } from "../src/font-cache.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogFamily,
  cssRequestUrl,
  fontType,
  googleCatalog,
  openFontLibrary,
  parseCatalog,
  readFaceRules,
} from "../src/font-library.ts";

const TTF = new Uint8Array(
  readFileSync(join(import.meta.dir, "fixtures/fonts/Redacted-Regular.ttf")),
);
const TTF_HASH = createHash("sha256").update(TTF).digest("hex");
/** Another face: the same font with a byte changed past its header, so another hash. */
const BOLD = TTF.slice();
BOLD[BOLD.length - 1] = (TTF.at(-1) ?? 0) ^ 0xff;
const BOLD_HASH = createHash("sha256").update(BOLD).digest("hex");

const CATALOG: Map<string, CatalogFamily> = parseCatalog(
  "Redacted:400,700\nRedacted Script:300,400,700\nOpen Sans:400,400i\n",
);

const folders: string[] = [];
const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) server.stop(true);
  await Promise.all(folders.splice(0).map((each) => rm(each, { recursive: true, force: true })));
});

function tempFolder(): string {
  const created = mkdtempSync(join(tmpdir(), "opendesign-fonts-"));
  folders.push(created);
  return created;
}

/**
 * A stand-in for Google Fonts: `/css2` answers with `css(origin)`, `/files/<name>` with `files`.
 * `requests` lists each path asked.
 */
/** Redacted's two faces, as the CSS API answers. */
function fontServerCss(origin: string): string {
  return (
    `@font-face {\n  font-family: 'Redacted';\n  font-style: normal;\n  font-weight: 400;\n` +
    `  src: url(${origin}/files/regular.ttf) format('truetype');\n}\n` +
    `@font-face {\n  font-family: 'Redacted';\n  font-style: normal;\n  font-weight: 700;\n` +
    `  src: url(${origin}/files/bold.ttf) format('truetype');\n}\n`
  );
}

/** Redacted's faces, or Redacted Script's when it is asked for. */
function bothFamiliesCss(origin: string, search: string): string {
  return search.includes("Script")
    ? `@font-face { font-style: normal; font-weight: 300; src: url(${origin}/files/regular.ttf); }\n` +
        `@font-face { font-style: normal; font-weight: 400; src: url(${origin}/files/regular.ttf); }\n` +
        `@font-face { font-style: normal; font-weight: 700; src: url(${origin}/files/bold.ttf); }`
    : fontServerCss(origin);
}

function fontServer(
  css: (origin: string, search: string) => string = fontServerCss,
  files: Record<string, Uint8Array> = { "regular.ttf": TTF, "bold.ttf": BOLD },
) {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      requests.push(`${url.pathname}${url.search}`);
      if (url.pathname === "/css2") return new Response(css(url.origin, url.search));
      const file = files[url.pathname.replace("/files/", "")];
      return file === undefined ? new Response("no", { status: 404 }) : new Response(file);
    },
  });
  servers.push(server);
  const origin = `http://127.0.0.1:${server.port}`;
  return {
    origin,
    requests,
    options: { catalog: CATALOG, cssUrl: `${origin}/css2`, fileOrigins: [origin] },
  };
}

describe("the catalog", () => {
  test("reads one family per line, its faces as weights with `i` for italic", () => {
    expect(parseCatalog("Open Sans:400,700i\nbad name!:400\nNo Faces:\nX:400,abc,1001,1")).toEqual(
      new Map([
        [
          "open sans",
          {
            family: "Open Sans",
            faces: [
              { weight: 400, style: "normal" },
              { weight: 700, style: "italic" },
            ],
          },
        ],
        [
          "x",
          {
            family: "X",
            faces: [
              { weight: 400, style: "normal" },
              { weight: 1, style: "normal" },
            ],
          },
        ],
      ]),
    );
  });

  test("the shipped catalog has the families agents ask for", () => {
    const catalog = googleCatalog();
    expect(catalog.size).toBeGreaterThan(1000);
    for (const family of ["Inter", "Roboto", "Playfair Display", "Open Sans"]) {
      expect(catalog.get(family.toLowerCase())?.family).toBe(family);
    }
  });

  test("asks the CSS API for every face, sorted as it wants", () => {
    expect(
      cssRequestUrl("https://fonts.googleapis.com/css2", CATALOG.get("open sans") as CatalogFamily),
    ).toBe("https://fonts.googleapis.com/css2?family=Open+Sans:ital,wght@0,400;1,400");
  });
});

/** Twelve zero bytes after `tag`: enough for `fontType` to read. */
function tagged(tag: string): Uint8Array {
  return new Uint8Array([...new TextEncoder().encode(tag), ...new Uint8Array(12)]);
}

describe("reading an answer", () => {
  test("reads each rule's style, weight and URL", () => {
    expect(
      readFaceRules(
        `@font-face { font-style: italic; font-weight: 700; src: url("https://a/b.ttf") format("truetype"); }`,
      ),
    ).toEqual([{ weight: 700, style: "italic", url: "https://a/b.ttf" }]);
  });

  test.each([
    "",
    "not css",
    "@font-face { font-style: oblique; font-weight: 400; src: url(a); }",
    "@font-face { font-style: normal; font-weight: bold; src: url(a); }",
    "@font-face { font-style: normal; font-weight: 400; }",
    "@font-face { font-style: normal; font-weight: 400; src: url(a); unicode-range: U+0000-00FF; }",
    "@font-face { font-style: normal; font-weight: 400; src: url(a); } @font-face { font-style: normal; font-weight: 400; src: url(b); }",
  ])("refuses %j", (css) => {
    expect(readFaceRules(css)).toBeUndefined();
  });

  test("tells font files by their first bytes", () => {
    expect(fontType(TTF)).toBe("font/ttf");
    expect(fontType(tagged("OTTO"))).toBe("font/otf");
    expect(fontType(tagged("wOFF"))).toBe("font/woff");
    expect(fontType(tagged("wOF2"))).toBe("font/woff2");
    expect(fontType(tagged("<htm"))).toBeUndefined();
    expect(fontType(new Uint8Array([0, 1, 0, 0]))).toBeUndefined();
  });
});

/** Redacted Script's three faces, the last one a file the server does not have. */
function scriptFaces(origin: string): string {
  return (
    `@font-face { font-style: normal; font-weight: 300; src: url(${origin}/files/regular.ttf); }` +
    `@font-face { font-style: normal; font-weight: 400; src: url(${origin}/files/other.ttf); }` +
    `@font-face { font-style: normal; font-weight: 700; src: url(${origin}/files/nope.ttf); }`
  );
}

describe("openFontLibrary", () => {
  test("downloads a family once, by any case, and keeps it across a reopen", async () => {
    const dir = tempFolder();
    const server = fontServer();
    const library = await openFontLibrary(dir, server.options);
    let changes = 0;
    library.onChange(() => changes++);
    const [first, second] = await Promise.all([library.add("redacted"), library.add("REDACTED")]);
    const faces = [
      { weight: 400, style: "normal" as const },
      { weight: 700, style: "normal" as const },
    ];
    expect(first).toEqual({ ok: true, family: "Redacted", faces, downloaded: true });
    expect(second).toEqual(first);
    expect(server.requests).toEqual([
      "/css2?family=Redacted:ital,wght@0,400;0,700",
      "/files/regular.ttf",
      "/files/bold.ttf",
    ]);
    expect(changes).toBe(1);
    expect(await library.add("Redacted")).toEqual({ ...first, downloaded: false } as never);
    expect(server.requests).toHaveLength(3);
    expect(library.get(TTF_HASH)).toEqual({
      weight: 400,
      style: "normal",
      hash: TTF_HASH,
      type: "font/ttf",
    });
    expect(await library.read(BOLD_HASH)).toEqual(BOLD);
    await library.settled();

    const reopened = await openFontLibrary(dir, server.options);
    expect(reopened.find("redacted")?.faces.map((face) => face.hash)).toEqual([
      TTF_HASH,
      BOLD_HASH,
    ]);
    expect(await reopened.add("Redacted")).toMatchObject({ ok: true, downloaded: false });
    expect(server.requests).toHaveLength(3);
  });

  test("a family whose file is gone is forgotten at the next start, and downloaded again", async () => {
    const dir = tempFolder();
    const server = fontServer();
    const library = await openFontLibrary(dir, server.options);
    expect(await library.add("Redacted")).toMatchObject({ ok: true });
    await library.settled();
    await rm(join(dir, BOLD_HASH));
    const reopened = await openFontLibrary(dir, server.options);
    expect(reopened.families()).toEqual([]);
    expect(await reopened.add("Redacted")).toMatchObject({ ok: true, downloaded: true });
    await reopened.settled();
    expect(JSON.parse(await readFile(join(dir, FONT_INDEX_FILE), "utf8")).families).toHaveLength(1);
  });

  test("a damaged file is never served", async () => {
    const dir = tempFolder();
    const library = await openFontLibrary(dir, fontServer().options);
    await library.add("Redacted");
    await writeFile(join(dir, TTF_HASH), "damaged");
    expect(await library.read(TTF_HASH)).toBeNull();
    expect(await library.read("nope")).toBeNull();
  });

  test("a damaged file found when read forgets its family, downloaded again when asked", async () => {
    const dir = tempFolder();
    const server = fontServer();
    const library = await openFontLibrary(dir, server.options);
    await library.add("Redacted");
    await library.settled();
    await writeFile(join(dir, TTF_HASH), "damaged");
    const reopened = await openFontLibrary(dir, server.options);
    let changes = 0;
    reopened.onChange(() => changes++);
    expect(await reopened.read(TTF_HASH)).toBeNull();
    expect(reopened.find("Redacted")).toBeUndefined();
    expect(changes).toBe(1);
    expect(await reopened.add("Redacted")).toMatchObject({ ok: true, downloaded: true });
    expect(await reopened.read(TTF_HASH)).toEqual(TTF);
  });

  test("a cached family with a damaged file is downloaded again when asked", async () => {
    const dir = tempFolder();
    const server = fontServer();
    const library = await openFontLibrary(dir, server.options);
    await library.add("Redacted");
    await writeFile(join(dir, BOLD_HASH), "damaged");
    expect(await library.add("Redacted")).toMatchObject({ ok: true, downloaded: true });
    expect(await library.read(BOLD_HASH)).toEqual(BOLD);
  });

  test("an index that cannot be written: `storage-failed`, the family not kept", async () => {
    const dir = tempFolder();
    const server = fontServer();
    const library = await openFontLibrary(dir, {
      ...server.options,
      ops: {
        open,
        rm,
        stat,
        rename: (from, to) =>
          String(to).endsWith(FONT_INDEX_FILE)
            ? Promise.reject(new Error("disk full"))
            : rename(from, to),
      },
      warn: () => undefined,
    });
    expect(await library.add("Redacted")).toMatchObject({ ok: false, reason: "storage-failed" });
    expect(library.find("Redacted")).toBeUndefined();
    expect((await openFontLibrary(dir, server.options)).families()).toEqual([]);
  });

  test("two instances of the app on one cache keep each other's families", async () => {
    const dir = tempFolder();
    const server = fontServer(bothFamiliesCss);
    const [one, two] = await Promise.all([
      openFontLibrary(dir, server.options),
      openFontLibrary(dir, server.options),
    ]);
    expect(await one.add("Redacted")).toMatchObject({ ok: true });
    expect(await two.add("Redacted Script")).toMatchObject({ ok: true });
    await Promise.all([one.settled(), two.settled()]);
    const reopened = await openFontLibrary(dir, server.options);
    expect(reopened.families().map((family) => family.family)).toEqual([
      "Redacted",
      "Redacted Script",
    ]);
  });

  test("a face failing after others were saved leaves none of their files", async () => {
    const dir = tempFolder();
    const kept = await openFontLibrary(dir, fontServer().options);
    await kept.add("Redacted");
    // Another family's first face has the bytes of a cached one: that file stays.
    const OTHER = TTF.slice();
    OTHER[OTHER.length - 2] = (TTF.at(-2) ?? 0) ^ 0xff;
    const server = fontServer(scriptFaces, { "regular.ttf": TTF, "other.ttf": OTHER });
    const library = await openFontLibrary(dir, server.options);
    expect(await library.add("Redacted Script")).toMatchObject({
      ok: false,
      reason: "download-failed",
    });
    const files = (await readdir(dir)).filter((name) => /^[0-9a-f]{64}$/.test(name));
    expect(files.toSorted()).toEqual([TTF_HASH, BOLD_HASH].toSorted());
  });

  test("a download failing never removes a file another instance cached meanwhile", async () => {
    const dir = tempFolder();
    // Instance A's server answers its second face only once instance B has added the family.
    const held = Promise.withResolvers<number>();
    const secondAsked = Promise.withResolvers<void>();
    const slow = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/css2") return new Response(fontServerCss(url.origin));
        if (url.pathname === "/files/regular.ttf") return new Response(TTF);
        secondAsked.resolve();
        return new Response("busy", { status: await held.promise });
      },
    });
    servers.push(slow);
    const origin = `http://127.0.0.1:${slow.port}`;
    const a = await openFontLibrary(dir, {
      catalog: CATALOG,
      cssUrl: `${origin}/css2`,
      fileOrigins: [origin],
    });
    const b = await openFontLibrary(dir, fontServer().options);
    const failing = a.add("Redacted");
    await secondAsked.promise;
    expect(await b.add("Redacted")).toMatchObject({ ok: true, downloaded: true });
    held.resolve(503);
    expect(await failing).toMatchObject({ ok: false, reason: "download-failed" });
    const reopened = await openFontLibrary(dir, fontServer().options);
    expect(reopened.find("Redacted")?.faces.map((face) => face.hash)).toEqual([
      TTF_HASH,
      BOLD_HASH,
    ]);
  });

  test("a family one instance found damaged and another repaired stays in the index", async () => {
    const dir = tempFolder();
    const server = fontServer(bothFamiliesCss);
    const first = await openFontLibrary(dir, server.options);
    await first.add("Redacted");
    await first.settled();
    const a = await openFontLibrary(dir, { ...server.options, warn: () => undefined });
    await rm(join(dir, BOLD_HASH));
    expect(await a.read(BOLD_HASH)).toBeNull();
    const b = await openFontLibrary(dir, server.options);
    expect(await b.add("Redacted")).toMatchObject({ ok: true, downloaded: true });
    expect(await a.add("Redacted Script")).toMatchObject({ ok: true });
    await a.settled();
    const reopened = await openFontLibrary(dir, server.options);
    expect(reopened.families().map((family) => family.family)).toEqual([
      "Redacted",
      "Redacted Script",
    ]);
  });

  test("opening while another instance repairs the cache adopts the family", async () => {
    const dir = tempFolder();
    const server = fontServer();
    const first = await openFontLibrary(dir, server.options);
    await first.add("Redacted");
    await first.settled();
    const bold = await readFile(join(dir, BOLD_HASH));
    await rm(join(dir, BOLD_HASH));
    // Another instance holds the index's lock: the opening waits for it, then merges.
    const lock = join(dir, `${FONT_INDEX_FILE}.lock`);
    await writeFile(lock, "");
    const opening = openFontLibrary(dir, server.options);
    // Once the opening found the file missing and waits for the lock (it waits up to 5 s).
    await Bun.sleep(200);
    await writeFile(join(dir, BOLD_HASH), bold);
    await rm(lock);
    const opened = await opening;
    expect(opened.find("Redacted")?.faces).toHaveLength(2);
  });

  test("an answer without every face of the catalog: `download-failed`, nothing kept", async () => {
    const dir = tempFolder();
    const server = fontServer(
      (origin) =>
        `@font-face { font-style: normal; font-weight: 400; src: url(${origin}/files/regular.ttf); }`,
    );
    const library = await openFontLibrary(dir, server.options);
    expect(await library.add("Redacted")).toMatchObject({ ok: false, reason: "download-failed" });
    expect(library.families()).toEqual([]);
  });

  test("weights 1 and 1000, on the variable axis only, are neither asked for nor expected", async () => {
    // As Google Fonts answers for Nunito or Sofia Sans: no rule for weight 1 or 1000.
    const server = fontServer(
      (origin) =>
        `@font-face { font-style: normal; font-weight: 400; src: url(${origin}/files/regular.ttf); }` +
        `@font-face { font-style: italic; font-weight: 400; src: url(${origin}/files/regular.ttf); }` +
        `@font-face { font-style: normal; font-weight: 900; src: url(${origin}/files/bold.ttf); }`,
    );
    const library = await openFontLibrary(tempFolder(), {
      ...server.options,
      catalog: parseCatalog("Axis Sans:1,1i,400,400i,900,1000,1000i"),
    });
    expect(await library.add("Axis Sans")).toEqual({
      ok: true,
      family: "Axis Sans",
      faces: [
        { weight: 400, style: "normal" },
        { weight: 400, style: "italic" },
        { weight: 900, style: "normal" },
      ],
      downloaded: true,
    });
    expect(server.requests[0]).toBe("/css2?family=Axis+Sans:ital,wght@0,400;0,900;1,400");
  });

  test("a family with no face but weights 1 and 1000: `download-failed`, nothing asked", async () => {
    const server = fontServer();
    const library = await openFontLibrary(tempFolder(), {
      ...server.options,
      catalog: parseCatalog("Axis Only:1,1000"),
    });
    expect(await library.add("Axis Only")).toMatchObject({ ok: false, reason: "download-failed" });
    expect(server.requests).toEqual([]);
  });

  test("an unknown family fails with the families whose name holds it", async () => {
    const library = await openFontLibrary(tempFolder(), fontServer().options);
    const failed = await library.add("redact");
    expect(failed).toEqual({
      ok: false,
      reason: "unknown-family",
      message:
        "`redact` is not a Google Fonts family. Families with that name in them: `Redacted`, `Redacted Script`.",
    });
    expect(await library.add("Comic Sans")).toMatchObject({ reason: "unknown-family" });
  });

  test("an unreachable server, a file from another origin, or no font: `download-failed`, nothing kept", async () => {
    const unreachable = await openFontLibrary(tempFolder(), {
      catalog: CATALOG,
      cssUrl: "http://127.0.0.1:1/css2",
      fileOrigins: [],
    });
    expect(await unreachable.add("Redacted")).toMatchObject({
      ok: false,
      reason: "download-failed",
    });

    const elsewhere = fontServer(
      () =>
        "@font-face { font-style: normal; font-weight: 400; src: url(https://evil.example/a.ttf); }" +
        "@font-face { font-style: normal; font-weight: 700; src: url(https://evil.example/b.ttf); }",
    );
    const dir = tempFolder();
    const library = await openFontLibrary(dir, elsewhere.options);
    expect(await library.add("Redacted")).toMatchObject({
      ok: false,
      reason: "download-failed",
      message: "The font server sent a file from `https://evil.example`.",
    });

    const html = fontServer(undefined, {
      "regular.ttf": new TextEncoder().encode("<html>no</html>"),
      "bold.ttf": BOLD,
    });
    const other = await openFontLibrary(dir, html.options);
    expect(await other.add("Redacted")).toMatchObject({ ok: false, reason: "download-failed" });
    expect(other.families()).toEqual([]);
    expect((await readdir(dir)).filter((name) => /^[0-9a-f]{64}$/.test(name))).toEqual([]);

    const broken = fontServer(() => "<html>not css</html>");
    const third = await openFontLibrary(tempFolder(), broken.options);
    expect(await third.add("Redacted")).toMatchObject({ ok: false, reason: "download-failed" });
  });
});
