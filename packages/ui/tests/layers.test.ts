import { describe, expect, test } from "bun:test";
import { canonicalJson, getChildren } from "@opendesign/core";
import { h, options, render } from "preact";
import { LAYER_OVERSCAN, LAYER_ROW_HEIGHT, Layers } from "../src/layers.tsx";
import { Pages } from "../src/panels.tsx";
import { page, panelHost, settle } from "./helpers.ts";

type Panels = ReturnType<typeof panelHost>;

const HEIGHT = 240;

function mountLayers(p: Panels, height = HEIGHT) {
  const { window, container } = page();
  render(h(Layers, { host: p.host, height }), container);
  const tree = () => container.querySelector<HTMLElement>(".od-layers-tree")!;
  const rows = () => Array.from(container.querySelectorAll<HTMLElement>(".od-layer-row"));
  const row = (id: string) => container.querySelector<HTMLElement>(`[data-layer-id="${id}"]`);
  const names = () => rows().map((one) => one.querySelector(".od-layer-name")?.textContent);
  /** Index of `id`'s row, read from where it is drawn. */
  const indexOf = (id: string) => Number.parseFloat(row(id)!.style.top) / LAYER_ROW_HEIGHT;
  const pointer = (type: string, target: Element, clientY: number, init: object = {}) =>
    target.dispatchEvent(
      new window.PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: type === "pointerup" ? 0 : 1,
        pointerId: 1,
        clientX: 20,
        clientY,
        ...init,
      }) as unknown as Event,
    );
  /** Presses row `id` and releases it at `toY` (a click when it is the row's own middle). */
  const drag = async (id: string, toY: number, init: object = {}) => {
    const fromY = indexOf(id) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2;
    pointer("pointerdown", row(id)!, fromY, init);
    if (toY !== fromY) {
      pointer("pointermove", tree(), toY, init);
      await settle();
    }
  };
  const release = (y: number) => pointer("pointerup", tree(), y);
  const click = async (id: string, init: object = {}) => {
    await drag(id, indexOf(id) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2, init);
    release(indexOf(id) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2);
    await settle();
  };
  const key = (name: string, target: Element = tree()) => {
    const event = new window.KeyboardEvent("keydown", {
      key: name,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event as unknown as Event);
    return event.defaultPrevented;
  };
  return { window, container, tree, rows, row, names, indexOf, pointer, drag, release, click, key };
}

/** A page with artboard A holding frame F (text T, frame G), a `p` frame P and a locked frame L. */
function small() {
  const p = panelHost();
  const pageId = p.execute("createPage", { name: "Page" }).pageId!;
  const a = p.execute("createArtboard", { pageId, name: "A", width: 100, height: 100 }).nodeId!;
  const node = (parent: string, name: string, type = "Frame", tag = "div") =>
    p.execute("createNode", { parent, type, tag, name, ...(type === "Text" ? { text: "x" } : {}) })
      .nodeId!;
  const f = node(a, "F");
  const t = node(f, "T", "Text", "span");
  const g = node(f, "G");
  const para = node(a, "P", "Frame", "p");
  const l = node(a, "L");
  p.execute("setNodeProps", { nodeIds: [l], locked: true });
  return { ...p, pageId, a, f, t, g, para, l };
}

function mountPages(p: Panels) {
  const { window, container } = page();
  render(h(Pages, { host: p.host }), container);
  const names = () =>
    Array.from(container.querySelectorAll(".od-page-name"), (button) => button.textContent);
  const item = (i: number) => container.querySelectorAll<HTMLElement>(".od-page")[i]!;
  return { window, container, names, item };
}

