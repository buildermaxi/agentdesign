import { describe, expect, test } from "bun:test";
import { ARTBOARD_GAP_PX, createDocument, getChildren, getPages } from "@opendesign/core";
import { ASSETS, SVG_ICONS } from "@opendesign/core/testing";
import {
  createScene,
  MISSING_IMAGE_ATTRIBUTE,
  PLATE_CLASS,
  reorder,
  svgIdPrefix,
} from "../src/scene.ts";
import {
  describeScene,
  editor,
  element,
  elementsById,
  page,
  recordMutations,
  sceneOn,
  sceneRoot,
} from "./helpers.ts";

/** Two pages; the first holds two artboards, one with a small tree and a token reference. */
function fixture() {
  const { doc, execute } = editor();
  execute("setToken", { name: "--brand", type: "color", value: "#3366ff" });
  const send = execute("createPage", { name: "Send" }).output.pageId as string;
  const receive = execute("createPage", { name: "Receive" }).output.pageId as string;
  const phone = execute("createArtboard", { pageId: send, name: "Phone", width: 390, height: 844 })
    .output.nodeId as string;
  const inserted = execute("insertHtml", {
    parent: phone,
    html:
      `<div style="display: flex; padding: 8px"><h1 style="color: var(--brand)">Send</h1>` +
      `<p>Amount: <span style="font-weight: 600">1 BTC</span></p></div>`,
  });
  const tablet = execute("createArtboard", {
    pageId: send,
    name: "Tablet",
    width: 768,
    height: 600,
  }).output.nodeId as string;
  const [frame] = (inserted.output as unknown as { nodeIds: string[] }).nodeIds;
  return { doc, send, receive, phone, tablet, frame: frame as string };
}

/** The scene's slot of an artboard at `x`, `0`. */
const slot = (x: number) =>
  `<div style="position: absolute; left: ${x}px; top: 0px; width: max-content">`;

describe("mounting", () => {
  test("a fixture document mounts to the expected DOM", () => {
    const { doc, phone, tablet } = fixture();
    const { container } = page();
    createScene(container, doc);
    const root = sceneRoot(container);
    expect(root.getAttribute("style")).toStartWith(
      "all: initial; display: block; position: relative;",
    );
    expect(root.style.getPropertyValue("--brand")).toBe("#3366ff");
    const ids = [...elementsById(container).keys()];
    const [frame, heading, paragraph] = ids.slice(1);
    expect(root.innerHTML).toBe(
      slot(0) +
        `<div data-od-id="${phone}" style="background-color: #ffffff; box-sizing: border-box; display: flex; flex-direction: column; height: 844px; position: relative; width: 390px">` +
        `<div data-od-id="${frame}" style="display: flex; padding-bottom: 8px; padding-left: 8px; padding-right: 8px; padding-top: 8px">` +
        `<h1 data-od-id="${heading}" style="color: var(--brand)">Send</h1>` +
        `<p data-od-id="${paragraph}">Amount: <span style="font-weight: 600">1 BTC</span></p>` +
        `</div></div></div>` +
        slot(390 + ARTBOARD_GAP_PX) +
        `<div data-od-id="${tablet}" style="background-color: #ffffff; box-sizing: border-box; display: flex; flex-direction: column; height: 600px; position: relative; width: 768px"></div>` +
        `</div>`,
    );
  });

  test("the scene root is inert, and only nodes carry data-od-id", () => {
    const { doc } = fixture();
    const { container } = page();
    createScene(container, doc);
    expect(sceneRoot(container).hasAttribute("inert")).toBe(true);
    for (const found of sceneRoot(container).querySelectorAll("*")) {
      const names = found.getAttributeNames().filter((name) => name !== "style");
      expect(names.length === 0 || (names.length === 1 && names[0] === "data-od-id")).toBe(true);
    }
  });

  test("an empty document shows no page and the empty state", () => {
    const { container } = page();
    createScene(container, createDocument());
    expect(describeScene(container)).toBe("tokens \nempty true");
  });

  test("destroy removes everything the scene added", () => {
    const { doc } = fixture();
    const { container } = page();
    const scene = createScene(container, doc);
    scene.destroy();
    expect(container.innerHTML).toBe("");
  });
});

/** Applies one change and returns the mutations it made, checking untouched elements are kept. */
function change(body: (scene: ReturnType<typeof sceneOn>) => void, setup = fixture) {
  const { doc, ...ids } = setup();
  const scene = sceneOn(doc);
  const before = elementsById(scene.container);
  const recorder = recordMutations(scene.window, scene.container);
  body(scene);
  const mutations = recorder.take();
  const after = elementsById(scene.container);
  const fresh = sceneOn(doc);
  expect(describeScene(scene.container)).toBe(describeScene(fresh.container));
  const kept = [...before].filter(([id, found]) => after.get(id) === found).map(([id]) => id);
  return { ids, mutations, before, after, kept };
}

