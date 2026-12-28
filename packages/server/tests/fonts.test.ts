import { afterEach, describe, expect, test } from "bun:test";
import { createDocument, parseMainMessage } from "@opendesign/core";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AddedFamily, type FontFailure, missingFontDiagnostics } from "@opendesign/mcp";
import { type CachedFamily, fontStylesheet } from "../src/font-cache.ts";
import { type FontLibrary, openFontLibrary, parseCatalog } from "../src/font-library.ts";
import { GOOGLE_FONTS_CATALOG } from "../src/google-fonts-catalog.ts";
import {
  BACKGROUND_DOWNLOADS,
  cachedFaces,
  createFontService,
  createInstalledFonts,
  fontFamilies,
  installedFamilies,
} from "../src/fonts.ts";

const TTF = new Uint8Array(
  readFileSync(join(import.meta.dir, "fixtures/fonts/Redacted-Regular.ttf")),
);
const HASH = createHash("sha256").update(TTF).digest("hex");

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  // In order: the cache settles before its server stops and its folder goes.
  await cleanup
    .splice(0)
    .reduce<Promise<unknown>>((done, each) => done.then(each), Promise.resolve());
});

/** A cache holding the family `Redacted`, downloaded from a local stand-in for Google Fonts. */
async function library(): Promise<FontLibrary> {
  const folder = mkdtempSync(join(tmpdir(), "opendesign-fonts-"));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/css2") {
        return new Response(
          `@font-face { font-family: 'Redacted'; font-style: normal; font-weight: 400; ` +
            `src: url(${url.origin}/a.ttf) format('truetype'); }`,
        );
      }
      return new Response(TTF);
    },
  });
  cleanup.push(
    () => server.stop(true),
    () => rm(folder, { recursive: true, force: true }),
  );
  const origin = `http://127.0.0.1:${server.port}`;
  const opened = await openFontLibrary(folder, {
    catalog: parseCatalog("Redacted:400\nLora:400"),
    cssUrl: `${origin}/css2`,
    fileOrigins: [origin],
  });
  expect(await opened.add("Redacted")).toMatchObject({ ok: true });
  cleanup.unshift(() => opened.settled());
  return opened;
}

describe("the font service", () => {
  test("lists installed families grouped, with weights from their style names, and the cache", async () => {
    const installed = createInstalledFonts();
    installed.set({
      ok: true,
      faces: [
        { family: "DejaVu Sans", style: "Bold" },
        { family: "Arial", style: "Regular" },
        { family: "DejaVu Sans", style: "Book" },
        { family: "dejavu sans", style: "Bold" },
      ],
    });
    const service = createFontService(await library(), installed);
    expect(await service.list()).toEqual({
      installed: [
        { family: "Arial", faces: [{ weight: 400, style: "normal" }] },
        {
          family: "DejaVu Sans",
          faces: [
            { weight: 400, style: "normal" },
            { weight: 700, style: "normal" },
          ],
        },
      ],
      cached: [{ family: "Redacted", faces: [{ weight: 400, style: "normal" }] }],
    });
    expect(await service.missing(["ARIAL", "redacted", "Lora", "Nope"])).toEqual(["Lora", "Nope"]);
  });

  test("installed fonts Chrome refused, or never sent: `null` with why, only the cache counts", async () => {
    const refused = createInstalledFonts();
    refused.set({ ok: false, message: "SecurityError" });
    const cache = await library();
    expect(await createFontService(cache, refused).list()).toMatchObject({
      installed: null,
      installedError: "SecurityError",
    });
    const never = createInstalledFonts();
    expect(await never.get(10)).toBeNull();
    const service = createFontService(cache, { set: never.set, get: () => never.get(10) });
    expect(await service.list()).toMatchObject({
      installed: null,
      installedError: "The window did not list the installed fonts in time.",
    });
    expect(await service.missing(["Arial", "Redacted"])).toEqual(["Arial"]);
  });

  test("a list sent while a check waits ends the wait", async () => {
    const installed = createInstalledFonts();
    const waiting = installed.get(5000);
    installed.set({ ok: true, faces: [] });
    expect(await waiting).toEqual({ ok: true, faces: [] });
  });

  test("groups by family as CSS matches them", () => {
    expect(
      installedFamilies({
        ok: true,
        faces: [
          { family: "B", style: "Italic" },
          { family: "a", style: "Black Italic" },
        ],
      }),
    ).toEqual([
      { family: "B", faces: [{ weight: 400, style: "italic" }] },
      { family: "a", faces: [{ weight: 900, style: "italic" }] },
    ]);
  });
});

/**
 * A cache on `catalog` whose downloads the test ends: `finish(family, ok)` ends the download of
 * `family` (caching it when `ok`). `asked` lists each download started.
 */