describe("virtualization", () => {
  test("a 5,000-node page puts a bounded number of rows in the DOM; one change, one row", async () => {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "Big" }).pageId!;
    const board = p.execute("createArtboard", {
      pageId,
      name: "Board",
      width: 10,
      height: 10,
    }).nodeId!;
    const html = Array.from({ length: 4999 }, (_, i) => `<div data-od-name="Cell ${i}"></div>`);
    p.execute("insertHtml", { parent: board, html: html.join("") });
    const cells = getChildren(p.doc, board);
    expect(cells).toHaveLength(4999);
    const m = mountLayers(p);
    await settle();
    expect(m.names()).toEqual(["Board"]);

    m.row(board)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    const bound = Math.ceil(HEIGHT / LAYER_ROW_HEIGHT) + 2 * LAYER_OVERSCAN + 1;
    expect(m.rows().length).toBeGreaterThan(0);
    expect(m.rows().length).toBeLessThanOrEqual(bound);
    expect(m.container.querySelector<HTMLElement>(".od-layers-content")!.style.height).toBe(
      `${5000 * LAYER_ROW_HEIGHT}px`,
    );

    // Scrolled to the middle: the rows there, still bounded.
    m.tree().scrollTop = 2500 * LAYER_ROW_HEIGHT;
    m.tree().dispatchEvent(new m.window.Event("scroll") as unknown as Event);
    await settle();
    expect(m.rows().length).toBeLessThanOrEqual(bound);
    expect(m.names()[0]).toBe(`Cell ${2500 - LAYER_OVERSCAN - 1}`);

    // A rename touches the renamed node's row only; a change to a node out of view, nothing.
    const shown = cells[2500]!;
    const records: { target: unknown }[] = [];
    const observer = new m.window.MutationObserver((list) => records.push(...list));
    observer.observe(m.container as never, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    p.execute("setNodeProps", { nodeIds: [shown], name: "Renamed" });
    p.execute("setNodeProps", { nodeIds: [cells[10]!], name: "Far away" });
    await settle();
    records.push(...observer.takeRecords());
    const touched = records.map((record) => {
      const target = record.target as unknown as Node;
      const element = (target.nodeType === 1 ? target : target.parentNode) as Element;
      return element.closest("[data-layer-id]")?.getAttribute("data-layer-id") ?? "outside";
    });
    observer.disconnect();
    expect(touched.length).toBeGreaterThan(0);
    expect(new Set(touched)).toEqual(new Set([shown]));
    expect(m.row(shown)!.querySelector(".od-layer-name")!.textContent).toBe("Renamed");

    // A node selected on the canvas far below shows: scrolled to, selected.
    const far = cells[4900]!;
    p.selection.value = [far];
    await settle();
    expect(m.row(far)?.getAttribute("aria-selected")).toBe("true");
    expect(m.rows().length).toBeLessThanOrEqual(bound);
  });
});

/** Each shown row's name, `~` before a derived one, and its icon. */
const shown = (m: ReturnType<typeof mountLayers>) =>
  m.rows().map((row) => {
    const name = row.querySelector<HTMLElement>(".od-layer-name")!;
    const icon = row.querySelector<HTMLElement>(".od-layer-icon")!.dataset;
    return `${name.dataset.derived === undefined ? "" : "~"}${name.textContent} [${icon.layout ?? icon.type}]`;
  });

describe("names (#170)", () => {
  /** As the "Change" screens ported from Paper: most of their layers have no name. */
  const CHANGE =
    `<div data-od-name="Source" style="display: flex">` +
    `<div style="background-color: #eee"></div>` +
    `<div style="display: flex"><span>€</span><input><p>1 EUR = 1,0827 USD</p></div>` +
    `<button style="display: flex"><svg viewBox="0 0 1 1"><title>Swap</title><path d="M0 0h1"/></svg></button>` +
    `<svg viewBox="0 0 1 1"><path d="M0 0h1"/></svg></div>`;

  async function change() {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "Page" }).pageId!;
    const board = p.execute("createArtboard", {
      pageId,
      name: "Change",
      width: 400,
      height: 800,
    }).nodeId!;
    p.execute("insertHtml", { parent: board, html: CHANGE });
    const m = mountLayers(p);
    await settle();
    const expandAll = async () => {
      for (const toggle of m.container.querySelectorAll<HTMLElement>('[aria-label="Expand"]')) {
        if (!toggle.hidden) toggle.click();
      }
      await settle();
    };
    // The board, the row in it, then what that holds.
    await expandAll();
    await expandAll();
    await expandAll();
    const idOf = (name: string) =>
      m.rows().find((row) => row.querySelector(".od-layer-name")!.textContent === name)!.dataset
        .layerId!;
    return { p, m, idOf };
  }

  test("layers with no name say what they are, muted, with an icon per kind", async () => {
    const { m } = await change();
    expect(shown(m)).toEqual([
      "Change [Artboard]",
      "Source [columns]",
      "~Rectangle [none]",
      "~Frame [columns]",
      "~€ [Text]",
      "~1 EUR = 1,0827 USD [Text]",
      "~Button [Button]",
      "~Swap [Svg]",
      "~Icon [Svg]",
    ]);
  });

  test("a derived name follows its layer, until a rename", async () => {
    const { p, m, idOf } = await change();
    const [text, box] = [idOf("€"), idOf("Rectangle")];
    const name = (id: string) => m.row(id)!.querySelector<HTMLElement>(".od-layer-name")!;
    p.execute("setText", { nodeId: text, text: "$" });
    await settle();
    expect(name(text).textContent).toBe("$");
    // The box is named after what it holds: a layer moved into it, and out again.
    p.execute("moveNodes", { nodeIds: [text], parent: box });
    await settle();
    expect(name(box).textContent).toBe("Frame");
    p.execute("deleteNodes", { nodeIds: [text] });
    await settle();
    expect(name(box).textContent).toBe("Rectangle");

    name(box).dispatchEvent(new m.window.MouseEvent("dblclick", { bubbles: true }) as never);
    await settle();
    // Left as it was, the field names nothing.
    const field = () => m.container.querySelector<HTMLInputElement>(".od-rename")!;
    expect(field().value).toBe("Rectangle");
    m.key("Enter", field());
    await settle();
    expect(p.doc.nodes[box]?.name).toBeUndefined();
    name(box).dispatchEvent(new m.window.MouseEvent("dblclick", { bubbles: true }) as never);
    await settle();
    field().value = "Flag";
    m.key("Enter", field());
    await settle();
    expect(name(box).textContent).toBe("Flag");
    expect(name(box).dataset.derived).toBeUndefined();
    p.execute("setNodeProps", { nodeIds: [box], hidden: true });
    expect(p.doc.nodes[box]?.name).toBe("Flag");
  });
});