describe("incremental updates", () => {
  test("a style change sets one attribute on one element", () => {
    const { ids, mutations, before, kept } = change((s) => {
      s.run("setStyles", {
        nodeIds: [fixtureIds(s).frame],
        declarations: [{ property: "color", value: "red" }],
      });
    });
    expect(mutations).toEqual([`${ids.frame}: attribute style`]);
    expect(kept).toEqual([...before.keys()]);
  });

  test("a text change touches only that element", () => {
    const { doc } = fixture();
    const s = sceneOn(doc);
    const heading = Object.keys(doc.nodes).find((id) => doc.nodes[id]?.tag === "h1") as string;
    const before = elementsById(s.container);
    const recorder = recordMutations(s.window, s.container);
    s.run("setText", { nodeId: heading, text: "Receive" });
    const mutations = recorder.take();
    expect(mutations.length).toBeGreaterThan(0);
    expect(mutations.every((m) => m.startsWith(`${heading}:`))).toBe(true);
    expect(element(s.container, heading).textContent).toBe("Receive");
    const after = elementsById(s.container);
    for (const [id, found] of before) expect(after.get(id)).toBe(found);
  });

  test("a renamed or locked node changes nothing in the DOM", () => {
    const { mutations } = change((s) => {
      const ids = Object.keys(s.doc.nodes);
      s.run("setNodeProps", { nodeIds: ids, name: "Renamed", locked: true });
    });
    expect(mutations).toEqual([]);
  });

  test("a created node is one insertion into its parent", () => {
    const { ids, mutations, kept, before } = change((s) => {
      const { frame } = fixtureIds(s);
      s.run("createNode", {
        parent: frame,
        index: 1,
        type: "Text",
        tag: "p",
        name: "New",
        text: "Hi",
      });
    });
    expect(mutations).toEqual([`${ids.frame}: children +1 -0`]);
    expect(kept).toEqual([...before.keys()]);
  });

  test("inserted HTML is one insertion, however deep", () => {
    const { ids, mutations } = change((s) => {
      s.run("insertHtml", {
        parent: fixtureIds(s).phone,
        index: 0,
        html: "<section><div><p>a</p><p>b</p></div></section>",
      });
    });
    expect(mutations).toEqual([`${ids.phone}: children +1 -0`]);
  });

  test("a deleted subtree is one removal; undo restores it, children listed before parents", () => {
    const { doc, frame } = fixture();
    const s = sceneOn(doc);
    const fresh = () => describeScene(sceneOn(doc).container);
    const recorder = recordMutations(s.window, s.container);
    s.run("deleteNodes", { nodeIds: [frame] });
    expect(recorder.take().filter((m) => !m.endsWith("-0"))).toHaveLength(1);
    expect(describeScene(s.container)).toBe(fresh());
    s.undo();
    expect(describeScene(s.container)).toBe(fresh());
    s.redo();
    expect(describeScene(s.container)).toBe(fresh());
  });

  test("moving the last child first moves one element only", () => {
    const { mutations, kept, before } = change((s) => {
      const { frame } = fixtureIds(s);
      const last = getChildren(s.doc, frame).at(-1);
      s.run("moveNodes", { nodeIds: [last], parent: frame, index: 0 });
    });
    // A move is a removal and an insertion of the same element.
    expect(mutations).toHaveLength(2);
    expect(kept).toEqual([...before.keys()]);
  });

  test("moves within the same parent leave the fewest moves to reorder", () => {
    const { session, execute } = editor();
    const pageId = execute("createPage", { name: "P" }).output.pageId!;
    const make = (parent: string) =>
      execute("createNode", { parent, type: "Frame", tag: "div", name: "F" }).output.nodeId!;
    const artboards = [make(pageId), make(pageId), make(pageId)];
    const frame = make(artboards[0]!);
    for (let i = 0; i < 6; i++) make(frame);
    const s = sceneOn(session.document);
    const recorder = recordMutations(s.window, s.container);
    s.run("moveNodes", { nodeIds: [getChildren(s.doc, frame).at(-1)], parent: frame, index: 0 });
    s.run("moveNodes", { nodeIds: [artboards[2]], parent: pageId, index: 0 });
    // Each move is a removal and an insertion of one element (the artboard's slot).
    expect(recorder.take()).toHaveLength(4);
    expect(describeScene(s.container)).toBe(describeScene(sceneOn(s.doc).container));
  });

  test("a node moved into another parent keeps its element", () => {
    const { kept, before } = change((s) => {
      const heading = Object.keys(s.doc.nodes).find((id) => s.doc.nodes[id]?.tag === "h1");
      s.run("moveNodes", { nodeIds: [heading], parent: fixtureIds(s).tablet });
    });
    expect(kept).toEqual([...before.keys()]);
  });

  test("an artboard moved into a frame leaves its slot, and back", () => {
    const { doc, tablet, frame } = fixture();
    const s = sceneOn(doc);
    const fresh = () => describeScene(sceneOn(doc).container);
    s.run("moveNodes", { nodeIds: [tablet], parent: frame });
    expect(describeScene(s.container)).toBe(fresh());
    expect(sceneRoot(s.container).children).toHaveLength(1);
    s.undo();
    expect(describeScene(s.container)).toBe(fresh());
    expect(sceneRoot(s.container).children).toHaveLength(2);
  });

  test("a new artboard adds one slot to the row", () => {
    const { mutations } = change((s) => {
      s.run("createArtboard", {
        pageId: fixtureIds(s).send,
        name: "Watch",
        width: 200,
        height: 240,
      });
    });
    expect(mutations).toEqual(["div: children +1 -0"]);
  });
});