function fakeLibrary(catalog: string) {
  const parsed = parseCatalog(catalog);
  const cached = new Map<string, CachedFamily>();
  const asked: string[] = [];
  const running = new Map<string, (ok: boolean) => void>();
  const fake: FontLibrary = {
    folder: "",
    catalog: parsed,
    families: () => [...cached.values()],
    find: (family) => cached.get(family.toLowerCase()),
    get: () => undefined,
    read: async () => null,
    add(name) {
      const entry = parsed.get(name.toLowerCase());
      if (entry === undefined) {
        return Promise.resolve<FontFailure>({ ok: false, reason: "unknown-family", message: "" });
      }
      asked.push(entry.family);
      return new Promise<AddedFamily | FontFailure>((resolve) => {
        running.set(entry.family, (ok) => {
          running.delete(entry.family);
          if (!ok) {
            resolve({ ok: false, reason: "download-failed", message: "offline" });
            return;
          }
          cached.set(entry.family.toLowerCase(), { family: entry.family, faces: [] });
          resolve({ ok: true, family: entry.family, faces: entry.faces, downloaded: true });
        });
      });
    },
    onChange() {},
    settled: async () => {},
  };
  const finish = async (family: string, ok = true) => {
    const end = running.get(family);
    if (end === undefined) throw new Error(`${family} is not downloading`);
    end(ok);
    // The service's own continuations run before the test goes on.
    await Bun.sleep(0);
  };
  return { library: fake, asked, running, finish };
}

/** Installed fonts listing `families`, one regular face each. */
function installedOf(...families: string[]) {
  const installed = createInstalledFonts();
  installed.set({ ok: true, faces: families.map((family) => ({ family, style: "Regular" })) });
  return installed;
}

describe("background downloads", () => {
  const CATALOG = "Inter:400\nLora:400\nArial:400\nRedacted:400\nNunito:400\nRoboto:400";

  test("downloads the catalog's families neither installed nor cached, a few at a time", async () => {
    const fake = fakeLibrary(CATALOG);
    const service = createFontService(fake.library, installedOf("Arial"));
    expect(await service.fetch(["Inter", "arial", "Nope"])).toEqual(["Inter"]);
    expect(await service.fetch(["inter", "Lora", "Redacted", "Nunito", "Roboto"])).toEqual([
      "inter",
      "Lora",
      "Redacted",
      "Nunito",
      "Roboto",
    ]);
    // Once each, `BACKGROUND_DOWNLOADS` at a time: the others wait their turn.
    expect(BACKGROUND_DOWNLOADS).toBe(3);
    expect(fake.asked).toEqual(["Inter", "Lora", "Redacted"]);
    await fake.finish("Lora");
    expect(fake.asked).toEqual(["Inter", "Lora", "Redacted", "Nunito"]);
    // Cached now: nothing more to download.
    expect(await service.fetch(["Lora"])).toEqual([]);
    for (const family of ["Inter", "Redacted", "Nunito", "Roboto"]) {
      // oxlint-disable-next-line no-await-in-loop -- one download after the other
      await fake.finish(family);
    }
    expect(fake.asked).toEqual(["Inter", "Lora", "Redacted", "Nunito", "Roboto"]);
  });

  test("a family whose download failed is not downloaded again in the background for a while", async () => {
    const fake = fakeLibrary(CATALOG);
    let now = 1000;
    const service = createFontService(fake.library, installedOf(), {
      retryAfterMs: 60_000,
      now: () => now,
    });
    expect(await service.fetch(["Inter"])).toEqual(["Inter"]);
    await fake.finish("Inter", false);
    expect(await service.fetch(["Inter"])).toEqual([]);
    now += 60_000;
    expect(await service.fetch(["Inter"])).toEqual(["Inter"]);
    await fake.finish("Inter", false);
    expect(await service.fetch(["Inter"])).toEqual([]);
    // Asked for by name, it is downloaded at once, and a success ends the wait.
    const added = service.addGoogleFamily("Inter");
    await fake.finish("Inter");
    expect(await added).toMatchObject({ ok: true });
    expect(fake.asked).toEqual(["Inter", "Inter", "Inter"]);
  });

  test("a capture waits for the downloads of its families, within a bound", async () => {
    const fake = fakeLibrary(CATALOG);
    const service = createFontService(fake.library, installedOf(), { waitMs: 50 });
    await service.fetch(["Inter", "Lora"]);
    expect(await service.awaitDownloads(["Arial", "Nope"])).toEqual([]);
    const waiting = service.awaitDownloads(["inter"]);
    await fake.finish("Inter");
    expect(await waiting).toEqual([]);
    const started = performance.now();
    expect(await service.awaitDownloads(["Lora", "Inter"])).toEqual(["Lora"]);
    expect(performance.now() - started).toBeGreaterThanOrEqual(40);
    await fake.finish("Lora");
  });

  test("a capture waits for a download asked for while the installed fonts are not listed yet", async () => {
    const fake = fakeLibrary(CATALOG);
    const installed = createInstalledFonts();
    const service = createFontService(fake.library, installed, { waitMs: 5000 });
    // The window has not listed the installed fonts yet: the download cannot start before.
    const fetching = service.fetch(["Inter"]);
    let waited = false;
    const waiting = service.awaitDownloads(["Inter"]).then((late) => {
      waited = true;
      return late;
    });
    await Bun.sleep(10);
    expect(waited).toBe(false);
    installed.set({ ok: true, faces: [] });
    expect(await fetching).toEqual(["Inter"]);
    expect(waited).toBe(false);
    await fake.finish("Inter");
    expect(await waiting).toEqual([]);
  });

  test("a capture waits for a family asked for by name too", async () => {
    const fake = fakeLibrary(CATALOG);
    const service = createFontService(fake.library, installedOf(), { waitMs: 5000 });
    const added = service.addGoogleFamily("Lora");
    let waited = false;
    const waiting = service.awaitDownloads(["lora"]).then((late) => {
      waited = true;
      return late;
    });
    await Bun.sleep(10);
    expect(waited).toBe(false);
    // Named meanwhile in a style: the same download, not a second one.
    expect(await service.fetch(["Lora"])).toEqual(["Lora"]);
    await fake.finish("Lora");
    expect(await waiting).toEqual([]);
    expect(await added).toMatchObject({ ok: true });
    expect(fake.asked).toEqual(["Lora"]);
  });

  test("a family cached between the check and the download is no diagnostic", async () => {
    const fake = fakeLibrary(CATALOG);
    const service = createFontService(fake.library, installedOf());
    // The window named it first: its download is running when the write checks it.
    await service.fetch(["Inter"]);
    const doc = createDocument();
    let checks = 0;
    const diagnostics = await missingFontDiagnostics(doc, [{ value: "Inter", nodeId: "1-a" }], {
      ...service,
      async missing(families) {
        const missing = await service.missing(families);
        // The download ends right after the first check found the family missing.
        if (checks++ === 0) await fake.finish("Inter");
        return missing;
      },
    });
    expect(diagnostics).toEqual([]);
  });

  test("the catalog lists the families a query names, their served faces, and if cached", async () => {
    const fake = fakeLibrary("Noto Sans:100,400,400i,1000\nSans:400\nOpen Sans:300\nLora:400");
    const service = createFontService(fake.library, installedOf());
    void service.addGoogleFamily("Sans");
    await fake.finish("Sans");
    expect(service.catalog("SANS")).toEqual({
      families: [
        { family: "Sans", faces: [{ weight: 400, style: "normal" }], cached: true },
        {
          family: "Noto Sans",
          faces: [
            { weight: 100, style: "normal" },
            { weight: 400, style: "normal" },
            { weight: 400, style: "italic" },
          ],
          cached: false,
        },
        { family: "Open Sans", faces: [{ weight: 300, style: "normal" }], cached: false },
      ],
      total: 3,
    });
  });
});