describe("type icons", () => {
  test("a top-level node has the artboard's icon only when it is a frame", async () => {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "Page" }).pageId!;
    p.execute("createArtboard", { pageId, name: "Board", width: 100, height: 100 });
    // As the `T` tool does off every artboard.
    p.execute("createNode", { parent: pageId, type: "Text", tag: "p", name: "Title", text: "x" });
    p.execute("insertHtml", {
      parent: pageId,
      html:
        `<img data-od-name="Photo" src="asset://${"0".repeat(64)}" alt="">` +
        `<svg data-od-name="Logo" viewBox="0 0 1 1"><path d="M0 0h1"/></svg>`,
    });
    const m = mountLayers(p);
    await settle();
    expect(
      m
        .rows()
        .map((row) => [
          row.querySelector(".od-layer-name")!.textContent,
          row.querySelector<HTMLElement>(".od-layer-icon")!.dataset.type,
        ]),
    ).toEqual([
      ["Board", "Artboard"],
      ["Title", "Text"],
      ["Photo", "Image"],
      ["Logo", "Svg"],
    ]);
  });

  test("a frame's icon shows its layout, and follows it without rendering the row again", async () => {
    const s = small();
    s.selection.value = [s.g];
    const m = mountLayers(s);
    await settle();
    const icon = (id: string) => m.row(id)!.querySelector<HTMLElement>(".od-layer-icon")!;
    const style = (property: string, value: string) =>
      s.execute("setStyles", { nodeIds: [s.g], declarations: [{ property, value }] });
    // The artboard is a vertical stack too: it keeps the artboard's own.
    expect([icon(s.a).dataset.type, icon(s.a).dataset.layout]).toEqual(["Artboard", undefined]);
    const layouts = [icon(s.g).dataset.layout];
    const drawn = [icon(s.g).innerHTML];
    for (const [property, value] of [
      ["display", "flex"],
      ["flex-direction", "column"],
      ["display", "grid"],
    ] as const) {
      style(property, value);
      // oxlint-disable-next-line no-await-in-loop -- one change after the other
      await settle();
      layouts.push(icon(s.g).dataset.layout);
      drawn.push(icon(s.g).innerHTML);
    }
    expect(layouts).toEqual(["none", "columns", "rows", "grid"]);
    expect(new Set(drawn).size).toBe(4);

    // A layout renders the icon and nothing else; a style that is no layout, nothing. Read from
    // what is rendered, not from the DOM: a row rendered again as it was leaves no trace there.
    const rendered = async (property: string, value: string) => {
      const classes: unknown[] = [];
      const before = options.vnode;
      options.vnode = (vnode) => {
        before?.(vnode);
        if (typeof vnode.type === "string") classes.push((vnode.props as { class?: string }).class);
      };
      try {
        style(property, value);
        await settle();
      } finally {
        options.vnode = before;
      }
      return classes;
    };
    const layout = await rendered("display", "flex");
    expect(layout).toContain("od-layer-icon");
    expect(layout).not.toContain("od-layer-row");
    expect(await rendered("color", "#ff0000")).toEqual([]);
  });
});