/** The fixture's IDs, read back from a scene's document. */
function fixtureIds(s: ReturnType<typeof sceneOn>) {
  const [send] = getPages(s.doc) as [string];
  const [phone, tablet] = getChildren(s.doc, send) as [string, string];
  const [frame] = getChildren(s.doc, phone) as [string];
  return { send, phone, tablet, frame };
}

describe("tokens", () => {
  test("each token is a custom property of the root, kept in step", () => {
    const { doc } = fixture();
    const s = sceneOn(doc);
    const root = sceneRoot(s.container);
    s.run("setToken", { name: "--brand", type: "color", value: "#00ff00" });
    s.run("setToken", { name: "--space", type: "dimension", value: "8px" });
    expect(root.style.getPropertyValue("--brand")).toBe("#00ff00");
    expect(root.style.getPropertyValue("--space")).toBe("8px");
    s.run("deleteToken", { name: "--space" });
    expect(root.style.getPropertyValue("--space")).toBe("");
    s.undo();
    expect(root.style.getPropertyValue("--space")).toBe("8px");
  });

  test("shows one mode at a time, aliases followed by CSS; a renamed mode is followed", () => {
    const { doc } = fixture();
    const shown: string[] = [];
    const s = sceneOn(doc, { onModeShown: (mode) => shown.push(mode) });
    const root = sceneRoot(s.container);
    s.run("setToken", { name: "--white", type: "color", value: "#fff" });
    s.run("setToken", { name: "--bg", type: "color", value: "var(--white)" });
    s.run("addMode", { name: "dark" });
    s.run("setToken", { name: "--bg", type: "color", value: "#111", mode: "dark" });
    expect(s.scene.shownMode()).toBe("default");
    expect(root.style.getPropertyValue("--bg")).toBe("var(--white)");
    s.scene.showMode("dark");
    expect(s.scene.shownMode()).toBe("dark");
    expect(root.style.getPropertyValue("--bg")).toBe("#111");
    s.scene.showMode("dim");
    expect(s.scene.shownMode()).toBe("dark");
    // Renamed in its place: still shown.
    s.run("renameMode", { name: "dark", newName: "night" });
    expect(s.scene.shownMode()).toBe("night");
    expect(root.style.getPropertyValue("--bg")).toBe("#111");
    s.run("setToken", { name: "--bg", type: "color", value: "#222", mode: "night" });
    expect(root.style.getPropertyValue("--bg")).toBe("#222");
    // Deleted: the first mode shows, and the editor hears of it.
    s.run("deleteMode", { name: "night" });
    expect(s.scene.shownMode()).toBe("default");
    expect(root.style.getPropertyValue("--bg")).toBe("var(--white)");
    expect(shown).toEqual(["night", "default"]);
    // Undone: the mode comes back, the canvas stays on the first mode until asked.
    s.undo();
    expect(s.scene.shownMode()).toBe("default");
    s.scene.showMode("night");
    expect(root.style.getPropertyValue("--bg")).toBe("#222");
  });

  test("a rename merged with other mode changes in one history entry is followed both ways", () => {
    const s = sceneOn(createDocument(), { merge: true });
    s.run("addMode", { name: "dark" });
    // An undo and a redo close the history entry: what follows is one entry of its own.
    s.undo();
    s.redo();
    s.scene.showMode("dark");
    s.run("renameMode", { name: "dark", newName: "night" });
    s.run("addMode", { name: "brand" });
    expect(s.scene.shownMode()).toBe("night");
    // One undo takes back the add, then the rename: `dark` is back in its place, and shown.
    s.undo();
    expect(s.doc.tokens.modes).toEqual(["default", "dark"]);
    expect(s.scene.shownMode()).toBe("dark");
    s.redo();
    expect(s.doc.tokens.modes).toEqual(["default", "night", "brand"]);
    expect(s.scene.shownMode()).toBe("night");
  });

  test("a token change touches the root only", () => {
    const { doc } = fixture();
    const s = sceneOn(doc);
    const recorder = recordMutations(s.window, s.container);
    s.run("setToken", { name: "--brand", type: "color", value: "red" });
    expect(recorder.take()).toEqual(["div: attribute style"]);
  });
});

