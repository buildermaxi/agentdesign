import { describe, expect, test } from "bun:test";
import {
  type CopiedImage,
  type CopiedLayers,
  type Copies,
  copyLayers,
  createCopies,
  type Document,
  exportHtml,
  fitLayers,
  getDescendants,
  isBeingRead,
  layersText,
  type NodeId,
  readCopiedLayers,
  writeCopiedLayers,
} from "../src/index.ts";
import { growthRatio, workspace } from "./helpers.ts";

const ID = "0123456789abcdef";
const HASH = "a".repeat(64);
const OTHER = "b".repeat(64);
type Workspace = ReturnType<typeof workspace>;

/** A document with two modes, and a card that uses a token in every way there is. */
function source() {
  const w = workspace();
  const page = w.page();
  const board = w.frame(page);
  w.ok("addMode", { name: "dark" });
  const token = (name: string, type: string, value: string, dark = value) => {
    w.ok("setToken", { name, type, value });
    if (dark !== value) w.ok("setToken", { name, type, value: dark, mode: "dark" });
  };
  token("--card", "color", "#ffffff", "#111111");
  token("--ink", "color", "#222222");
  token("--text", "color", "var(--ink)");
  token("--gap", "dimension", "8px");
  token("--body", "fontFamily", '"Open Sans", serif');
  token("--unused", "color", "#ff0000");
  const card = insert(
    w,
    board,
    `<div data-od-name='a "b" > var(--card)' style="display: flex; background-color: var(--card);
      padding: var(--gap) calc(var(--gap) * 2); border: 1px solid var(--ink)">
      <p style="color: var(--text); font-family: var(--body)">Color: var(--card) <span
        style="color: var(--ink)">style="color: var(--ink)"</span></p>
      <img src="asset://${HASH}" alt="">
      <div data-od-hidden="true" style="background-image: url(asset://${OTHER})"></div></div>`,
  );
  return { w, page, board, card };
}

const insert = (w: Workspace, parent: string, html: string): NodeId =>
  w.ok<{ nodeIds: NodeId[] }>("insertHtml", { parent, html }).output.nodeIds[0]!;

/** Every node of `id` as it is stored, but for its ID. */
const treeOf = (doc: Document, id: NodeId) =>
  [id, ...getDescendants(doc, id)].map((each) => doc.nodes[each]);

const roundTrip = (copied: CopiedLayers): CopiedLayers => {
  const read = readCopiedLayers(writeCopiedLayers(copied, "text"));
  if (typeof read === "string") throw new Error(read);
  return read;
};
const withImages = (copied: CopiedLayers, images: [string, CopiedImage][]): CopiedLayers => ({
  ...copied,
  images: new Map(images),
});

describe("a copy of layers", () => {
  test("comes back from the clipboard as it was put there, whatever its text", () => {
    const { w, board, card } = source();
    const text = insert(w, board, "<p>é “”  &amp;amp; %22 &lt;div&gt;</p>");
    const copied = copyLayers(w.doc, [card, text], "dark", ID);
    expect(copied.artboards).toBe(false);
    expect([...copied.images.keys()].toSorted()).toEqual([HASH, OTHER]);
    expect(isBeingRead(copied)).toBe(true);
    const whole = withImages(copied, [
      [HASH, { data: "AAEC" }],
      [OTHER, { lacks: "unread" }],
    ]);
    expect(roundTrip(whole)).toEqual(whole);
    expect(isBeingRead(roundTrip(whole))).toBe(false);
  });

  test("has the value of each token the layers use, in the mode shown, and no other", () => {
    const { w, card } = source();
    const { tokens } = copyLayers(w.doc, [card], "dark", ID);
    expect(Object.fromEntries(tokens)).toEqual({
      "--card": { type: "color", value: "#111111", varies: true },
      "--ink": { type: "color", value: "#222222", varies: false },
      "--text": { type: "color", value: "#222222", varies: false },
      "--gap": { type: "dimension", value: "8px", varies: false },
      "--body": { type: "fontFamily", value: '"Open Sans",serif', varies: false },
    });
  });

  test("holds no ID of the document, no comment and no name of another layer", () => {
    const { w, board, card } = source();
    w.ok("addComment", { nodeId: card, text: "Secret remark" });
    w.ok("setNotes", { text: "Secret notes" });
    const written = decodeURIComponent(
      writeCopiedLayers(copyLayers(w.doc, [card], "default", ID), layersText(w.doc, [card])),
    );
    for (const id of [board, card, ...getDescendants(w.doc, card)]) {
      expect(written).not.toContain(`"${id}"`);
    }
    expect(written).not.toContain("Secret");
    expect(written).not.toContain("--unused");
  });

  test("says that an artboard is one", () => {
    const { w, board, card } = source();
    expect(copyLayers(w.doc, [board], "default", ID).artboards).toBe(true);
    expect(copyLayers(w.doc, [card], "default", ID).artboards).toBe(false);
  });
});