describe("selection", () => {
  test("a node selected on the canvas opens its ancestors and is selected in the tree", async () => {
    const s = small();
    const m = mountLayers(s);
    await settle();
    expect(m.names()).toEqual(["A"]);
    s.selection.value = [s.t];
    await settle();
    expect(m.names()).toEqual(["A", "F", "T", "G", "P", "L"]);
    expect(m.row(s.t)!.getAttribute("aria-selected")).toBe("true");
    expect(m.row(s.f)!.getAttribute("aria-selected")).toBe("false");
  });

  test("a click selects a row on the canvas; Shift adds or removes; a locked row is not selected", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    await m.click(s.f);
    expect(s.selection.value).toEqual([s.f]);
    await m.click(s.g, { shiftKey: true });
    expect(s.selection.value).toEqual([s.f, s.g]);
    await m.click(s.f, { shiftKey: true });
    expect(s.selection.value).toEqual([s.g]);
    await m.click(s.l);
    expect(s.selection.value).toEqual([s.g]);
    expect(m.row(s.l)!.hasAttribute("data-cursor")).toBe(true);
  });
});

describe("keyboard", () => {
  test("arrows move and open, Enter renames, Delete deletes; the canvas never sees those keys", async () => {
    const s = small();
    const m = mountLayers(s);
    await settle();
    expect(m.key("ArrowDown")).toBe(true);
    await settle();
    expect(s.selection.value).toEqual([s.a]);
    m.key("ArrowRight");
    await settle();
    expect(m.names()).toEqual(["A", "F", "P", "L"]);
    m.key("ArrowDown");
    await settle();
    expect(s.selection.value).toEqual([s.f]);
    m.key("ArrowLeft");
    await settle();
    expect(s.selection.value).toEqual([s.a]);
    m.key("ArrowDown");
    await settle();

    expect(m.key("Enter")).toBe(true);
    await settle();
    const input = m.container.querySelector<HTMLInputElement>(".od-rename")!;
    expect(input.value).toBe("F");
    input.value = "Frame";
    // The text field's keys are its own: the tree does not take them.
    expect(m.key("ArrowDown", input)).toBe(false);
    m.key("Enter", input);
    await settle();
    expect(s.doc.nodes[s.f]!.name).toBe("Frame");
    expect(s.runs.at(-1)).toEqual({
      name: "setNodeProps",
      input: { nodeIds: [s.f], name: "Frame" },
    });
    expect(m.row(s.f)!.querySelector(".od-layer-name")!.textContent).toBe("Frame");

    // Escape keeps the name.
    m.key("F2");
    await settle();
    const again = m.container.querySelector<HTMLInputElement>(".od-rename")!;
    again.value = "Nope";
    m.key("Escape", again);
    await settle();
    expect(s.doc.nodes[s.f]!.name).toBe("Frame");

    expect(m.key("Delete")).toBe(true);
    await settle();
    expect(Object.hasOwn(s.doc.nodes, s.f)).toBe(false);
    expect(m.names()).toEqual(["A", "P", "L"]);
  });

  test("an empty name is refused with a message, and the name stays", async () => {
    const s = small();
    s.selection.value = [s.f];
    const m = mountLayers(s);
    await settle();
    m.row(s.f)!
      .querySelector(".od-layer-name")!
      .dispatchEvent(new m.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event);
    await settle();
    const input = m.container.querySelector<HTMLInputElement>(".od-rename")!;
    input.value = "";
    m.key("Enter", input);
    await settle();
    expect(s.doc.nodes[s.f]!.name).toBe("F");
    expect(m.container.querySelector(".od-panel-message")?.textContent).toContain("empty");
  });
});

describe("hidden and locked", () => {
  test("the toggles hide and lock a node as the human; a hidden node leaves the selection", async () => {
    const s = small();
    s.selection.value = [s.f];
    const m = mountLayers(s);
    await settle();
    const [hide, lock] = Array.from(
      m.row(s.f)!.querySelectorAll<HTMLButtonElement>(".od-layer-flag"),
    );
    hide!.click();
    await settle();
    expect(s.doc.nodes[s.f]!.hidden).toBe(true);
    expect(m.row(s.f)!.hasAttribute("data-hidden")).toBe(true);
    expect(s.selection.value).toEqual([]);
    lock!.click();
    await settle();
    expect(s.doc.nodes[s.f]!.locked).toBe(true);
    expect(s.runs.map((run) => run.name)).toEqual(["setNodeProps", "setNodeProps"]);
  });
});