/** A scene with one artboard, and the style of each plate once placed. */
function plated() {
  const { doc, execute } = editor();
  const pageId = execute("createPage", { name: "Page" }).output.pageId as string;
  const board = execute("createArtboard", { pageId, name: "Board", width: 100, height: 100 }).output
    .nodeId as string;
  const s = sceneOn(doc);
  const style = (property: string, value: string | null) =>
    s.run("setStyles", { nodeIds: [board], declarations: [{ property, value }] });
  const plates = (boxes = new Map([[board, { x: 5, y: 6, width: 100, height: 90 }]])) => {
    s.scene.placePlates(boxes);
    return [...s.container.querySelectorAll(`.${PLATE_CLASS}`)].map((plate) =>
      plate.getAttribute("style"),
    );
  };
  return { ...s, pageId, board, style, plates };
}

const PLATE = "left: 5px; top: 6px; width: 100px; height: 90px";

describe("the light plate under an artboard the canvas shows through (#185)", () => {
  test("is there for each style that lets it through, and undo takes it away", () => {
    const s = plated();
    expect(s.plates()).toEqual([]);
    for (const [property, seen, hidden] of [
      ["background-color", null, "#ffffff"],
      ["background-color", "transparent", "oklch(0.7 0.1 200)"],
      ["background-color", "rgba(255, 255, 255, 0.5)", "white"],
      ["background-clip", "content-box", "border-box"],
      ["opacity", "0.5", "1"],
      ["opacity", "99%", "100%"],
      ["opacity", "0", "2"],
      ["filter", "opacity(50%)", "drop-shadow(0 2px 4px rgba(0, 0, 0, 0.3))"],
      ["filter", "grayscale(1) blur(2px)", "grayscale(1)"],
      ["mix-blend-mode", "multiply", "normal"],
      ["visibility", "hidden", "visible"],
      ["clip-path", "circle(50%)", "none"],
      ["background-color", "color-mix(in srgb, red, transparent)", "color-mix(in srgb, red, blue)"],
    ] as const) {
      s.style(property, seen);
      expect([property, seen, s.plates()]).toEqual([property, seen, [PLATE]]);
      s.undo();
      expect(s.plates()).toEqual([]);
      s.redo();
      s.style(property, hidden);
      expect([property, hidden, s.plates()]).toEqual([property, hidden, []]);
    }
  });

  test("follows a token, in the mode shown", () => {
    const s = plated();
    s.run("setToken", { name: "--bg", type: "color", value: "#fff" });
    s.run("addMode", { name: "glass" });
    s.style("background-color", "var(--bg)");
    s.run("setToken", { name: "--bg", type: "color", value: "#ffffff80", mode: "glass" });
    expect(s.plates()).toEqual([]);
    s.scene.showMode("glass");
    expect(s.plates()).toEqual([PLATE]);
    s.run("setToken", { name: "--bg", type: "color", value: "#000", mode: "glass" });
    expect(s.plates()).toEqual([]);
  });

  test("is where the artboard is drawn, and goes with it, its box or its page", () => {
    const s = plated();
    s.style("background-color", null);
    expect(s.plates()).toEqual([PLATE]);
    expect(s.plates(new Map([[s.board, { x: 1, y: 2, width: 3, height: 4 }]]))).toEqual([
      "left: 1px; top: 2px; width: 3px; height: 4px",
    ]);
    // Hidden: it has no box.
    expect(s.plates(new Map())).toEqual([]);
    expect(s.plates()).toEqual([PLATE]);
    s.run("createPage", { name: "Other" });
    s.scene.showPage(getPages(s.doc).at(-1)!);
    expect(s.plates()).toEqual([]);
    s.scene.showPage(s.pageId);
    expect(s.plates()).toEqual([PLATE]);
    s.run("deleteNodes", { nodeIds: [s.board] });
    expect(s.plates()).toEqual([]);
  });

  test("is there while the artboard is unmounted too", () => {
    const s = plated();
    s.scene.setCullingFrom(0);
    expect(s.scene.isMounted(s.board)).toBe(false);
    s.style("background-color", null);
    expect(s.plates()).toEqual([PLATE]);
  });
});

