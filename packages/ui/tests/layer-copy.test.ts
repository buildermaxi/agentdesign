import { describe, expect, test } from "bun:test";
import {
  createCopies,
  type Document,
  type MainMessage,
  MAX_COPIED_BYTES,
  readCopiedLayers,
} from "@opendesign/core";
import { FONT_WAIT_MS, INSERT_WAIT_MS } from "../src/insert.ts";
import { ANSWER_WAIT_MS, CUT_WAIT_MS, fromBase64, toBase64 } from "../src/layer-copy.ts";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

type Editor = ReturnType<typeof editorOn>;
type Clipboard = Record<string, string>;

const HASH = "a".repeat(64);
const ASSET = `asset://${HASH}`;
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 20,
  0, 0, 0, 10, 8, 6, 0, 0, 0,
]);

const documentOf = (e: Editor) => (e.ask({ kind: "read" }) as { document: Document }).document;
const newIn = (e: Editor, before: Document) =>
  Object.keys(documentOf(e).nodes).filter((id) => !Object.hasOwn(before.nodes, id));
const parentOf = (e: Editor, id: string) => documentOf(e).relations[id]!.parent;
const message = (e: Editor) => {
  const title = e.container.querySelector(".od-message-box-title");
  if (title === null) return null;
  const lines = e.container.querySelectorAll(".od-message-box-lines li");
  return { title: title.textContent, lines: Array.from(lines, (line) => line.textContent) };
};

/** Dispatches a clipboard event where the focus is; true when the canvas took it. */
function dispatch(e: Editor, type: "copy" | "cut" | "paste", clipboard: Clipboard): boolean {
  const event = new e.window.Event(type, { bubbles: true, cancelable: true });
  const clipboardData = {
    getData: (kind: string) => clipboard[kind] ?? "",
    setData: (kind: string, text: string) => (clipboard[kind] = text),
    files: [],
  };
  Object.defineProperty(event, "clipboardData", { value: clipboardData });
  (e.window.document.activeElement ?? e.window.document.body).dispatchEvent(event);
  return event.defaultPrevented;
}

type Machine = ReturnType<typeof machine>;
/** What the main process is to these pages: one clipboard, and the copies still being read. */
function machine(...editors: Editor[]) {
  const clipboard: Clipboard = {};
  let keeps = false;
  const copies = createCopies<Editor>({
    read: async () => clipboard["text/html"] ?? "",
    async write(html, text) {
      if (keeps) throw new Error("NotAllowedError");
      Object.assign(clipboard, { "text/html": html, "text/plain": text });
    },
  });
  const heard = new Map<Editor, number>(editors.map((e) => [e, 0]));
  /** The images each library was given. */
  const added: Uint8Array[] = [];
  let refusal: string | null = null;
  /** Hands on what the pages said since. */
  async function run(): Promise<void> {
    for (let quiet = 0; quiet < 3; quiet++) {
      // oxlint-disable-next-line no-await-in-loop -- one answer brings the next question
      await settle();
      for (const e of editors) {
        for (const one of e.sent.slice(heard.get(e))) {
          quiet = 0;
          if (one.type === "layers-copying") copies.began(one.copy, e, one.reads);
          if (one.type === "layers-copied") {
            const { copy, html, text } = one;
            void copies
              .finished(copy, html, text)
              .then((outcome) => e.deliver({ type: "layers-written", copy, outcome }));
          }
          if (one.type === "layers-wait") {
            void copies
              .whole(one.copy)
              .then((html) => e.deliver({ type: "layers-whole", id: one.id, html }));
          }
          if (one.type === "add-image") {
            added.push(one.bytes);
            const result: Extract<MainMessage, { type: "image-chosen" }>["result"] =
              refusal === null
                ? { ok: true, src: ASSET, width: 20, height: 10 }
                : { ok: false, reason: "failed", message: refusal };
            e.deliver({ type: "image-chosen", id: one.id, result });
          }
        }
        heard.set(e, e.sent.length);
      }
    }
  }
  const act = async (e: Editor, type: "copy" | "cut" | "paste") => {
    const taken = dispatch(e, type, clipboard);
    await run();
    return taken;
  };
  return {
    clipboard,
    added,
    run,
    refuse: (why: string) => (refusal = why),
    /** From now on, the clipboard takes nothing a page did not put there in its event. */
    lock: () => (keeps = true),
    close: (e: Editor) => copies.gone(e),
    copy: (e: Editor) => act(e, "copy"),
    cut: (e: Editor) => act(e, "cut"),
    paste: (e: Editor) => act(e, "paste"),
  };
}