describe("drag", () => {
  test("a row dropped into a frame moves there with moveNodes", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    const into = m.indexOf(s.para) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2;
    await m.drag(s.t, into);
    expect(m.row(s.para)!.hasAttribute("data-drop-into")).toBe(true);
    m.release(into);
    await settle();
    expect(s.runs.at(-1)).toEqual({
      name: "moveNodes",
      input: { nodeIds: [s.t], parent: s.para, index: 0 },
    });
    expect(s.doc.relations[s.t]!.parent).toBe(s.para);
  });

  test("a drop the nesting rule refuses is not offered: its reason shows, the release changes nothing", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    const before = canonicalJson(s.doc);
    const into = m.indexOf(s.para) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2;
    await m.drag(s.g, into);
    expect(m.tree().getAttribute("data-dragging")).toBe("refused");
    expect(m.row(s.para)!.hasAttribute("data-drop-into")).toBe(false);
    expect(m.container.querySelector(".od-layers-refusal")?.textContent).toContain("`p`");
    m.release(into);
    await settle();
    expect(s.runs).toEqual([]);
    expect(canonicalJson(s.doc)).toBe(before);
    expect(m.container.querySelector(".od-layers-refusal")).toBe(null);
  });

  test("Escape cancels a drag; a locked row does not drag", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    const below = (m.indexOf(s.l) + 1) * LAYER_ROW_HEIGHT + 2;
    await m.drag(s.g, below);
    expect(m.container.querySelector(".od-layers-drop-line")).not.toBe(null);
    m.key("Escape");
    await settle();
    m.release(below);
    await settle();
    expect(s.runs).toEqual([]);
    await m.drag(s.l, 2);
    m.release(2);
    await settle();
    expect(s.runs).toEqual([]);
  });
});

test("a press released outside the tree never becomes a drag", async () => {
  const s = small();
  s.selection.value = [s.t];
  const m = mountLayers(s);
  await settle();
  const from = m.indexOf(s.g) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2;
  m.pointer("pointerdown", m.row(s.g)!, from);
  // The release happened elsewhere: the pointer comes back with no button down.
  m.pointer("pointermove", m.tree(), from + 3 * LAYER_ROW_HEIGHT, { buttons: 0 });
  await settle();
  expect(m.tree().hasAttribute("data-dragging")).toBe(false);
  m.release(from + 3 * LAYER_ROW_HEIGHT);
  await settle();
  expect(s.runs).toEqual([]);
});