describe("hidden", () => {
  test("a hidden node is not displayed, whatever its own display; changes made meanwhile show after", () => {
    const { doc, frame } = fixture();
    const s = sceneOn(doc);
    s.run("setNodeProps", { nodeIds: [frame], hidden: true });
    const target = element(s.container, frame);
    expect(target.hasAttribute("hidden")).toBe(false);
    expect(target.style.getPropertyValue("display")).toBe("none");
    expect(target.style.getPropertyPriority("display")).toBe("important");
    s.run("setStyles", {
      nodeIds: [frame],
      declarations: [{ property: "background-color", value: "#ff0000" }],
    });
    expect(target.style.getPropertyValue("display")).toBe("none");
    s.run("setNodeProps", { nodeIds: [frame], hidden: false });
    expect(element(s.container, frame)).toBe(target);
    expect(target.getAttribute("style")).toBe(
      "background-color: #ff0000; display: flex; padding-bottom: 8px; padding-left: 8px; padding-right: 8px; padding-top: 8px",
    );
  });

  test("the subtree of a hidden node stays mounted and changes with it", () => {
    const { doc, frame } = fixture();
    const s = sceneOn(doc);
    s.run("setNodeProps", { nodeIds: [frame], hidden: true });
    const heading = Object.keys(doc.nodes).find((id) => doc.nodes[id]?.tag === "h1") as string;
    s.run("setText", { nodeId: heading, text: "Changed while hidden" });
    s.run("setNodeProps", { nodeIds: [frame], hidden: false });
    expect(element(s.container, heading).textContent).toBe("Changed while hidden");
    expect(describeScene(s.container)).toBe(describeScene(sceneOn(doc).container));
  });
});

describe("pages", () => {
  test("on open, the first page is shown", () => {
    const { doc, send } = fixture();
    const { container } = page();
    expect(createScene(container, doc).shownPage()).toBe(send);
  });

  test("with no page shown, a created page is shown", () => {
    const s = sceneOn();
    const pageId = s.run("createPage", { name: "Home" }).pageId as string;
    expect(s.scene.shownPage()).toBe(pageId);
    const board = s.run("createArtboard", { pageId, name: "A", width: 100, height: 100 }).nodeId;
    expect(elementsById(s.container).has(board as string)).toBe(true);
  });

  test("a page created while another is shown does not take over the scene", () => {
    const { doc, send } = fixture();
    const s = sceneOn(doc);
    s.run("createPage", { name: "Settings" });
    expect(s.scene.shownPage()).toBe(send);
  });

  test("showPage switches the scene; an unknown page is ignored", () => {
    const { doc, send, receive } = fixture();
    const s = sceneOn(doc);
    s.scene.showPage(receive);
    expect(s.scene.shownPage()).toBe(receive);
    expect(sceneRoot(s.container).children).toHaveLength(0);
    s.scene.showPage(send);
    expect(s.scene.shownPage()).toBe(send);
    s.scene.showPage("no-such-page");
    expect(s.scene.shownPage()).toBe(send);
  });

  test("when the shown page disappears, the first remaining page is shown, then the empty state", () => {
    const { doc } = fixture();
    const s = sceneOn(doc);
    const extra = s.run("createPage", { name: "Extra" }).pageId as string;
    s.scene.showPage(extra);
    s.undo();
    expect(s.scene.shownPage()).toBe(getPages(doc)[0] ?? null);

    const empty = sceneOn();
    const only = empty.run("createPage", { name: "Only" }).pageId;
    expect(empty.scene.shownPage()).toBe(only as string);
    empty.undo();
    expect(empty.scene.shownPage()).toBe(null);
    expect(describeScene(empty.container)).toBe("tokens \nempty true");
  });

  test("nodes changed on a page that is not shown leave the DOM alone", () => {
    const { doc, receive } = fixture();
    const s = sceneOn(doc);
    const recorder = recordMutations(s.window, s.container);
    s.run("createArtboard", { pageId: receive, name: "Elsewhere", width: 10, height: 10 });
    expect(recorder.take()).toEqual([]);
  });
});

test("undoing moves merged in one entry, which reverse nesting, rebuilds the right tree", () => {
  const s = sceneOn(createDocument(), { merge: true });
  const pageId = s.run("createPage", { name: "P" }).pageId as string;
  const frame = (parent: string) =>
    s.run("createNode", { parent, type: "Frame", tag: "div", name: "F" }).nodeId as string;
  const a = frame(pageId);
  const b = frame(a);
  const c = frame(b);
  s.undo();
  s.redo();
  // One history entry: B to the page, A into B, C into A. Undone, A holds B again, which holds C.
  s.run("moveNodes", { nodeIds: [b], parent: pageId });
  s.run("moveNodes", { nodeIds: [a], parent: b });
  s.run("moveNodes", { nodeIds: [c], parent: a });
  const fresh = () => describeScene(sceneOn(s.doc).container);
  expect(describeScene(s.container)).toBe(fresh());
  s.undo();
  expect(describeScene(s.container)).toBe(fresh());
  expect(element(s.container, c).parentElement).toBe(element(s.container, b));
  s.redo();
  expect(describeScene(s.container)).toBe(fresh());
});