describe("what a clipboard holds", () => {
  const { w, card } = source();
  const good = withImages(copyLayers(w.doc, [card], "default", ID), [[HASH, { data: "AAEC" }]]);
  /** The clipboard's HTML with `change` made to what it holds. */
  const forged = (change: (fields: Record<string, unknown>) => void) => {
    const html = writeCopiedLayers(good, "");
    const held = /layers="([^"]*)"/.exec(html)![1]!;
    const fields = JSON.parse(decodeURIComponent(held)) as Record<string, unknown>;
    change(fields);
    return html.replace(held, encodeURIComponent(JSON.stringify(fields)));
  };

  test("is no copy when it does not say so", () => {
    for (const html of [undefined, null, 3, "", "<p>data</p>"]) {
      expect(readCopiedLayers(html)).toBe("none");
    }
  });

  test("is read when nothing of it was changed", () => {
    expect(readCopiedLayers(forged(() => undefined))).toEqual(good);
  });

  test.each<[string, (fields: Record<string, unknown>) => void]>([
    ["another version", (f) => (f.version = 2)],
    ["a field more", (f) => (f.path = "/home/me/a.opendesign")],
    ["a field less", (f) => delete f.mode],
    ["an ID that is a path", (f) => (f.id = "../../etc/passwd")],
    ["HTML that is no text", (f) => (f.html = ["<p>a</p>"])],
    ["a mode that is a key of every object", (f) => (f.mode = "__proto__")],
    ["images that are no list", (f) => (f.images = { [HASH]: "AAEC" })],
    ["an image by a path", (f) => (f.images = [{ hash: "/etc/passwd", data: "AAEC" }])],
    ["an image twice", (f) => (f.images = [1, 2].map(() => ({ hash: HASH, data: "AAEC" })))],
    ["an image that is no base64", (f) => (f.images = [{ hash: HASH, data: "https://a.test" }])],
    ["an image with an address", (f) => (f.images = [{ hash: HASH, data: "AAEC", url: "x" }])],
    ["an unknown reason", (f) => (f.images = [{ hash: HASH, lacks: "because" }])],
    [
      "a token that is another's name",
      (f) => (f.tokens = [{ name: "--a", type: "color", value: "var(--b)", varies: false }]),
    ],
    [
      "a token that is no value of its type",
      (f) => (f.tokens = [{ name: "--a", type: "color", value: "red; } x", varies: false }]),
    ],
  ])("is refused with %s", (_, change) => {
    expect(readCopiedLayers(forged(change))).toBe("unreadable");
  });

  test("is refused when it is cut, or no JSON", () => {
    const html = writeCopiedLayers(good, "");
    expect(readCopiedLayers(html.slice(0, 200))).toBe("unreadable");
    expect(readCopiedLayers('<i data-agentdesign-layers="%"></i>')).toBe("unreadable");
    expect(readCopiedLayers('<i data-agentdesign-layers="{"></i>')).toBe("unreadable");
  });
});