describe("serving the cache", () => {
  test("the canvas's faces and the render window's stylesheet name each face by its hash", async () => {
    const cache = await library();
    expect(cachedFaces(cache.families())).toEqual([
      { family: "Redacted", weight: 400, style: "normal", src: `font://${HASH}` },
    ]);
    expect(fontStylesheet(cache.families())).toBe(
      `@font-face { font-family: "Redacted"; font-style: normal; font-weight: 400; ` +
        `src: url("/fonts/${HASH}"); }\n`,
    );
    expect(fontStylesheet([])).toBe("");
  });
});

describe("the font picker's list", () => {
  const catalog = parseCatalog("Inter:400,700i,700\nNunito:400,1000");

  test("the installed families, and the catalog with the faces a download brings", async () => {
    const installed = createInstalledFonts();
    installed.set({
      ok: true,
      faces: [
        { family: "Zed", style: "Bold" },
        { family: "Arial", style: "Regular" },
        { family: "Zed", style: "Regular" },
      ],
    });
    const families = await fontFamilies({ catalog }, installed);
    expect(families.installedError).toBeNull();
    expect(families.installed.map((one) => [one.family, one.faces.length])).toEqual([
      ["Arial", 1],
      ["Zed", 2],
    ]);
    expect(families.google).toEqual([
      {
        family: "Inter",
        faces: [
          { weight: 400, style: "normal" },
          { weight: 700, style: "normal" },
          { weight: 700, style: "italic" },
        ],
      },
      // Weight 1000 exists only on a variable axis: the CSS API serves no file for it.
      { family: "Nunito", faces: [{ weight: 400, style: "normal" }] },
    ]);
  });

  test("installed fonts Chrome refused to list: why, and the catalog still", async () => {
    const installed = createInstalledFonts();
    installed.set({ ok: false, message: "SecurityError" });
    const families = await fontFamilies({ catalog }, installed);
    expect(families.installed).toEqual([]);
    expect(families.installedError).toBe("SecurityError");
    expect(families.google).toHaveLength(2);
  });

  test("the whole list of the shipped catalog crosses the bridge", async () => {
    const installed = createInstalledFonts();
    installed.set({ ok: true, faces: [] });
    const families = await fontFamilies({ catalog: parseCatalog(GOOGLE_FONTS_CATALOG) }, installed);
    expect(families.google.length).toBeGreaterThan(1000);
    expect(parseMainMessage({ type: "font-families", families }).ok).toBe(true);
  });
});
