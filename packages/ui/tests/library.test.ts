import { describe, expect, test } from "bun:test";
import { type LibraryReport, libraryImagePath, type RendererMessage } from "@opendesign/core";
import { LOST_RECORD_WARNING, OUT_OF_SIGHT_WARNING } from "../src/library.tsx";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

const USED = "a".repeat(64);
const UNUSED = "b".repeat(64);
const ORPHAN = "c".repeat(64);
const image = (hash: string, usedBy: string[], inWindow = false) => ({
  hash,
  type: "image/png" as const,
  bytes: 2048,
  width: 40,
  height: 30,
  added: "2026-12-14T10:00:00.000Z",
  usedBy,
  inWindow,
});
/** One image the open document uses, one used by none, one used only by a vanished file. */
const REPORT: LibraryReport = {
  known: true,
  images: [
    image(USED, ["/designs/open.opendesign"], true),
    image(UNUSED, []),
    image(ORPHAN, ["/designs/gone.opendesign"]),
  ],
  files: [
    { path: "/designs/gone.opendesign", vanished: true },
    { path: "/designs/open.opendesign", vanished: false },
  ],
  unused: [UNUSED, ORPHAN],
};

function library() {
  const e = editorOn();
  const root = () => e.container.querySelector<HTMLElement>(".od-library");
  const button = (label: string) =>
    [...e.container.querySelectorAll<HTMLButtonElement>(".od-library button")].find(
      (candidate) => candidate.textContent === label,
    );
  const sentOf = <T extends RendererMessage["type"]>(type: T) =>
    e.sent.filter(
      (message): message is Extract<RendererMessage, { type: T }> => message.type === type,
    );
  const report = async (value: LibraryReport, message: string | null = null) => {
    e.deliver({ type: "library", report: value, message });
    await settle();
  };
  const availability = () => sentOf("availability").at(-1)?.available ?? [];
  return { ...e, root, button, sentOf, report, availability };
}

describe("the Library screen", () => {
  test("shows over the document, asks for its report, then lists the images and their use", async () => {
    const l = library();
    l.menu("image-library");
    await settle();
    expect(l.sentOf("library-read")).toHaveLength(1);
    expect(l.root()?.textContent).toContain("Reading the library…");
    await l.report(REPORT);
    const text = l.root()?.textContent ?? "";
    expect(text).toContain("3 images, 6.0 KB · 2 unused");
    expect(text).toContain(OUT_OF_SIGHT_WARNING);
    expect(text).toContain("Used by the open document, open.opendesign");
    expect(text).toContain("Used by gone.opendesign (missing)");
    expect(text).toContain("Used by no known file");
    const thumbs = [...l.container.querySelectorAll<HTMLImageElement>(".od-library-thumb")];
    expect(thumbs.map((thumb) => thumb.getAttribute("src"))).toEqual([
      libraryImagePath(USED),
      libraryImagePath(UNUSED),
      libraryImagePath(ORPHAN),
    ]);
    // The document is still open behind it.
    expect(l.container.querySelector(".od-document")?.hasAttribute("hidden")).toBe(false);
  });

  test("Delete unused lists what will go, the vanished files included, and sends only that once confirmed", async () => {
    const l = library();
    l.menu("delete-unused-images");
    await settle();
    await l.report(REPORT);
    const confirm = l.container.querySelector(".od-library-confirm")?.textContent ?? "";
    expect(confirm).toContain("These 2 images (4.0 KB) will be deleted:");
    expect(confirm).toContain(UNUSED.slice(0, 12));
    expect(confirm).toContain(
      `${ORPHAN.slice(0, 12)} · 40×30 · 2.0 KB · only used by missing files`,
    );
    expect(confirm).not.toContain(USED.slice(0, 12));
    expect(confirm).toContain("/designs/gone.opendesign");
    l.button("Delete 2 images")?.click();
    await settle();
    expect(l.sentOf("library-delete")).toEqual([
      { type: "library-delete", hashes: [UNUSED, ORPHAN], forget: ["/designs/gone.opendesign"] },
    ]);
    // The outcome: back to the list, with what was done.
    await l.report(
      { ...REPORT, images: [REPORT.images[0]!], files: [], unused: [] },
      "Deleted 2 images.",
    );
    expect(l.container.querySelector(".od-library-confirm")).toBe(null);
    expect(l.container.querySelector(".od-library-message")?.textContent).toBe("Deleted 2 images.");
  });

  test("Cancel sends nothing", async () => {
    const l = library();
    l.menu("delete-unused-images");
    await l.report(REPORT);
    l.button("Cancel")?.click();
    await settle();
    expect(l.container.querySelector(".od-library-confirm")).toBe(null);
    expect(l.sentOf("library-delete")).toEqual([]);
  });

  test("with the usage record lost, it says so and Delete unused cannot be confirmed", async () => {
    const l = library();
    l.menu("image-library");
    await l.report({ ...REPORT, known: false, unused: [] });
    expect(l.root()?.textContent).toContain(LOST_RECORD_WARNING);
    expect(l.container.querySelector(".od-library-summary")?.textContent).toBe("3 images, 6.0 KB");
    expect(l.button("Delete unused…")?.disabled).toBe(true);
    expect(l.button("Empty all…")?.disabled).toBe(false);
  });

  test("Empty all says what the designs will miss, and sends every image once confirmed", async () => {
    const l = library();
    l.menu("empty-image-library");
    await l.report(REPORT);
    const confirm = l.container.querySelector(".od-library-confirm")?.textContent ?? "";
    expect(confirm).toContain("Every image will be deleted: 3 images, 6.0 KB.");
    expect(confirm).toContain("2 images are used, 1 by the open document");
    l.button("Delete all 3 images")?.click();
    await settle();
    expect(l.sentOf("library-empty")).toEqual([
      { type: "library-empty", hashes: [USED, UNUSED, ORPHAN] },
    ]);
  });

  test("the canvas behind gets no key and runs no action; Escape closes the screen", async () => {
    const l = library();
    l.menu("select-all");
    const nodes = Object.keys(
      (l.ask({ kind: "read" }) as { document: { nodes: object } }).document.nodes,
    );
    l.menu("image-library");
    await l.report(REPORT);
    await settle();
    expect(l.availability()).not.toContain("delete");
    expect(l.availability()).not.toContain("zoom-in");
    expect(l.availability()).toContain("export-bundle");
    // Delete, at the window and in the screen: nothing is deleted.
    l.key("Delete");
    l.root()?.dispatchEvent(
      new l.window.KeyboardEvent("keydown", {
        key: "Delete",
        bubbles: true,
        cancelable: true,
      }) as never,
    );
    l.menu("delete");
    const after = Object.keys(
      (l.ask({ kind: "read" }) as { document: { nodes: object } }).document.nodes,
    );
    expect(after).toEqual(nodes);

    l.key("Escape");
    await settle();
    expect(l.root()).toBe(null);
    expect(l.availability()).toContain("delete");
  });

  test("a report that arrives once the screen is closed is dropped; opening a design closes the screen", async () => {
    const l = library();
    l.menu("image-library");
    await settle();
    l.button("Close")?.click();
    await l.report(REPORT);
    expect(l.root()).toBe(null);
    l.menu("image-library");
    await l.report(REPORT);
    l.unload();
    await settle();
    // Closing the document leaves it; opening one shows that design.
    expect(l.root()).not.toBe(null);
    l.load();
    await settle();
    expect(l.root()).toBe(null);
  });
});