describe("pages", () => {
  test("add, switch, rename, delete; a page an agent creates does not take over", async () => {
    const p = panelHost();
    const first = p.execute("createPage", { name: "Home" }).pageId!;
    const m = mountPages(p);
    expect(m.names()).toEqual(["Home"]);
    m.container.querySelector<HTMLButtonElement>(".od-panel-action")!.click();
    await settle();
    expect(m.names()).toEqual(["Home", "Page 2"]);
    const second = getChildrenPages(p)[1]!;
    expect(p.shownPage.value).toBe(second);
    expect(m.item(1).getAttribute("aria-current")).toBe("page");
    expect([0, 1].map((i) => m.item(i).querySelector(".od-page-check") !== null)).toEqual([
      false,
      true,
    ]);

    // An agent's page is listed; the shown page stays.
    p.execute("createPage", { name: "Agent" });
    await settle();
    expect(m.names()).toEqual(["Home", "Page 2", "Agent"]);
    expect(p.shownPage.value).toBe(second);

    // A click (press and release) shows a page.
    const pointer = (type: string, target: Element, clientY: number) =>
      target.dispatchEvent(
        new m.window.PointerEvent(type, {
          bubbles: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          pointerId: 1,
          clientY,
        }) as unknown as Event,
      );
    pointer("pointerdown", m.item(0), 10);
    pointer("pointerup", m.item(0), 10);
    await settle();
    expect(p.shownPage.value).toBe(first);

    m.item(0)
      .querySelector(".od-page-name")!
      .dispatchEvent(new m.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event);
    await settle();
    const input = m.container.querySelector<HTMLInputElement>(".od-rename")!;
    input.value = "Start";
    input.dispatchEvent(
      new m.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(m.names()).toEqual(["Start", "Page 2", "Agent"]);

    m.item(2).querySelector<HTMLButtonElement>(".od-page-delete")!.click();
    await settle();
    expect(m.names()).toEqual(["Start", "Page 2"]);
    expect(p.runs.map((run) => run.name)).toEqual(["createPage", "renamePage", "deletePage"]);
  });

  test("a page dragged below the others moves last", async () => {
    const p = panelHost();
    for (const name of ["One", "Two", "Three"]) p.execute("createPage", { name });
    const m = mountPages(p);
    const items = Array.from(m.container.querySelectorAll<HTMLElement>(".od-page"));
    items.forEach((item, i) => {
      item.getBoundingClientRect = () => ({ top: i * 24, height: 24 }) as DOMRect;
    });
    const pointer = (type: string, clientY: number) =>
      items[0]!.dispatchEvent(
        new m.window.PointerEvent(type, {
          bubbles: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          pointerId: 1,
          clientY,
        }) as unknown as Event,
      );
    pointer("pointerdown", 10);
    pointer("pointermove", 80);
    await settle();
    expect(items[2]!.getAttribute("data-drop")).toBe("after");
    pointer("pointerup", 80);
    await settle();
    expect(m.names()).toEqual(["Two", "Three", "One"]);
    expect(p.runs.at(-1)?.name).toBe("movePage");
  });
});

function getChildrenPages(p: Panels): string[] {
  return p.host.store.pages.peek().map((row) => row.id);
}

describe("review fixes", () => {
  test("Delete never removes a node the tree no longer shows (moved to another page)", async () => {
    const s = small();
    const other = s.execute("createPage", { name: "Other" }).pageId!;
    s.selection.value = [s.g];
    const m = mountLayers(s);
    await settle();
    // An agent moves G to another page: it leaves the selection and the tree.
    s.execute("moveNodes", { nodeIds: [s.g], parent: other });
    await settle();
    expect(s.selection.value).toEqual([]);
    m.key("Delete");
    await settle();
    expect(Object.hasOwn(s.doc.nodes, s.g)).toBe(true);
    expect(s.runs).toEqual([]);
  });

  test("a dragged node an agent deletes or locks ends the drag; nothing moves", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    const below = (m.indexOf(s.l) + 1) * LAYER_ROW_HEIGHT + 2;
    await m.drag(s.g, below);
    s.execute("deleteNodes", { nodeIds: [s.g] });
    m.pointer("pointermove", m.tree(), below + 1);
    await settle();
    expect(m.tree().hasAttribute("data-dragging")).toBe(false);
    m.release(below + 1);
    await settle();
    expect(s.runs).toEqual([]);

    await m.drag(s.t, below);
    s.execute("setNodeProps", { nodeIds: [s.t], locked: true });
    await settle();
    m.release(below);
    await settle();
    expect(s.runs).toEqual([]);
    expect(s.doc.relations[s.t]!.parent).toBe(s.f);
  });

  test("the tree takes its navigation keys even when they do nothing, so the canvas never nudges", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    // T is a leaf: Right does nothing in the tree, and must not reach the canvas.
    expect(m.key("ArrowRight")).toBe(true);
    m.key("End");
    await settle();
    expect(m.key("ArrowDown")).toBe(true);
  });

  test("a row selected far below scrolls the tree once its content is tall enough", async () => {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "Big" }).pageId!;
    const board = p.execute("createArtboard", {
      pageId,
      name: "Board",
      width: 10,
      height: 10,
    }).nodeId!;
    const html = Array.from({ length: 300 }, (_, i) => `<div data-od-name="Cell ${i}"></div>`);
    p.execute("insertHtml", { parent: board, html: html.join("") });
    const cells = getChildren(p.doc, board);
    const m = mountLayers(p);
    await settle();
    // Chromium clamps `scrollTop` to the content's height at the time it is set.
    const tree = m.tree();
    const content = m.container.querySelector<HTMLElement>(".od-layers-content")!;
    let top = 0;
    Object.defineProperty(tree, "scrollTop", {
      get: () => top,
      set: (value: number) => {
        const max = Math.max(0, Number.parseFloat(content.style.height || "0") - HEIGHT);
        top = Math.min(max, Math.max(0, value));
      },
    });
    p.selection.value = [cells[290]!];
    await settle();
    const index = 291;
    expect(top).toBeGreaterThan(index * LAYER_ROW_HEIGHT - HEIGHT);
    expect(top).toBeLessThanOrEqual(index * LAYER_ROW_HEIGHT);
    expect(m.row(cells[290]!)).not.toBe(null);
  });

  test("a name being typed survives renders the tree makes meanwhile", async () => {
    const s = small();
    s.selection.value = [s.f];
    const m = mountLayers(s);
    await settle();
    m.key("Enter");
    await settle();
    const input = m.container.querySelector<HTMLInputElement>(".od-rename")!;
    input.value = "Half typed";
    s.working.value = new Map([[s.a, ["agent"]]]);
    s.execute("createNode", { parent: s.a, type: "Frame", tag: "div", name: "New" });
    await settle();
    expect(m.container.querySelector<HTMLInputElement>(".od-rename")?.value).toBe("Half typed");
  });

  test("collapsing the panel keeps the rows that were open", async () => {
    const s = small();
    s.selection.value = [s.t];
    const { container } = page();
    render(h(Layers, { host: s.host, height: HEIGHT }), container);
    await settle();
    const names = () =>
      Array.from(container.querySelectorAll(".od-layer-name"), (one) => one.textContent);
    expect(names()).toEqual(["A", "F", "T", "G", "P", "L"]);
    render(null, container);
    s.selection.value = [];
    render(h(Layers, { host: s.host, height: HEIGHT }), container);
    await settle();
    expect(names()).toEqual(["A", "F", "T", "G", "P", "L"]);
  });
});