const selectCard = (e: Editor) => {
  e.click(15, 15, { ctrlKey: true });
  expect(e.selected()).toEqual(["Card"]);
};
/** An image in Card, named Photo. */
const photo = (e: Editor) =>
  e.run("insertHtml", {
    parent: e.ids.Card,
    html: `<img data-od-name="Photo" alt="" src="${ASSET}">`,
  });

describe("layers copied in a design", () => {
  test("are pasted beside themselves, as new layers, selected, in one entry an undo takes back", async () => {
    const e = editorOn();
    const m = machine(e);
    selectCard(e);
    const before = documentOf(e);
    const saves = e.saves();
    expect(await m.copy(e)).toBe(true);
    expect(e.saves()).toBe(saves);
    expect(await m.paste(e)).toBe(true);
    const [card, inner] = newIn(e, before);
    expect(e.selected()).toEqual([card!]);
    expect(e.childNames("A")).toEqual(["Card", card!]);
    expect(parentOf(e, inner!)).toBe(card!);
    expect(documentOf(e).nodes[card!]!.name).toBe("Card");
    expect(e.saves()).toBe(saves + 1);
    expect(e.changes().at(-1)!.author).toEqual({ kind: "human" });
    expect(message(e)).toBeNull();
    // Pasted again, the last ones selected: beside them, never inside.
    await m.paste(e);
    expect(e.childNames("A")).toEqual(["Card", card!, e.selected()[0]!]);
    e.ask({ kind: "undo" });
    e.ask({ kind: "undo" });
    expect(documentOf(e)).toEqual(before);
  });

  test("go in the frame selected since, at its end", async () => {
    const e = editorOn();
    const m = machine(e);
    selectCard(e);
    await m.copy(e);
    e.click(250, 50, { ctrlKey: true });
    expect(e.selected()).toEqual(["D"]);
    await m.paste(e);
    expect(parentOf(e, e.selected()[0]!)).toBe(e.ids.D);
  });

  test("an artboard is pasted on the page, over no other", async () => {
    const e = editorOn();
    const m = machine(e);
    e.click(250, 50, { ctrlKey: true });
    await m.copy(e);
    selectCard(e);
    const before = documentOf(e);
    await m.paste(e);
    const [board] = newIn(e, before);
    const { parent, position } = documentOf(e).relations[board!]!;
    expect(parent).toBe(documentOf(e).relations[e.ids.D]!.parent);
    expect(position!.x).toBeGreaterThanOrEqual(300);
  });

  test("have their text for another program, and nothing of the machine", async () => {
    const e = editorOn();
    const m = machine(e);
    e.run("insertHtml", { parent: e.ids.Card, html: "<p>Hello</p><p>World</p>" });
    selectCard(e);
    await m.copy(e);
    expect(m.clipboard["text/plain"]).toBe("Hello\nWorld");
    expect(Object.keys(m.clipboard).toSorted()).toEqual(["text/html", "text/plain"]);
  });

  test("a cut takes them out in one entry, and a paste puts them back", async () => {
    const e = editorOn();
    const m = machine(e);
    selectCard(e);
    const before = documentOf(e);
    const saves = e.saves();
    expect(await m.cut(e)).toBe(true);
    expect(e.saves()).toBe(saves + 1);
    expect(e.childNames("A")).toEqual([]);
    e.click(50, 90, { ctrlKey: true });
    expect(e.selected()).toEqual(["A"]);
    await m.paste(e);
    expect(parentOf(e, e.selected()[0]!)).toBe(e.ids.A);
    e.ask({ kind: "undo" });
    e.ask({ kind: "undo" });
    expect(documentOf(e)).toEqual(before);
  });
});