/** `copied` pasted in a page of `to`. */
const paste = (to: Workspace, copied: CopiedLayers) => {
  const fitted = fitLayers(copied, to.doc.tokens, "default");
  const output = to.ok<{ nodeIds: NodeId[]; diagnostics: unknown[] }>("insertHtml", {
    parent: to.frame(to.page()),
    html: fitted.html,
  }).output;
  expect(output.diagnostics).toEqual([]);
  return { ...fitted, id: output.nodeIds[0]! };
};

describe("the layers in another document", () => {
  test("are the same where the tokens are the same", () => {
    const { w, board, card } = source();
    const copied = roundTrip(copyLayers(w.doc, [card], "default", ID));
    const { html, taken, flattened } = fitLayers(copied, w.doc.tokens, "default");
    expect([taken, flattened]).toEqual([[], []]);
    const pasted = insert(w, board, html);
    expect(pasted).not.toBe(card);
    expect(treeOf(w.doc, pasted)).toEqual(treeOf(w.doc, card));
  });

  test("have the values in place of the tokens it lacks, and look the same", () => {
    const { w, card } = source();
    const to = workspace();
    const { id, taken, flattened } = paste(to, roundTrip(copyLayers(w.doc, [card], "default", ID)));
    expect(taken).toEqual([]);
    expect(flattened).toEqual(["--card"]);
    const resolved = exportHtml(w.doc, card, { tokens: "resolved" });
    expect(exportHtml(to.doc, id)).toEqual(resolved);
    const [frame, text] = treeOf(to.doc, id);
    // Only styles have tokens: a name and a text that look like one are left alone.
    expect(frame!.name).toBe('a "b" > var(--card)');
    expect(text).toMatchObject({ text: 'Color: var(--card) style="color: var(--ink)"' });
    expect(JSON.stringify(treeOf(to.doc, id).map((node) => node!.styles))).not.toContain("var(");
  });

  test("have the value of the mode that was shown", () => {
    const { w, card } = source();
    const to = workspace();
    const { id } = paste(to, roundTrip(copyLayers(w.doc, [card], "dark", ID)));
    expect(to.doc.nodes[id]!.styles["background-color"]).toBe("#111111");
  });

  test("follow a token of the same name and type, and say so when its value is another", () => {
    const { w, card } = source();
    const to = workspace();
    to.ok("setToken", { name: "--card", type: "color", value: "#00ff00" });
    to.ok("setToken", { name: "--ink", type: "color", value: "#222222" });
    const { id, taken } = paste(to, roundTrip(copyLayers(w.doc, [card], "default", ID)));
    expect(taken).toEqual(["--card"]);
    const { styles } = to.doc.nodes[id]!;
    expect(styles["background-color"]).toBe("var(--card)");
    expect(styles["border-top-color"]).toBe("var(--ink)");
  });

  test("do not follow a token of the same name and another type", () => {
    const { w, card } = source();
    const to = workspace();
    to.ok("setToken", { name: "--gap", type: "color", value: "#00ff00" });
    const { id, taken } = paste(to, roundTrip(copyLayers(w.doc, [card], "default", ID)));
    expect(taken).toEqual([]);
    expect(to.doc.nodes[id]!.styles["padding-top"]).toBe("8px");
  });

  test("time grows as the HTML, also when it is written to be slow", () => {
    const tokens = new Map([["--a", { type: "color" as const, value: "#000000", varies: false }]]);
    const copied = { id: ID, artboards: false, mode: "default", tokens, images: new Map() };
    for (const slow of ["<a ", "<a x", " x", '<a style="color: var(--a)"']) {
      const run = (size: number) =>
        void fitLayers({ ...copied, html: `<a${slow.repeat(size)}` }, workspace().doc.tokens, "");
      expect(growthRatio(run, 2_000, 16_000, 20)).toBeLessThan(24);
    }
    // Inside one whole tag that may have a `var()` to write.
    const spaced = (size: number) =>
      void fitLayers({ ...copied, html: `<a${" ".repeat(size)}var(>` }, workspace().doc.tokens, "");
    expect(growthRatio(spaced, 2_000, 16_000, 20)).toBeLessThan(24);
  }, 60_000);
});