describe("second review", () => {
  test("a row being renamed that scrolls out of view ends its rename, keeping the text typed", async () => {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "Big" }).pageId!;
    const board = p.execute("createArtboard", {
      pageId,
      name: "Board",
      width: 10,
      height: 10,
    }).nodeId!;
    const html = Array.from({ length: 300 }, (_, i) => `<div data-od-name="Cell ${i}"></div>`);
    p.execute("insertHtml", { parent: board, html: html.join("") });
    const cell = getChildren(p.doc, board)[0]!;
    p.selection.value = [cell];
    const m = mountLayers(p);
    await settle();
    m.key("Enter");
    await settle();
    m.container.querySelector<HTMLInputElement>(".od-rename")!.value = "Typed";
    m.tree().scrollTop = 200 * LAYER_ROW_HEIGHT;
    m.tree().dispatchEvent(new m.window.Event("scroll") as unknown as Event);
    await settle();
    expect(m.row(cell)).toBe(null);
    expect(p.doc.nodes[cell]!.name).toBe("Typed");
    m.tree().scrollTop = 0;
    m.tree().dispatchEvent(new m.window.Event("scroll") as unknown as Event);
    await settle();
    expect(m.container.querySelector(".od-rename")).toBe(null);
  });

  test("a rename open when the whole tree goes, with its document, changes nothing", async () => {
    const s = small();
    s.selection.value = [s.a];
    const m = mountLayers(s);
    await settle();
    m.key("Enter");
    await settle();
    m.container.querySelector<HTMLInputElement>(".od-rename")!.value = "Typed";
    render(null, m.container);
    await settle();
    expect(s.runs).toEqual([]);
    expect(s.doc.nodes[s.a]!.name).not.toBe("Typed");
  });

  test("Enter or F2 never renames a row the tree does not show", async () => {
    const s = small();
    s.selection.value = [s.t];
    const m = mountLayers(s);
    await settle();
    s.selection.value = [];
    // F, holding the cursor's row T, closes: T is no longer shown.
    m.row(s.f)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    m.key("Enter");
    await settle();
    m.row(s.f)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    expect(m.container.querySelector(".od-rename")).toBe(null);
  });

  test("a node inside a locked one does not drag", async () => {
    const s = small();
    s.execute("setNodeProps", { nodeIds: [s.f], locked: true });
    s.selection.value = [];
    const m = mountLayers(s);
    await settle();
    m.row(s.a)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    m.row(s.f)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    const below = (m.indexOf(s.l) + 1) * LAYER_ROW_HEIGHT + 2;
    await m.drag(s.g, below);
    m.release(below);
    await settle();
    expect(s.runs).toEqual([]);
    expect(s.doc.relations[s.g]!.parent).toBe(s.f);
  });

  test("another pointer's release does not end a row's press", async () => {
    const s = small();
    const m = mountLayers(s);
    await settle();
    const y = m.indexOf(s.a) * LAYER_ROW_HEIGHT + LAYER_ROW_HEIGHT / 2;
    m.pointer("pointerdown", m.row(s.a)!, y);
    m.pointer("pointerup", m.tree(), y, { pointerId: 2 });
    m.release(y);
    await settle();
    expect(s.selection.value).toEqual([s.a]);
  });

  test("the working mark shows on the artboard's row with the agents' names", async () => {
    const s = small();
    s.working.value = new Map([[s.a, ["claude", "codex"]]]);
    const m = mountLayers(s);
    await settle();
    expect(m.row(s.a)!.querySelector(".od-layer-working")?.textContent).toBe("claude, codex");
  });

  test("a page dragged onto the next page's row, or deleted meanwhile, behaves", async () => {
    const p = panelHost();
    for (const name of ["One", "Two", "Three"]) p.execute("createPage", { name });
    const m = mountPages(p);
    const items = Array.from(m.container.querySelectorAll<HTMLElement>(".od-page"));
    items.forEach((item, i) => {
      item.getBoundingClientRect = () => ({ top: i * 24, height: 24 }) as DOMRect;
    });
    const pointer = (type: string, target: Element, clientY: number, pointerId = 1) =>
      target.dispatchEvent(
        new m.window.PointerEvent(type, {
          bubbles: true,
          button: 0,
          buttons: type === "pointerup" ? 0 : 1,
          pointerId,
          clientY,
        }) as unknown as Event,
      );
    // Pressed on One's lower edge, moved onto Two's row: the drag is One's.
    pointer("pointerdown", items[0]!, 22);
    pointer("pointermove", items[1]!, 40);
    pointer("pointermove", items[2]!, 70);
    // Another pointer's release is not this drag's.
    pointer("pointerup", items[2]!, 70, 2);
    pointer("pointerup", items[2]!, 70);
    await settle();
    expect(m.names()).toEqual(["Two", "Three", "One"]);
    // A page an agent deletes during its drag: the drag ends, nothing refused is shown.
    const moved = Array.from(m.container.querySelectorAll<HTMLElement>(".od-page"));
    moved.forEach((item, i) => {
      item.getBoundingClientRect = () => ({ top: i * 24, height: 24 }) as DOMRect;
    });
    pointer("pointerdown", moved[0]!, 10);
    pointer("pointermove", moved[0]!, 40);
    await settle();
    expect(m.container.querySelector("[data-drop]")).not.toBe(null);
    p.execute("deletePage", { pageId: p.host.store.pages.peek()[0]!.id });
    await settle();
    expect(m.container.querySelector("[data-drop]")).toBe(null);
    pointer("pointerup", moved[0]!, 40);
    await settle();
    expect(m.names()).toEqual(["Three", "One"]);
    expect(m.container.querySelector(".od-panel-message")).toBe(null);
  });
});