describe("Copy and Cut are not the canvas's", () => {
  test("with no layer selected: what was on the clipboard stays", async () => {
    const e = editorOn();
    const m = machine(e);
    m.clipboard["text/plain"] = "mine";
    expect(await m.copy(e)).toBe(false);
    expect(await m.cut(e)).toBe(false);
    expect(m.clipboard).toEqual({ "text/plain": "mine" });
  });

  test("in a field, under the palette or the Library, or with a text of the page selected", async () => {
    const e = editorOn();
    const m = machine(e);
    selectCard(e);
    await settle();
    const saves = e.saves();
    e.container.querySelector<HTMLElement>('.od-panel[data-side="right"] input')!.focus();
    expect(await m.copy(e)).toBe(false);
    expect(await m.cut(e)).toBe(false);
    (e.window.document.activeElement as unknown as HTMLElement).blur();
    e.menu("command-palette");
    expect(await m.cut(e)).toBe(false);
    e.menu("command-palette");
    await settle();
    e.menu("image-library");
    expect(await m.cut(e)).toBe(false);
    e.menu("image-library");
    expect(m.clipboard).toEqual({});
    expect(e.saves()).toBe(saves);
  });
});

test("who may only read copies, and neither cuts nor pastes", async () => {
  const e = editorOn({}, { link: { away: false, readOnly: true } });
  const m = machine(e);
  selectCard(e);
  const before = documentOf(e);
  expect(await m.copy(e)).toBe(true);
  expect(typeof readCopiedLayers(m.clipboard["text/html"])).toBe("object");
  const copied = { ...m.clipboard };
  await m.cut(e);
  expect(message(e)).toEqual({
    title: "Nothing was cut",
    lines: ["You can only look at this design here."],
  });
  expect(m.clipboard).toEqual(copied);
  expect(await m.paste(e)).toBe(false);
  expect(documentOf(e)).toEqual(before);
});

/** What is said of a cut that leaves its layers where they are. */
const kept = async (options: Parameters<typeof editorOn>[1], during?: (m: Machine) => void) => {
  const e = editorOn({}, options);
  const m = machine(e);
  photo(e);
  selectCard(e);
  const saves = e.saves();
  during?.(m);
  await m.cut(e);
  expect(e.saves()).toBe(saves);
  expect(e.childNames("A")).toEqual(["Card"]);
  return message(e);
};