test("reorder moves the fewest elements", () => {
  const { window, container } = page();
  const items = ["a", "b", "c", "d", "e"].map((name) => {
    const item = window.document.createElement("i");
    item.textContent = name;
    container.append(item as never);
    return item as unknown as Element;
  });
  const [a, b, c, d, e] = items as [Element, Element, Element, Element, Element];
  const recorder = recordMutations(window, container);
  reorder(container, [b, c, d, e, a]);
  expect(recorder.take()).toHaveLength(2);
  expect(container.textContent).toBe("bcdea");
  const again = recordMutations(window, container);
  reorder(container, [b, c, d, e, a]);
  expect(again.take()).toEqual([]);
  reorder(container, [e, d]);
  expect(container.textContent).toBe("ed");
});

/** A page with the frames asked for, made outside the history, and a scene merging commands. */
function merged(build: (frame: (parent: string) => string, pageId: string) => void) {
  const setup = editor();
  const pageId = setup.execute("createPage", { name: "P" }).output.pageId!;
  build(
    (parent) =>
      setup.execute("createNode", { parent, type: "Frame", tag: "div", name: "F" }).output.nodeId!,
    pageId,
  );
  const s = sceneOn(setup.session.document, { merge: true });
  const frame = (parent: string) =>
    s.run("createNode", { parent, type: "Frame", tag: "div", name: "F" }).nodeId!;
  const fresh = () => describeScene(sceneOn(s.doc).container);
  return { s, pageId, frame, fresh };
}

describe("merged entries that create, move and remove in one change", () => {
  test("an undo removing a frame whose child stays leaves no removed element in that child", () => {
    let d = "";
    let a = "";
    const { s, frame, fresh } = merged((make, pageId) => {
      a = make(pageId);
      d = make(make(a));
    });
    frame(d);
    const p = frame(a);
    s.run("moveNodes", { nodeIds: [d], parent: p });
    expect(describeScene(s.container)).toBe(fresh());
    s.undo();
    expect(describeScene(s.container)).toBe(fresh());
    expect(element(s.container, d).children).toHaveLength(0);
  });

  test("a redo moving an artboard into a frame it creates leaves no empty artboard slot", () => {
    let a = "";
    let d = "";
    const { s, frame, fresh } = merged((make, pageId) => {
      a = make(pageId);
      d = make(pageId);
    });
    const p = frame(a);
    s.run("moveNodes", { nodeIds: [d], parent: p });
    s.undo();
    expect(describeScene(s.container)).toBe(fresh());
    s.redo();
    expect(describeScene(s.container)).toBe(fresh());
    expect(sceneRoot(s.container).children).toHaveLength(1);
  });
});