const board = (options: { unknown?: boolean; fails?: boolean } = {}) => {
  const it = {
    html: "",
    read: () => Promise.resolve(options.unknown === true ? null : it.html),
    write(html: string) {
      if (options.fails === true) return Promise.reject(new Error("no"));
      it.html = html;
      return Promise.resolve();
    },
  };
  return it;
};

describe("a copy whose images are being read", () => {
  const { w, card } = source();
  const first = (id: string) => writeCopiedLayers(copyLayers(w.doc, [card], "default", id), "");
  const whole = (id: string) =>
    writeCopiedLayers(
      withImages(copyLayers(w.doc, [card], "default", id), [[HASH, { data: "AAEC" }]]),
      "",
    );
  const [A, B] = [ID, "f".repeat(16)];
  test("takes the place of its first version, and is given to who pasted that one", async () => {
    const clipboard = board();
    const copies = createCopies<string>(clipboard);
    clipboard.html = first(A);
    copies.began(A, "page", true);
    const waiting = copies.whole(A);
    expect(await copies.finished(A, whole(A), "")).toBe("written");
    expect(clipboard.html).toBe(whole(A));
    expect(await waiting).toBe(whole(A));
    // Pasted before, asked for after.
    expect(await copies.whole(A)).toBe(whole(A));
  });

  test("never takes the place of what was copied since, here or in another program", async () => {
    const clipboard = board();
    const copies = createCopies<string>(clipboard);
    copies.began(A, "page", true);
    clipboard.html = "<p>of another program</p>";
    expect(await copies.finished(A, whole(A), "")).toBe("replaced");
    expect(clipboard.html).toBe("<p>of another program</p>");
    copies.began(A, "page", true);
    clipboard.html = first(B);
    copies.began(B, "other", true);
    await copies.finished(A, whole(A), "");
    expect(clipboard.html).toBe(first(B));
    await copies.finished(B, whole(B), "");
    expect(clipboard.html).toBe(whole(B));
    expect(await copies.whole(A)).toBeNull();
  });

  test("never takes the place of a copy with no image, nor of a text, where the clipboard cannot be read", async () => {
    for (const since of [
      (copies: Copies<string>) => copies.began(B, "page", false),
      (copies: Copies<string>) => copies.other(),
    ]) {
      const clipboard = board({ unknown: true });
      const copies = createCopies<string>(clipboard);
      copies.began(A, "page", true);
      since(copies);
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      expect(await copies.finished(A, whole(A), "")).toBe("replaced");
      expect(clipboard.html).toBe("");
    }
  });

  test("never comes once its page went", async () => {
    const clipboard = board();
    const copies = createCopies<string>(clipboard);
    clipboard.html = first(A);
    copies.began(A, "page", true);
    const waiting = copies.whole(A);
    copies.gone("other");
    copies.gone("page");
    expect(await waiting).toBeNull();
    // What is on the clipboard is still its first version: no whole one.
    expect(await copies.whole(A)).toBeNull();
  });

  test("is kept for a paste here when the clipboard did not take it, or cannot be read", async () => {
    const refused = createCopies<string>(board({ unknown: true, fails: true }));
    refused.began(A, "page", true);
    expect(await refused.finished(A, whole(A), "")).toBe("failed");
    expect(await refused.whole(A)).toBe(whole(A));
    const clipboard = board({ unknown: true });
    const unread = createCopies<string>(clipboard);
    unread.began(A, "page", true);
    expect(await unread.finished(A, whole(A), "")).toBe("written");
    expect(clipboard.html).toBe(whole(A));
    expect(await unread.whole(A)).toBe(whole(A));
  });
});