describe("the images of copied layers", () => {
  test("are read as they are copied, and added where they are pasted", async () => {
    const read: string[] = [];
    const from = editorOn(
      {},
      {
        readImage: async (address) => {
          read.push(address);
          return PNG_BYTES;
        },
      },
    );
    const to = editorOn({}, { images: [ASSET] });
    const m = machine(from, to);
    photo(from);
    selectCard(from);
    await m.copy(from);
    expect(read).toEqual([ASSET]);
    // Its source is closed: nothing more is asked of it.
    m.close(from);
    await m.paste(to);
    expect(m.added).toEqual([PNG_BYTES]);
    expect(read).toHaveLength(1);
    expect(message(to)).toBeNull();
    const pasted = Object.values(documentOf(to).nodes).filter(({ type }) => type === "Image");
    expect(pasted).toMatchObject([{ name: "Photo", src: ASSET }]);
    // The design has it now.
    await m.paste(to);
    expect(m.added).toHaveLength(1);
  });

  test("pasted while they are read, are waited for", async () => {
    const reading = Promise.withResolvers<Uint8Array | null>();
    const from = editorOn({}, { readImage: () => reading.promise });
    const to = editorOn({}, { images: [ASSET] });
    const m = machine(from, to);
    photo(from);
    selectCard(from);
    await m.copy(from);
    const before = documentOf(to);
    await m.paste(to);
    to.advance(INSERT_WAIT_MS);
    await settle();
    expect(message(to)?.title).toBe("Adding images…");
    expect(newIn(to, before)).toEqual([]);
    reading.resolve(PNG_BYTES);
    await m.run();
    expect(newIn(to, before)).toHaveLength(3);
    expect(m.added).toEqual([PNG_BYTES]);
    expect(message(to)).toBeNull();
  });

  test("whose design is closed meanwhile, or that are not given, are said by the name of their layer", async () => {
    const from = editorOn({}, { readImage: () => new Promise(() => {}) });
    const to = editorOn();
    const m = machine(from, to);
    photo(from);
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    m.close(from);
    await m.run();
    expect(m.added).toEqual([]);
    expect(message(to)).toEqual({
      title: "Pasted with changes",
      lines: [
        "The image of “Photo” did not come: it was still being read as you pasted. " +
          "Copy the layers again, then paste them. Its place is empty.",
      ],
    });
  });

  test("that cannot be read are said at the copy, then at the paste", async () => {
    const from = editorOn();
    const to = editorOn();
    const m = machine(from, to);
    photo(from);
    selectCard(from);
    await m.copy(from);
    expect(message(from)).toEqual({
      title: "Some images are not in the copy",
      lines: [
        "The image of “Photo”: it could not be read where it was copied from.",
        "Pasted in a design of the same project, they show all the same.",
      ],
    });
    await m.paste(to);
    expect(message(to)?.lines).toEqual([
      "The image of “Photo” did not come: it could not be read where it was copied from. Its place is empty.",
    ]);
  });

  test("that the library refuses are said with why, and the layers are there", async () => {
    const from = editorOn({}, { readImage: async () => PNG_BYTES });
    const to = editorOn();
    const m = machine(from, to);
    m.refuse("the library is full.");
    photo(from);
    selectCard(from);
    await m.copy(from);
    const before = documentOf(to);
    await m.paste(to);
    expect(newIn(to, before)).toHaveLength(3);
    expect(message(to)?.lines).toEqual([
      "The image of “Photo” was not added: the library is full. Its place is empty.",
    ]);
  });

  test("past what a copy holds are left out, and said", async () => {
    const big = new Uint8Array(MAX_COPIED_BYTES + 1);
    const from = editorOn({}, { readImage: async () => big });
    const m = machine(from);
    photo(from);
    selectCard(from);
    await m.copy(from);
    expect(message(from)?.lines[0]).toBe(
      "The image of “Photo”: a copy holds at most 32 MB of images.",
    );
  });

  test("of a cut are read before the layers go, and the canvas says so when it takes a while", async () => {
    const reading = Promise.withResolvers<Uint8Array | null>();
    const e = editorOn({}, { readImage: () => reading.promise });
    const m = machine(e);
    photo(e);
    selectCard(e);
    const saves = e.saves();
    await m.cut(e);
    e.advance(CUT_WAIT_MS);
    await settle();
    expect(message(e)?.title).toBe("Reading the images of what you cut…");
    expect(e.saves()).toBe(saves);
    reading.resolve(PNG_BYTES);
    await m.run();
    expect(message(e)).toBeNull();
    expect(e.saves()).toBe(saves + 1);
    expect(e.childNames("A")).toEqual([]);
  });

  test("of a cut that were not all copied keep the layers where they are", async () => {
    expect(await kept({ readImage: async () => null })).toEqual({
      title: "The layers were copied, not cut",
      lines: ["The image of “Photo”: it could not be read where it was copied from."],
    });
    const big = new Uint8Array(MAX_COPIED_BYTES + 1);
    expect((await kept({ readImage: async () => big }))?.title).toBe(
      "The layers were copied, not cut",
    );
    const locked = await kept({ readImage: async () => PNG_BYTES }, (m) => m.lock());
    expect(locked?.title).toBe("The layers were copied, not cut");
    expect(locked?.lines.join()).toContain("The clipboard did not take their images");
  });

  test("of a cut that were nowhere to be read go with their layers", async () => {
    const e = editorOn({}, { readImage: async () => "absent" });
    const m = machine(e);
    photo(e);
    selectCard(e);
    await m.cut(e);
    expect(e.childNames("A")).toEqual([]);
    expect(message(e)).toEqual({
      title: "Some images are not in the copy",
      lines: ["The image of “Photo”: it is not in the library of the design it was copied from."],
    });
  });

  test("of a cut whose layers someone else changed meanwhile keep them, with the change", async () => {
    const reading = Promise.withResolvers<Uint8Array | null>();
    const e = editorOn({}, { readImage: () => reading.promise });
    const m = machine(e);
    photo(e);
    selectCard(e);
    await m.cut(e);
    e.run("insertHtml", { parent: e.ids.Card, html: "<p>Just written</p>" });
    reading.resolve(PNG_BYTES);
    await m.run();
    expect(e.childNames("A")).toEqual(["Card"]);
    expect(e.childNames("Card")).toHaveLength(3);
    expect(message(e)?.title).toBe("The layers were copied, not cut");
    expect(message(e)?.lines.join()).toContain("They changed while their images were read");
  });

  test("are added when the design names them and its library lacks them", async () => {
    const from = editorOn({}, { readImage: async () => PNG_BYTES });
    const to = editorOn();
    const m = machine(from, to);
    photo(from);
    // Its own place is empty too.
    photo(to);
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    expect(m.added).toEqual([PNG_BYTES]);
    expect(message(to)).toBeNull();
  });

  test("lost by one paste are still said once another one is done", async () => {
    const from = editorOn();
    const to = editorOn({}, { installed: (family) => family !== "Rare" });
    const m = machine(from, to);
    from.run("insertHtml", {
      parent: from.ids.Card,
      html: `<p style="font-family: Rare, serif">Hello</p>`,
    });
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    // Before the font had the time to come.
    const plain = editorOn();
    const n = machine(plain, to);
    selectCard(plain);
    await n.copy(plain);
    await n.paste(to);
    for (let waited = 0; waited <= FONT_WAIT_MS; waited += 250) {
      to.advance(250);
      // oxlint-disable-next-line no-await-in-loop -- one look after the other
      await settle();
    }
    expect(message(to)?.lines.join()).toContain("The font “Rare” is not on this computer");
    // Over, it goes with the next paste.
    await n.paste(to);
    expect(message(to)).toBeNull();
  });

  test("the server does not know to be used yet are asked for again once it does", async () => {
    // As it answers: not there, for an image its library has and no design it knows of uses.
    for (const comes of [true, false]) {
      const link = { away: true };
      const e = editorOn({}, { link, readImage: async () => (link.away ? "absent" : PNG_BYTES) });
      const m = machine(e);
      photo(e);
      selectCard(e);
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      await m.cut(e);
      expect(e.childNames("A")).toEqual(["Card"]);
      link.away = !comes;
      for (let waited = 0; waited <= ANSWER_WAIT_MS; waited += 250) {
        e.advance(250);
        // oxlint-disable-next-line no-await-in-loop -- one look after the other
        await settle();
      }
      // oxlint-disable-next-line no-await-in-loop -- the same
      await m.run();
      expect(e.childNames("A")).toEqual(comes ? [] : ["Card"]);
      expect(message(e)?.title).toBe(comes ? undefined : "The layers were copied, not cut");
    }
  });

  test("of a cut whose layers were moved meanwhile keep them where they are now", async () => {
    const reading = Promise.withResolvers<Uint8Array | null>();
    const e = editorOn({}, { readImage: () => reading.promise });
    const m = machine(e);
    photo(e);
    selectCard(e);
    await m.cut(e);
    e.run("moveNodes", { nodeIds: [e.ids.Card], parent: e.ids.D, index: 0 });
    reading.resolve(PNG_BYTES);
    await m.run();
    expect(e.childNames("D")).toEqual(["Card"]);
    expect(message(e)?.title).toBe("The layers were copied, not cut");
  });

  test("that did not come are said one by one, though their layers have one name", async () => {
    const from = editorOn();
    const to = editorOn();
    const m = machine(from, to);
    photo(from);
    from.run("insertHtml", {
      parent: from.ids.Card,
      html: `<img data-od-name="Photo" alt="" src="asset://${"b".repeat(64)}">`,
    });
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    expect(message(to)?.lines).toHaveLength(2);
  });

  test("of a cut take away the word of their being read, and no other", async () => {
    const reading: PromiseWithResolvers<Uint8Array | null>[] = [];
    const e = editorOn(
      {},
      {
        readImage() {
          reading.push(Promise.withResolvers());
          return reading.at(-1)!.promise;
        },
      },
    );
    const m = machine(e);
    photo(e);
    selectCard(e);
    await m.cut(e);
    e.advance(CUT_WAIT_MS);
    dispatch(e, "paste", {});
    await settle();
    const said = message(e);
    expect(said?.title).toContain("The clipboard has no layer");
    reading[0]!.resolve(PNG_BYTES);
    await m.run();
    expect(message(e)).toEqual(said);

    // Pressed twice, the second read done first.
    e.ask({ kind: "undo" });
    selectCard(e);
    await m.cut(e);
    await m.cut(e);
    reading[2]!.resolve(PNG_BYTES);
    await m.run();
    expect(e.childNames("A")).toEqual([]);
    e.advance(CUT_WAIT_MS);
    reading[1]!.resolve(PNG_BYTES);
    await m.run();
    expect(message(e)).toBeNull();
  });

  test("of a cut whose copy was replaced meanwhile keep the layers, pressed twice it is one cut", async () => {
    const reading = Promise.withResolvers<Uint8Array | null>();
    const e = editorOn({}, { readImage: () => reading.promise });
    const m = machine(e);
    photo(e);
    selectCard(e);
    await m.cut(e);
    m.clipboard["text/html"] = "<p>another program's</p>";
    reading.resolve(PNG_BYTES);
    await m.run();
    expect(e.childNames("A")).toEqual(["Card"]);
    expect(message(e)?.title).toBe("The layers were not cut");

    const again = Promise.withResolvers<Uint8Array | null>();
    const twice = editorOn({}, { readImage: () => again.promise });
    const n = machine(twice);
    photo(twice);
    selectCard(twice);
    const saves = twice.saves();
    await n.cut(twice);
    await n.cut(twice);
    again.resolve(PNG_BYTES);
    await n.run();
    expect(twice.childNames("A")).toEqual([]);
    expect(twice.saves()).toBe(saves + 1);
    expect(message(twice)).toBeNull();
  });

  test("a copy made since is never replaced by one that took longer", async () => {
    const reading = Promise.withResolvers<Uint8Array | null>();
    const e = editorOn({}, { readImage: () => reading.promise });
    const m = machine(e);
    photo(e);
    selectCard(e);
    await m.copy(e);
    m.clipboard["text/html"] = "<p>another program's</p>";
    reading.resolve(PNG_BYTES);
    await m.run();
    expect(m.clipboard["text/html"]).toBe("<p>another program's</p>");
  });
});