describe("images", () => {
  const [first, second] = ASSETS;

  function withImage() {
    const s = sceneOn();
    const { pageId } = s.run("createPage", { name: "P" });
    const board = s.run("createArtboard", { pageId, name: "A", width: 200, height: 200 }).nodeId!;
    const [image] = s.run("insertHtml", {
      parent: board,
      html: `<img src="${first}" style="width: 40px; height: 30px; object-fit: cover">`,
    }).nodeIds as unknown as string[];
    return { s, image: image as string };
  }

  test("an Image mounts as an `img` with its source, an empty `alt` and its styles", () => {
    const { s, image } = withImage();
    const found = element(s.container, image);
    expect(found.localName).toBe("img");
    expect(found.getAttribute("src")).toBe(first);
    expect(found.getAttribute("alt")).toBe("");
    expect(found.getAttribute("style")).toBe("height: 30px; object-fit: cover; width: 40px");
    expect(found.childNodes.length).toBe(0);
  });

  test("setImageSource changes the attribute in place: the element stays the same object", () => {
    const { s, image } = withImage();
    const before = element(s.container, image);
    const recorder = recordMutations(s.window, s.container);
    s.run("setImageSource", { nodeId: image, src: second });
    expect(recorder.take()).toEqual([`${image}: attribute src`]);
    expect(element(s.container, image)).toBe(before);
    expect(before.getAttribute("src")).toBe(second);
  });

  test("a failed load marks the element for the placeholder, a later successful load clears it", () => {
    const { s, image } = withImage();
    const found = element(s.container, image);
    expect(found.hasAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe(false);
    found.dispatchEvent(new s.window.Event("error") as unknown as Event);
    expect(found.hasAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe(true);
    s.run("setImageSource", { nodeId: image, src: second });
    found.dispatchEvent(new s.window.Event("load") as unknown as Event);
    expect(found.hasAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe(false);
  });

  test("a missing image is marked `unsized` while it lacks a width or a height, kept in step", () => {
    const { s, image } = withImage();
    const found = element(s.container, image);
    found.dispatchEvent(new s.window.Event("error") as unknown as Event);
    // Sized in both dimensions: Chrome keeps its box, the placeholder only paints.
    expect(found.getAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe("");
    const set = (property: string, value: string | null) =>
      s.run("setStyles", { nodeIds: [image], declarations: [{ property, value }] });
    set("height", null);
    expect(found.getAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe("unsized");
    set("height", "auto");
    expect(found.getAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe("unsized");
    set("height", "50%");
    expect(found.getAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe("");
    found.dispatchEvent(new s.window.Event("load") as unknown as Event);
    set("height", null);
    expect(found.hasAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe(false);
  });

  test("an element replaced for a new tag becomes a watched Image, if the node is one now", () => {
    // No command changes a tag or a type: the document is edited directly, as a later one might.
    const s = sceneOn();
    const { pageId } = s.run("createPage", { name: "P" });
    const board = s.run("createArtboard", { pageId, name: "A", width: 200, height: 200 }).nodeId!;
    const leaf = s.run("createNode", {
      parent: board,
      type: "Frame",
      tag: "div",
      name: "L",
    }).nodeId!;
    const { name, styles, hidden, locked } = s.doc.nodes[leaf]!;
    s.doc.nodes[leaf] = { type: "Image", tag: "img", src: first, name, styles, hidden, locked };
    s.scene.applyPatches([{ op: "update", path: ["nodes", leaf, "type"], value: "Image" }]);
    const found = element(s.container, leaf);
    expect(found.localName).toBe("img");
    expect(found.getAttribute("alt")).toBe("");
    expect(found.getAttribute("src")).toBe(first);
    found.dispatchEvent(new s.window.Event("error") as unknown as Event);
    expect(found.hasAttribute(MISSING_IMAGE_ATTRIBUTE)).toBe(true);
  });

  test("an Image restored by undo mounts again with its source", () => {
    const { s, image } = withImage();
    s.run("deleteNodes", { nodeIds: [image] });
    expect(s.container.querySelector("img")).toBeNull();
    s.undo();
    expect(element(s.container, image).getAttribute("src")).toBe(first);
  });
});

const SVG_NS = "http://www.w3.org/2000/svg";

/** A scene with one artboard holding the Svg that `html` inserts. */
function withIcon(html: string = SVG_ICONS.gradient) {
  const s = sceneOn();
  const { pageId } = s.run("createPage", { name: "P" });
  const board = s.run("createArtboard", { pageId, name: "A", width: 200, height: 200 }).nodeId!;
  const [icon] = s.run("insertHtml", { parent: board, html }).nodeIds as unknown as string[];
  return { s, board, icon: icon as string };
}

describe("svg", () => {
  test("an Svg mounts as an `svg` in the SVG namespace, its markup built as SVG elements", () => {
    const { s, icon } = withIcon(
      `<svg style="width: 20px; color: #3366ff" viewBox="0 0 20 20"><g fill="currentColor"><title>Dot</title><circle r="4"/></g></svg>`,
    );
    const found = element(s.container, icon);
    expect(found.namespaceURI).toBe(SVG_NS);
    expect(found.localName).toBe("svg");
    expect(found.getAttributeNames().toSorted()).toEqual(["data-od-id", "style", "viewBox"]);
    expect(found.getAttribute("viewBox")).toBe("0 0 20 20");
    expect(found.getAttribute("style")).toBe("color: #3366ff; width: 20px");
    const inner = Array.from(found.querySelectorAll("*"));
    expect(inner.map((child) => [child.namespaceURI, child.localName])).toEqual([
      [SVG_NS, "g"],
      [SVG_NS, "title"],
      [SVG_NS, "circle"],
    ]);
    expect(inner[1]?.textContent).toBe("Dot");
    expect(inner.every((child) => !child.hasAttribute("data-od-id"))).toBe(true);
  });

  test("a text and its parts mount in order, `xml:space` in the namespace Chrome reads it in", () => {
    const { s, icon } = withIcon(
      `<svg><text style="white-space: pre"> a &lt;b&gt; <tspan>c</tspan> d</text></svg>`,
    );
    const text = element(s.container, icon).querySelector("text");
    expect(
      Array.from(text?.childNodes ?? [], (child) => [child.nodeName, child.textContent]),
    ).toEqual([
      ["#text", " a <b> "],
      ["tspan", "c"],
      ["#text", " d"],
    ]);
    expect(text?.getAttributeNS("http://www.w3.org/XML/1998/namespace", "space")).toBe("preserve");
  });

  test("IDs and their references are scoped to the node: two copies of an icon never share one", () => {
    const { s, board, icon } = withIcon();
    const [copy] = s.run("insertHtml", { parent: board, html: SVG_ICONS.gradient })
      .nodeIds as unknown as string[];
    for (const id of [icon, copy as string]) {
      const found = element(s.container, id);
      const prefix = svgIdPrefix(id);
      expect(found.querySelector("linearGradient")?.getAttribute("id")).toBe(`${prefix}g`);
      expect(found.querySelector("rect")?.getAttribute("fill")).toBe(`url(#${prefix}g)`);
    }
    expect(svgIdPrefix(icon)).not.toBe(svgIdPrefix(copy as string));
    // The document keeps the markup as written.
    expect((s.doc.nodes[icon] as { markup: string }).markup).toContain('id="g"');
  });

  test("a style change leaves the markup's elements in place", () => {
    const { s, icon } = withIcon();
    const before = Array.from(element(s.container, icon).querySelectorAll("*"));
    const recorder = recordMutations(s.window, s.container);
    s.run("setStyles", { nodeIds: [icon], declarations: [{ property: "color", value: "red" }] });
    expect(recorder.take()).toEqual([`${icon}: attribute style`]);
    expect(Array.from(element(s.container, icon).querySelectorAll("*"))).toEqual(before);
  });

  test("a markup change replaces the content and the root attributes, on the same element", () => {
    const { s, icon } = withIcon();
    const found = element(s.container, icon);
    s.run("setSvg", { nodeId: icon, markup: SVG_ICONS.fill });
    expect(element(s.container, icon)).toBe(found);
    expect(found.getAttributeNames().toSorted()).toEqual(["data-od-id", "fill", "viewBox"]);
    expect(found.getAttribute("fill")).toBe("currentColor");
    expect(Array.from(found.querySelectorAll("*"), (child) => child.localName)).toEqual(["circle"]);
    s.undo();
    expect(found.getAttributeNames().toSorted()).toEqual([
      "data-od-id",
      "height",
      "viewBox",
      "width",
    ]);
    expect(found.querySelector("linearGradient")?.getAttribute("id")).toBe(`${svgIdPrefix(icon)}g`);
  });

  test("markup 400 000 elements wide mounts without overflowing the call stack", () => {
    const { s, icon } = withIcon();
    // Given as arguments, 250 000 overflow it. A million took 3 GB of memory (#77).
    const count = 400_000;
    s.run("setSvg", { nodeId: icon, markup: `<svg>${"<g></g>".repeat(count)}</svg>` });
    expect(element(s.container, icon).childNodes).toHaveLength(count);
  }, 60_000);

  test("a hidden Svg is not displayed; one restored by undo mounts again with its markup", () => {
    const { s, icon } = withIcon();
    s.run("setNodeProps", { nodeIds: [icon], hidden: true });
    expect(element(s.container, icon).getAttribute("style")).toBe("display: none !important");
    s.run("deleteNodes", { nodeIds: [icon] });
    expect(s.container.querySelector("svg")).toBeNull();
    s.undo();
    expect(element(s.container, icon).querySelector("rect")).not.toBeNull();
  });

  test("an element replaced for a new tag becomes an svg, or an HTML element again", () => {
    // No command changes a tag or a type: the document is edited directly, as a later one might.
    const { s, icon } = withIcon();
    const { name, styles, hidden, locked } = s.doc.nodes[icon]!;
    s.doc.nodes[icon] = { type: "Frame", tag: "div", name, styles, hidden, locked };
    s.scene.applyPatches([{ op: "update", path: ["nodes", icon, "type"], value: "Frame" }]);
    const asFrame = element(s.container, icon);
    expect([asFrame.namespaceURI, asFrame.localName]).toEqual([
      "http://www.w3.org/1999/xhtml",
      "div",
    ]);
    expect(asFrame.childNodes.length).toBe(0);
    expect(asFrame.getAttributeNames()).toEqual(["data-od-id"]);
    const markup = `<svg fill="currentColor" viewBox="0 0 16 16"><circle r="6"></circle></svg>`;
    s.doc.nodes[icon] = { type: "Svg", tag: "svg", markup, name, styles, hidden, locked };
    s.scene.applyPatches([{ op: "update", path: ["nodes", icon, "type"], value: "Svg" }]);
    const asSvg = element(s.container, icon);
    expect([asSvg.namespaceURI, asSvg.getAttribute("fill")]).toEqual([SVG_NS, "currentColor"]);
    expect(Array.from(asSvg.children, (child) => child.localName)).toEqual(["circle"]);
  });
});
