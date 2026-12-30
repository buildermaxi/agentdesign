import { describe, expect, test } from "bun:test";
import { type Document, MAX_IMAGE_BYTES, type MainMessage } from "@opendesign/core";
import { INSERT_WAIT_MS } from "../src/insert.ts";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

type Editor = ReturnType<typeof editorOn>;

const ASSET = `asset://${"a".repeat(64)}`;
const OTHER = `asset://${"b".repeat(64)}`;
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const png = (name = "a.png", type = "image/png") => new File([PNG_BYTES], name, { type });

const documentOf = (e: Editor) => (e.ask({ kind: "read" }) as { document: Document }).document;
const added = (e: Editor, before: Document) => {
  const after = documentOf(e);
  return Object.keys(after.nodes)
    .filter((id) => !Object.hasOwn(before.nodes, id))
    .map((id) => Object.assign({ id, relation: after.relations[id]! }, after.nodes[id]!));
};
const message = (e: Editor) => {
  const title = e.container.querySelector(".od-message-box-title");
  if (title === null) return null;
  const lines = e.container.querySelectorAll(".od-message-box-lines li");
  return { title: title.textContent, lines: Array.from(lines, (line) => line.textContent) };
};

/** Dispatches a drag event with `files` on the canvas; true when the canvas took it. */
function dragFiles(e: Editor, type: string, at: [number, number], files: File[]): boolean {
  const event = new e.window.MouseEvent(type, {
    clientX: at[0],
    clientY: at[1],
    bubbles: true,
    cancelable: true,
  });
  const dataTransfer = { files, types: ["Files"], dropEffect: "none" };
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  e.container.querySelector(".od-viewport")!.dispatchEvent(event as unknown as Event);
  return event.defaultPrevented;
}

async function drop(e: Editor, at: [number, number], ...files: File[]) {
  expect(dragFiles(e, "dragover", at, files)).toBe(true);
  expect(dragFiles(e, "drop", at, files)).toBe(true);
  await settle();
}

async function paste(e: Editor, data: Record<string, string>, files: File[] = []) {
  const event = new e.window.Event("paste", { bubbles: true, cancelable: true });
  const clipboardData = { getData: (type: string) => data[type] ?? "", files };
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  (e.window.document.activeElement ?? e.window.document.body).dispatchEvent(event);
  await settle();
  return event.defaultPrevented;
}

type Asked = Extract<
  Editor["sent"][number],
  { type: "add-image" | "choose-image" | "resolve-images" }
>;
const asked = (e: Editor) =>
  e.sent.filter(
    (one): one is Asked =>
      one.type === "add-image" || one.type === "choose-image" || one.type === "resolve-images",
  );

type Chosen = Extract<MainMessage, { type: "image-chosen" }>["result"];
/** Answers the images asked for that were not yet, in order, with `results`. */
async function answer(e: Editor, ...results: Chosen[]) {
  const waiting = asked(e).slice(-results.length);
  for (const [i, result] of results.entries()) {
    e.deliver({ type: "image-chosen", id: waiting[i]!.id, result });
  }
  await settle();
}
const image = (src: string, width: number, height: number): Chosen => ({
  ok: true,
  src,
  width,
  height,
});