const colored = (e: Editor, value: string) => {
  e.run("setToken", { name: "--ink", type: "color", value });
};
const styled = (e: Editor) =>
  e.run("setStyles", {
    nodeIds: [e.ids.Card],
    declarations: [{ property: "background-color", value: "var(--ink)" }],
  });
const background = (e: Editor) => documentOf(e).nodes[e.selected()[0]!]!.styles["background-color"];

describe("what copied layers use of their design", () => {
  test("a token the other design lacks is written as its value", async () => {
    const [from, to] = [editorOn(), editorOn()];
    const m = machine(from, to);
    colored(from, "#123456");
    styled(from);
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    expect(background(to)).toBe("#123456");
    expect(Object.keys(documentOf(to).tokens.items)).toEqual([]);
    expect(message(to)).toBeNull();
  });

  test("one it has keeps its name, and another value is said", async () => {
    const [from, to] = [editorOn(), editorOn()];
    const m = machine(from, to);
    colored(from, "#123456");
    colored(to, "#abcdef");
    styled(from);
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    expect(background(to)).toBe("var(--ink)");
    expect(message(to)?.lines).toEqual([
      "This design has its own value for the token --ink: the layers have it now.",
    ]);
  });

  test("a font that is not there is said, once it had the time to come", async () => {
    const from = editorOn();
    const to = editorOn({}, { installed: (family) => family !== "Rare" });
    const m = machine(from, to);
    from.run("insertHtml", {
      parent: from.ids.Card,
      html: `<p style="font-family: Rare, serif">Hello</p>`,
    });
    selectCard(from);
    await m.copy(from);
    await m.paste(to);
    expect(message(to)).toBeNull();
    for (let waited = 0; waited <= FONT_WAIT_MS; waited += 250) {
      to.advance(250);
      // oxlint-disable-next-line no-await-in-loop -- one look after the other
      await settle();
    }
    expect(message(to)?.lines.join()).toContain("The font “Rare” is not on this computer");
  });
});