describe("delta review", () => {
  test("a layer's rename field left untouched keeps an agent's newer name", async () => {
    const s = small();
    s.selection.value = [s.a];
    const m = mountLayers(s);
    await settle();
    m.key("Enter");
    await settle();
    s.execute("setNodeProps", { nodeIds: [s.a], name: "Agent" });
    await settle();
    m.key("Enter", m.container.querySelector(".od-rename")!);
    await settle();
    expect(s.doc.nodes[s.a]!.name).toBe("Agent");
    expect(s.runs).toEqual([]);
  });

  test("a page's rename field left untouched keeps an agent's newer name", async () => {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "One" }).pageId!;
    const m = mountPages(p);
    await settle();
    m.container
      .querySelector(".od-page-name")!
      .dispatchEvent(new m.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event);
    await settle();
    p.execute("renamePage", { pageId, name: "Agent" });
    await settle();
    const input = m.container.querySelector<HTMLInputElement>(".od-rename")!;
    input.dispatchEvent(
      new m.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(m.names()).toEqual(["Agent"]);
    expect(p.runs).toEqual([]);
  });

  test("a drag ends when an agent locks a dragged node, even with the pointer still", async () => {
    const s = small();
    s.selection.value = [];
    const m = mountLayers(s);
    await settle();
    m.row(s.a)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    m.row(s.f)!.querySelector<HTMLButtonElement>(".od-layer-toggle")!.click();
    await settle();
    const below = (m.indexOf(s.l) + 1) * LAYER_ROW_HEIGHT + 2;
    await m.drag(s.g, below);
    expect(m.tree().dataset.dragging).toBeDefined();
    s.execute("setNodeProps", { nodeIds: [s.f], locked: true });
    await settle();
    expect(m.tree().dataset.dragging).toBeUndefined();
    s.execute("setNodeProps", { nodeIds: [s.f], locked: false });
    await settle();
    m.release(below);
    await settle();
    expect(s.runs).toEqual([]);
    expect(s.doc.relations[s.g]!.parent).toBe(s.f);
  });

  test("F2 on a selected row scrolled out of view shows it and renames it there", async () => {
    const p = panelHost();
    const pageId = p.execute("createPage", { name: "Big" }).pageId!;
    const board = p.execute("createArtboard", {
      pageId,
      name: "Board",
      width: 10,
      height: 10,
    }).nodeId!;
    const html = Array.from({ length: 300 }, (_, i) => `<div data-od-name="Cell ${i}"></div>`);
    p.execute("insertHtml", { parent: board, html: html.join("") });
    const cell = getChildren(p.doc, board)[0]!;
    p.selection.value = [cell];
    const m = mountLayers(p);
    await settle();
    m.tree().scrollTop = 200 * LAYER_ROW_HEIGHT;
    m.tree().dispatchEvent(new m.window.Event("scroll") as unknown as Event);
    await settle();
    expect(m.row(cell)).toBe(null);
    m.key("F2");
    await settle();
    expect(m.row(cell)).not.toBe(null);
    expect(m.row(cell)!.querySelector(".od-rename")).not.toBe(null);
    expect(m.container.ownerDocument.activeElement?.classList.contains("od-rename")).toBe(true);
  });
});