describe("image files dropped on the canvas", () => {
  test("a PNG on empty canvas is one Image artboard at its natural size where it was dropped", async () => {
    const e = editorOn();
    const before = documentOf(e);
    await drop(e, [130, 150], png());
    expect(asked(e)).toMatchObject([{ type: "add-image", bytes: PNG_BYTES }]);
    expect(added(e, before)).toEqual([]);
    const saves = e.saves();
    await answer(e, image(ASSET, 640, 480));
    const nodes = added(e, before);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      type: "Image",
      src: ASSET,
      styles: { width: "640px", height: "480px" },
      relation: { position: { x: 130, y: 150 } },
    });
    expect(e.selected()).toEqual([nodes[0]!.id]);
    expect(e.saves()).toBe(saves + 1);
    expect(message(e)).toBeNull();
    e.ask({ kind: "undo" });
    expect(added(e, before)).toEqual([]);
  });

  test("in an artboard, it goes in the frame under it, no wider than the artboard's inside", async () => {
    const sides = { top: 0, right: 10, bottom: 0, left: 10 };
    const none = { top: 0, right: 0, bottom: 0, left: 0 };
    const e = editorOn(
      {},
      {
        metrics: {
          A: {
            box: {
              padding: sides,
              border: none,
              boxSizing: "border-box",
              min: { width: 0, height: 0 },
              max: { width: Infinity, height: Infinity },
            },
          },
        },
      },
    );
    const before = documentOf(e);
    await drop(e, [40, 50], png());
    await answer(e, image(ASSET, 320, 160));
    expect(added(e, before)[0]).toMatchObject({
      relation: { parent: e.ids.Card },
      styles: { width: "80px", height: "40px" },
    });
    expect(e.childNames("Card")[0]).toBe("Inner");
  });

  test("several files are one history entry, side by side; what is refused says why", async () => {
    const e = editorOn();
    const before = documentOf(e);
    const text = new File(["a"], "notes.txt", { type: "text/plain" });
    const svg = new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" });
    await drop(e, [130, 150], png("a.png"), text, svg, png("b.png"));
    // The main process is asked only about what may be an image.
    expect(asked(e)).toHaveLength(2);
    const saves = e.saves();
    await answer(e, image(ASSET, 40, 30), image(OTHER, 10, 10));
    expect(added(e, before)).toMatchObject([
      { src: ASSET, relation: { position: { x: 130, y: 150 } } },
      { src: OTHER, relation: { position: { x: 250, y: 150 } } },
    ]);
    expect(e.saves()).toBe(saves + 1);
    const shown = message(e)!;
    expect(shown.title).toBe("2 of 4 files were not added");
    expect(shown.lines[0]).toContain("“notes.txt”: not an image");
    expect(shown.lines[1]).toContain("“icon.svg”");
  });

  test("a file that is no image is refused with a message, and nothing changes", async () => {
    const e = editorOn();
    const saves = e.saves();
    await drop(e, [40, 50], png("fake.png"));
    await answer(e, { ok: false, reason: "failed", message: "Not an image of a supported type." });
    expect(message(e)).toEqual({
      title: "The image was not added",
      lines: ["“fake.png”: Not an image of a supported type."],
    });
    expect(e.saves()).toBe(saves);
    e.container.querySelector<HTMLElement>('.od-message-box [aria-label="Close"]')!.click();
    await settle();
    expect(message(e)).toBeNull();
  });

  test("the content says what a file is, not its name or its type", async () => {
    const e = editorOn();
    await drop(e, [40, 50], png("download.bin", "application/octet-stream"), png("photo.svg"));
    expect(asked(e)).toMatchObject([{ bytes: PNG_BYTES }, { bytes: PNG_BYTES }]);
    await answer(e, image(ASSET, 10, 10), image(OTHER, 10, 10));
    expect(message(e)).toBeNull();
    await drop(e, [40, 50], new File(["hello"], "fake.png", { type: "image/png" }));
    expect(message(e)!.lines[0]).toContain("“fake.png”: not an image");
    await drop(e, [40, 50], new File(["<svg></svg>"], "drawing", { type: "" }));
    expect(message(e)!.lines[0]).toContain("“drawing”: an SVG is not");
    expect(asked(e)).toHaveLength(2);
  });

  test("a place that nothing can be put in counts every file", async () => {
    const e = editorOn();
    await drop(e, [40, 50], png("a.png"), png("b.png"), png("c.png"));
    e.run("deleteNodes", { nodeIds: [e.ids.Card] });
    await answer(e, image(ASSET, 9, 9), image(OTHER, 9, 9), {
      ok: false,
      reason: "failed",
      message: "Disk full.",
    });
    expect(message(e)!.title).toBe("3 of 3 files were not added");
    expect(message(e)!.lines).toHaveLength(2);
  });

  test.each([
    ["Card", { locked: true }, "locked"],
    ["A", { hidden: true }, "hidden"],
  ] as const)(
    "%s, set to %o while the image was added, does not get it",
    async (name, props, why) => {
      const e = editorOn();
      const before = documentOf(e);
      await drop(e, [40, 50], png());
      e.run("setNodeProps", { nodeIds: [(e.ids as Record<string, string>)[name]!], ...props });
      const saves = e.saves();
      await answer(e, image(ASSET, 10, 10));
      expect(added(e, before)).toEqual([]);
      expect(e.saves()).toBe(saves);
      expect(message(e)).toMatchObject({ title: "The image was not added" });
      expect(message(e)!.lines[0]).toContain(why);
    },
  );

  test("a file too large is never read", async () => {
    const e = editorOn();
    const file = png("huge.png");
    Object.defineProperty(file, "size", { value: MAX_IMAGE_BYTES + 1 });
    await drop(e, [40, 50], file);
    expect(asked(e)).toEqual([]);
    expect(message(e)!.lines[0]).toContain("100 MB");
  });

  test("says that it waits, and gives up an image whose frame is gone", async () => {
    const e = editorOn();
    const before = documentOf(e);
    await drop(e, [40, 50], png());
    e.advance(INSERT_WAIT_MS);
    await settle();
    expect(message(e)?.title).toBe("Adding images…");
    e.run("deleteNodes", { nodeIds: [e.ids.Card] });
    await answer(e, image(ASSET, 10, 10));
    expect(added(e, before)).toEqual([]);
    expect(message(e)?.lines[0]).toContain("no longer in the document");
  });

  test("an image ready during a drag is its own entry, and leaves the selection alone", async () => {
    const e = editorOn();
    const before = documentOf(e);
    await drop(e, [130, 150], png());
    e.click(250, 50);
    e.pointer("pointerdown", 250, 50);
    e.pointer("pointermove", 260, 70);
    await answer(e, image(ASSET, 10, 10));
    expect(e.selected()).toEqual(["D"]);
    e.pointer("pointermove", 270, 90);
    e.pointer("pointerup", 270, 90);
    expect(added(e, before)).toHaveLength(1);
    // It was at 180, 0.
    expect(e.node("D").relation.position).toEqual({ x: 200, y: 40 });
  });
});