test("more than a paste reads is neither copied nor cut, and that is said", async () => {
  const e = editorOn();
  const m = machine(e);
  const images = Array.from({ length: 5001 }, (_, i) => i.toString(16).padStart(64, "0"));
  e.run("insertHtml", {
    parent: e.ids.Card,
    html: images.map((hash) => `<img alt="" src="asset://${hash}">`).join(""),
  });
  selectCard(e);
  expect(await m.copy(e)).toBe(false);
  expect(message(e)?.title).toBe("Nothing was copied");
  expect(await m.cut(e)).toBe(false);
  expect(message(e)?.title).toBe("Nothing was cut");
  expect(m.clipboard).toEqual({});
  expect(e.childNames("A")).toEqual(["Card"]);
});

test("a clipboard that was changed by someone else is said to be unreadable, and pastes nothing", async () => {
  const e = editorOn();
  const m = machine(e);
  selectCard(e);
  await m.copy(e);
  m.clipboard["text/html"] = m.clipboard["text/html"]!.replace("version", "wersion");
  const before = documentOf(e);
  await m.paste(e);
  expect(documentOf(e)).toEqual(before);
  expect(message(e)?.title).toBe("The copied layers cannot be read");
});

test("bytes come back from base64 as they were, and what is none is refused", () => {
  const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) % 256);
  expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  expect(fromBase64("%")).toBeNull();
});