describe("review of #159", () => {
  test("a confirmation is never offered when there is nothing to confirm or the record is lost", async () => {
    const l = library();
    l.menu("delete-unused-images");
    await l.report({ ...REPORT, known: false, unused: [] });
    expect(l.container.querySelector(".od-library-confirm")).toBe(null);
    expect(l.container.querySelector('[data-variant="danger"]')).toBe(null);

    l.menu("delete-unused-images");
    await l.report({ ...REPORT, images: [REPORT.images[0]!], files: [], unused: [] });
    expect(l.container.querySelector('[data-variant="danger"]')).toBe(null);
    expect(l.root()?.textContent).toContain("Nothing to delete");

    // With images, the confirmation's button is the one these look for.
    l.menu("empty-image-library");
    await l.report(REPORT);
    expect(l.container.querySelector('[data-variant="danger"]')?.textContent).toBe(
      "Delete all 3 images",
    );

    l.menu("empty-image-library");
    await l.report({ known: true, images: [], files: [], unused: [] });
    expect(l.container.querySelector('[data-variant="danger"]')).toBe(null);
    expect(l.root()?.textContent).toContain("The library holds no image.");
  });

  test("a confirmation sends once: its button is off until the outcome arrives", async () => {
    const l = library();
    l.menu("empty-image-library");
    await l.report(REPORT);
    l.button("Delete all 3 images")?.click();
    await settle();
    l.button("Delete all 3 images")?.click();
    await settle();
    expect(l.sentOf("library-empty")).toHaveLength(1);
    // A plain report (a read) does not end the wait; the outcome does.
    await l.report(REPORT);
    expect(l.sentOf("library-empty")).toHaveLength(1);
    await l.report({ ...REPORT, images: [], unused: [] }, "Deleted 3 images.");
    expect(l.root()?.textContent).toContain("Deleted 3 images.");
  });

  test("the status, the notice and the palette stay above the screen", async () => {
    const l = library();
    l.menu("image-library");
    await l.report(REPORT);
    const area = l.container.querySelector(".od-library-area")!;
    const status = l.container.querySelector(".od-status")!;
    const notice = l.container.querySelector(".od-notice")!;
    // The screen covers the stage below the banners, not the banners.
    expect(area.parentElement?.classList.contains("od-stage")).toBe(true);
    expect(area.parentElement?.contains(status)).toBe(false);
    expect(area.parentElement?.contains(notice)).toBe(false);
    // Its stacking order is below the palette's.
    const css = await Bun.file(new URL("../src/renderer.css", import.meta.url)).text();
    const zIndex = (selector: string) =>
      Number(
        new RegExp(`\\n${selector.replace(".", "\\.")} \\{[^}]*z-index: (\\d+)`).exec(css)?.[1],
      );
    expect(zIndex(".od-library-area")).toBeLessThan(zIndex(".od-palette-backdrop"));
  });
});