describe("a paste on the canvas", () => {
  test("a PNG is one Image, in the selected frame, after it once it is selected itself", async () => {
    const e = editorOn();
    e.click(15, 15, { ctrlKey: true });
    expect(e.selected()).toEqual(["Card"]);
    const before = documentOf(e);
    expect(await paste(e, {}, [png("image.png")])).toBe(true);
    await answer(e, image(ASSET, 20, 10));
    const [first] = added(e, before);
    expect(first).toMatchObject({ type: "Image", src: ASSET, relation: { parent: e.ids.Card } });
    expect(e.childNames("Card")).toEqual(["Inner", first!.id]);
    await paste(e, {}, [png("image.png")]);
    await answer(e, image(OTHER, 20, 10));
    expect(e.childNames("Card")).toEqual(["Inner", first!.id, e.selected()[0]!]);
  });

  test("with nothing selected, it is placed right of the artboards", async () => {
    const e = editorOn();
    const before = documentOf(e);
    await paste(e, {}, [png()]);
    await answer(e, image(ASSET, 20, 10));
    expect(added(e, before)[0]!.relation.position!.x).toBeGreaterThan(200);
  });

  test("SVG markup is an Svg node, sanitized as `set_svg` does", async () => {
    const e = editorOn();
    e.click(15, 15, { ctrlKey: true });
    const before = documentOf(e);
    const svg =
      '<?xml version="1.0"?><svg viewBox="0 0 4 4"><script>x</script><path d="M0 0h4"/></svg>';
    await paste(e, { "text/plain": svg });
    const nodes = added(e, before);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ type: "Svg", relation: { parent: e.ids.Card } });
    expect(JSON.stringify(nodes[0])).not.toContain("script");
    expect(message(e)!.lines.join()).toContain("script");
  });

  test("HTML with an unsupported property inserts the rest and shows the diagnostic", async () => {
    const e = editorOn();
    e.click(15, 15, { ctrlKey: true });
    const before = documentOf(e);
    const saves = e.saves();
    const html =
      '<meta charset="utf-8"><div style="color: red; float: left">a</div>' +
      '<p style="float: left">b</p><p style="float: left">c</p>';
    await paste(e, { "text/html": html });
    const nodes = added(e, before);
    expect(nodes.map((node) => node.type)).toEqual(["Text", "Text", "Text"]);
    expect(nodes[0]!.styles.color).toBeDefined();
    expect(e.selected()).toEqual(nodes.map(({ id }) => id));
    expect(e.saves()).toBe(saves + 1);
    const shown = message(e)!;
    expect(shown.title).toBe("Pasted with changes");
    expect(shown.lines.join("\n")).toContain("float");
    // Said once, however often it came.
    expect(shown.lines).toHaveLength(1);
    expect(shown.lines[0]).toContain("(3 times)");
  });

  test("the images of pasted HTML go to the library; one that fails has its own line", async () => {
    const e = editorOn();
    e.click(15, 15, { ctrlKey: true });
    const before = documentOf(e);
    const html =
      '<div><img src="https://a.test/a.png"><img src="https://a.test/b.png"></div>' +
      '<div style="background-image: url(https://a.test/b.png)"></div>';
    await paste(e, { "text/html": `${html}<p>x</p>` });
    expect(added(e, before)).toEqual([]);
    const [request] = asked(e);
    expect(request).toMatchObject({
      type: "resolve-images",
      sources: ["https://a.test/a.png", "https://a.test/b.png"],
    });
    const results = [
      { ok: true, src: ASSET } as const,
      { ok: false, message: "It answered 404." } as const,
    ];
    e.deliver({ type: "images-resolved", id: request!.id, results });
    await settle();
    const images = added(e, before).filter((node) => node.type === "Image");
    expect(images).toMatchObject([{ src: ASSET }]);
    expect(message(e)!.lines).toEqual([
      "Image “https://a.test/b.png” was not added: It answered 404.",
    ]);
  });

  test("an image of another project's library, which this one lacks, is said once it is in", async () => {
    const e = editorOn({}, { images: [ASSET] });
    const before = documentOf(e);
    const lost = `<img src="${OTHER}"><div style="background-image: url(${OTHER})">x</div>`;
    await paste(e, { "text/html": `<div><img src="${ASSET}">${lost}</div>` });
    expect(asked(e)).toEqual([]);
    const images = added(e, before).filter((node) => node.type === "Image");
    expect(images).toMatchObject([{ src: ASSET }, { src: OTHER }]);
    expect(message(e)).toEqual({
      title: "Pasted with changes",
      lines: ["An image is not in the library of this design's project: its place is empty."],
    });
    await paste(e, { "text/html": `<div><img src="${ASSET}"></div>` });
    expect(message(e)).toBeNull();
  });

  test("an image is not said to be missing while the server has not answered about the paste", async () => {
    const link = { away: true };
    const images: string[] = [];
    const e = editorOn({}, { images, link });
    await paste(e, { "text/html": `<img src="${ASSET}">` });
    expect(message(e)).toBeNull();
    // It comes back, with the image: it never lacked it.
    link.away = false;
    images.push(ASSET);
    e.advance(1000);
    await settle();
    expect(message(e)).toBeNull();
    link.away = true;
    await paste(e, { "text/html": `<img src="${OTHER}">` });
    link.away = false;
    e.advance(1000);
    await settle();
    expect(message(e)?.lines).toHaveLength(1);
  });

  test("what the selected frame cannot hold goes after it", async () => {
    const e = editorOn({ Line: { x: 60, y: 60, width: 30, height: 30 } });
    const line = e.run("createNode", { parent: e.ids.A, type: "Frame", tag: "p", name: "Line" });
    e.names.set(line.nodeId!, "Line");
    e.click(65, 65, { ctrlKey: true });
    expect(e.selected()).toEqual(["Line"]);
    await paste(e, { "text/html": "<div><div>a</div></div>" });
    expect(e.childNames("A")).toEqual(["Card", "Line", e.selected()[0]!]);
    expect(message(e)).toBeNull();
  });

  test("text that is no markup says what the canvas takes", async () => {
    const e = editorOn();
    const saves = e.saves();
    await paste(e, { "text/plain": "hello" });
    expect(message(e)?.title).toBe("The clipboard has no layer, image, SVG or HTML");
    expect(e.saves()).toBe(saves);
  });

  test("a paste in a field, or with the palette or the Library open, is not the canvas's", async () => {
    const e = editorOn();
    e.click(20, 20);
    await settle();
    const data = { "text/html": "<p>a</p>" };
    const before = documentOf(e);
    e.container.querySelector<HTMLElement>('.od-panel[data-side="right"] input')!.focus();
    expect(await paste(e, data)).toBe(false);
    (e.window.document.activeElement as unknown as HTMLElement).blur();
    e.menu("command-palette");
    expect(await paste(e, data)).toBe(false);
    e.menu("command-palette");
    await settle();
    e.menu("image-library");
    expect(await paste(e, data)).toBe(false);
    expect(added(e, before)).toEqual([]);
  });
});

describe("Place Image…", () => {
  test("picks a file and inserts it as a paste; a cancel changes nothing", async () => {
    const e = editorOn();
    e.click(15, 15, { ctrlKey: true });
    const before = documentOf(e);
    e.menu("place-image");
    await settle();
    expect(asked(e)).toMatchObject([{ type: "choose-image" }]);
    await answer(e, { ok: false, reason: "canceled", message: "No image was picked." });
    expect(added(e, before)).toEqual([]);
    expect(message(e)).toBeNull();
    e.menu("place-image");
    await settle();
    await answer(e, image(ASSET, 20, 10));
    expect(added(e, before)).toMatchObject([{ src: ASSET, relation: { parent: e.ids.Card } }]);
  });
});
