import { describe, expect, test } from "bun:test";
import {
  COMMAND_NAMES,
  createIdGenerator,
  type Document,
  executeCommand,
  type FontAdded,
  type FontFamilies,
  MVP_PROPERTIES,
  serializeDocument,
} from "@opendesign/core";
import { ASSETS, CSS_EXAMPLES } from "@opendesign/core/testing";
import { signal } from "@preact/signals";
import { Fragment, h, render } from "preact";
import { KEEPS_TEXT_ATTRIBUTE } from "../src/editor.ts";
import { Properties } from "../src/properties.tsx";
import { SECTIONS } from "../src/properties-model.ts";
import { TokensPanel } from "../src/tokens-panel.tsx";
import { page, panelHost, settle } from "./helpers.ts";

type Panels = ReturnType<typeof panelHost>;

/** A page with artboard A (flex) holding frames F and G and a text T. */
function setup() {
  const p = panelHost();
  const pageId = p.execute("createPage", { name: "Page" }).pageId!;
  const a = p.execute("createArtboard", { pageId, name: "A", width: 300, height: 200 }).nodeId!;
  // A row: a new artboard is a flex column (#122).
  p.execute("setStyles", {
    nodeIds: [a],
    declarations: [{ property: "flex-direction", value: "row" }],
  });
  const node = (name: string, type = "Frame", tag = "div") =>
    p.execute("createNode", {
      parent: a,
      type,
      tag,
      name,
      ...(type === "Text" ? { text: "x" } : {}),
    }).nodeId!;
  const f = node("F");
  const g = node("G");
  const t = node("T", "Text", "p");
  return { ...p, pageId, a, f, g, t };
}

/** Both tabs of the right panel, one after the other: the window shows one at a time. */
function mount(p: Panels) {
  const { window, container } = page();
  const folded = signal<ReadonlySet<string>>(new Set());
  const tabs = [h(Properties, { host: p.host, folded }), h(TokensPanel, { host: p.host, folded })];
  render(h(Fragment, null, ...tabs), container);
  const q = <T extends Element = HTMLElement>(selector: string) =>
    container.querySelector(selector) as T | null;
  const field = (label: string) => q<HTMLInputElement>(`[aria-label="${label}"]`);
  /** Types `text` in the field labeled `label` and commits it with Enter. */
  const type = async (label: string, text: string) => {
    const input = field(label);
    if (input === null) throw new Error(`no field ${label}`);
    input.dispatchEvent(new window.FocusEvent("focus") as unknown as Event);
    input.value = text;
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
    );
    await settle();
  };
  /** Picks `value` in the list that the button labeled `label` opens (`""`: the unset line). */
  const choose = async (label: string, value: string) => {
    const button = q(`.od-dropdown[aria-label="${label}"]`);
    if (button === null) throw new Error(`no list ${label}`);
    button.click();
    await settle();
    const option = q(`.od-popup .od-option[data-value="${value}"]`);
    if (option === null) throw new Error(`no ${value} in ${label}`);
    option.click();
    await settle();
  };
  const click = async (label: string) => {
    const button = q(`[aria-label="${label}"]`);
    if (button === null) throw new Error(`no button ${label}`);
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await settle();
  };
  /** Presses the button whose text is `text`. */
  const press = async (text: string) => {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === text);
    if (button === undefined) throw new Error(`no button ${text}`);
    button.click();
    await settle();
  };
  /** Picks `value` in the menu that the button labeled `label` opens. */
  const pick = async (label: string, value: string) => {
    await click(label);
    q(`.od-popup .od-option[data-value="${value}"]`)!.click();
    await settle();
  };
  const pointer = (kind: string, target: Element, clientX: number, init: object = {}) =>
    target.dispatchEvent(
      new window.PointerEvent(kind, {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: kind === "pointerup" ? 0 : 1,
        pointerId: 1,
        clientX,
        clientY: 0,
        ...init,
      }) as unknown as Event,
    );
  const messages = () =>
    Array.from(container.querySelectorAll(".od-field-message")).map((one) => one.textContent);
  /** Every property a control of the panel shows. */
  const shown = () =>
    new Set(
      Array.from(container.querySelectorAll("[data-properties]")).flatMap((one) =>
        (one.getAttribute("data-properties") ?? "").split(" "),
      ),
    );
  return {
    window,
    container,
    folded,
    q,
    field,
    type,
    choose,
    click,
    press,
    pick,
    pointer,
    messages,
    shown,
  };
}

const styles = (p: Panels, id: string) => p.doc.nodes[id]!.styles;

/** Declarations of the four border widths, top first. */
const sides = (widths: readonly string[]) =>
  ["top", "right", "bottom", "left"].map((side, i) => ({
    property: `border-${side}-width`,
    value: widths[i] as string,
  }));

/** Sets `declarations` on node `id`, as an agent would. */
const give = (p: Panels, id: string, declarations: Record<string, string | null>) =>
  p.execute("setStyles", {
    nodeIds: [id],
    declarations: Object.entries(declarations).map(([property, value]) => ({ property, value })),
  });

/** The panel of a page where `F` has `declarations` and is selected. */
const panelOf = async (declarations: Record<string, string> = {}) => {
  const p = setup();
  give(p, p.f, declarations);
  p.host.select([p.f]);
  const m = mount(p);
  await settle();
  /** Drags `handle` by `delta` pixels, in two moves. */
  const drag = async (handle: Element, delta: number) => {
    m.pointer("pointerdown", handle, 100);
    m.pointer("pointermove", handle, 100 + delta / 2);
    await settle();
    m.pointer("pointermove", handle, 100 + delta);
    m.pointer("pointerup", handle, 100 + delta);
    await settle();
  };
  const undo = async () => {
    const undone = p.session.undo();
    if (undone.ok) p.host.store.applyPatches(undone.patches);
    await settle();
  };
  /** The scrub icon of the box the field labeled `label` is in. */
  const icon = (label: string) => m.field(label)!.closest(".od-cell")!.querySelector("[title]")!;
  return { p, m, drag, undo, icon, own: () => styles(p, p.f) };
};

describe("properties panel", () => {
  test("nothing selected: the page, renamed in place", async () => {
    const p = setup();
    p.host.showPage(p.pageId);
    const m = mount(p);
    await settle();
    expect(m.q('[data-section="node"]')).toBeNull();
    expect(m.field("Page name")?.value).toBe("Page");
    await m.type("Page name", "Home");
    expect(p.doc.pages[p.pageId]?.name).toBe("Home");
    await m.type("Page name", "");
    expect(m.messages()).toEqual(["A page's name cannot be empty."]);
    expect(p.doc.pages[p.pageId]?.name).toBe("Home");
    // What was said of this page is not about another.
    p.host.showPage(p.execute("createPage", { name: "Other" }).pageId!);
    await settle();
    expect(m.field("Page name")?.value).toBe("Other");
    expect(m.messages()).toEqual([]);
    // With no page at all, there is nothing to name.
    const empty = mount(panelHost());
    expect(empty.q(".od-panel-empty")?.textContent).toBe("Nothing selected.");
  });

  test("every supported property a node sets shows in the panel (acceptance)", async () => {
    const missing: string[] = [];
    for (const [type, tag] of [
      ["Frame", "div"],
      ["Text", "p"],
      ["Image", "img"],
    ] as const) {
      for (const property of MVP_PROPERTIES) {
        const p = setup();
        const id = p.execute("createNode", {
          parent: p.a,
          type,
          tag,
          name: "N",
          ...(type === "Text" ? { text: "x" } : type === "Image" ? { src: ASSETS[0] } : {}),
        }).nodeId!;
        const [value] = (CSS_EXAMPLES[property]?.accepted ?? []).map(([, one]) => one);
        p.execute("setStyles", { nodeIds: [id], declarations: [{ property, value: value! }] });
        p.host.select([id]);
        const m = mount(p);
        // oxlint-disable-next-line no-await-in-loop -- one panel at a time, each rendered alone
        await settle();
        if (!m.shown().has(property)) missing.push(`${type} ${property}`);
        render(null, m.container);
      }
    }
    expect(missing).toEqual([]);
  }, 60_000);

  test("a control writes through setStyles, all or nothing, and the node changes", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.type("width", "120px");
    expect(styles(p, p.f).width).toBe("120px");
    expect(p.runs.at(-1)).toEqual({
      name: "setStyles",
      input: {
        nodeIds: [p.f],
        declarations: [{ property: "width", value: "120px" }],
        atomic: true,
      },
    });
    // Emptied, the property is removed.
    await m.type("width", "");
    expect(styles(p, p.f).width).toBeUndefined();
  });

  test("a rejected value shows the command's own message, and nothing changes", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    const before = serializeDocument(p.doc);
    await m.type("width", "10vw");
    expect(serializeDocument(p.doc)).toBe(before);
    const [message] = m.messages();
    expect(message).toContain("`width: 10vw`: `vw` is not supported");
    // The next accepted edit clears it.
    await m.type("width", "10px");
    expect(m.messages()).toEqual([]);
  });

  test("a padding has two fields, each writing its two sides in one command; a refusal changes none", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.type("Padding horizontal", "16px");
    expect(p.runs).toHaveLength(1);
    expect(styles(p, p.f)).toMatchObject({ "padding-left": "16px", "padding-right": "16px" });
    expect(styles(p, p.f)["padding-top"]).toBeUndefined();
    await m.type("Padding vertical", "8px");
    expect(styles(p, p.f)).toMatchObject({ "padding-top": "8px", "padding-bottom": "8px" });
    const before = serializeDocument(p.doc);
    await m.type("Padding vertical", "-1px");
    expect(serializeDocument(p.doc)).toBe(before);
    expect(m.messages()[0]).toContain("padding-top: -1px");
    // Opened into its sides, one is written alone; they differ, so it cannot close any more.
    await m.click("Padding: each side");
    await m.type("Padding left", "4px");
    expect(styles(p, p.f)).toMatchObject({ "padding-left": "4px", "padding-right": "16px" });
    const toggle = m.q<HTMLButtonElement>('[aria-label="Padding: each side"]')!;
    expect([toggle.getAttribute("aria-pressed"), toggle.disabled]).toEqual(["true", true]);
    await m.type("Padding left", "16px");
    await m.click("Padding: each side");
    expect(m.field("Padding left")).toBeNull();
    expect(m.field("Padding horizontal")?.value).toBe("16px");
  });

  test("mixed values show as mixed, and an edit sets every selected node", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "opacity", value: "0.5" }],
    });
    p.host.select([p.f, p.g]);
    const m = mount(p);
    await settle();
    expect(m.field("Opacity")?.placeholder).toBe("Mixed");
    expect(m.field("Opacity")?.value).toBe("");
    await m.type("Opacity", "0.8");
    expect(styles(p, p.f).opacity).toBe("0.8");
    expect(styles(p, p.g).opacity).toBe("0.8");
    expect(m.field("Opacity")?.placeholder).toBe("");
  });

  test("scrubbing a label is one gesture: one history entry, and Escape cancels it", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "opacity", value: "0.5" }],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    const label = m.q('[data-properties="opacity"] .od-label')!;
    m.pointer("pointerdown", label, 100);
    for (const x of [102, 105, 110, 120]) m.pointer("pointermove", label, x);
    m.pointer("pointerup", label, 120);
    await settle();
    expect(styles(p, p.f).opacity).toBe("0.7");
    expect(p.gestures).toEqual([{ kept: true, runs: 4 }]);
    // One undo takes the whole scrub back.
    const undone = p.session.undo();
    if (undone.ok) p.host.store.applyPatches(undone.patches);
    await settle();
    expect(styles(p, p.f).opacity).toBe("0.5");

    m.pointer("pointerdown", label, 100);
    m.pointer("pointermove", label, 130);
    expect(styles(p, p.f).opacity).toBe("0.8");
    label.dispatchEvent(
      new m.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(styles(p, p.f).opacity).toBe("0.5");
    expect(p.gestures.at(-1)).toEqual({ kept: false, runs: 1 });
  });

  test("a scrub or a picker drag takes the focus from a text field, so Undo is the document's", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    /** Whether the width field holds the focus. */
    const inWidth = () => (m.window.document.activeElement as unknown) === m.field("width");
    const focusWidth = () => {
      m.field("width")!.focus();
      expect(inWidth()).toBe(true);
    };
    focusWidth();
    const label = m.q('[data-properties="opacity"] .od-label')!;
    m.pointer("pointerdown", label, 100);
    m.pointer("pointerup", label, 100);
    expect(inWidth()).toBe(false);

    await m.click("Fill: pick a color");
    focusWidth();
    const hue = m.q('[aria-label="Hue"]')!;
    m.pointer("pointerdown", hue, 10);
    m.pointer("pointerup", hue, 10);
    expect(inWidth()).toBe(false);
  });

  test("a field left untouched commits nothing: not over another selection, nor an agent's value", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "width", value: "200px" }],
    });
    p.execute("setStyles", {
      nodeIds: [p.g],
      declarations: [{ property: "width", value: "150px" }],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    const input = m.field("width")!;
    const blur = async () => {
      input.dispatchEvent(new m.window.FocusEvent("blur") as unknown as Event);
      await settle();
    };
    input.dispatchEvent(new m.window.FocusEvent("focus") as unknown as Event);
    p.host.select([p.g]);
    await settle();
    expect(input.value).toBe("150px");
    await blur();
    expect(styles(p, p.f).width).toBe("200px");
    expect(styles(p, p.g).width).toBe("150px");

    // An agent's change while the field has the focus, untouched: it shows, and stays.
    input.dispatchEvent(new m.window.FocusEvent("focus") as unknown as Event);
    p.execute("setStyles", {
      nodeIds: [p.g],
      declarations: [{ property: "width", value: "300px" }],
    });
    await settle();
    expect(input.value).toBe("300px");
    await blur();
    expect(styles(p, p.g).width).toBe("300px");

    // Typed in, then the selection changes: what was typed goes to the node it was typed for.
    input.dispatchEvent(new m.window.FocusEvent("focus") as unknown as Event);
    input.value = "120px";
    input.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
    p.host.select([p.f]);
    await settle();
    await blur();
    expect(styles(p, p.g).width).toBe("120px");
    expect(styles(p, p.f).width).toBe("200px");
  });

  test("one side of a mixed padding or radius is written alone", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "padding", value: "8px" }],
    });
    p.execute("setStyles", {
      nodeIds: [p.g],
      declarations: [{ property: "padding", value: "16px" }],
    });
    p.host.select([p.f, p.g]);
    const m = mount(p);
    await settle();
    expect(m.field("Padding vertical")?.placeholder).toBe("Mixed");
    await m.click("Padding: each side");
    await m.type("Padding top", "12px");
    for (const [id, other] of [
      [p.f, "8px"],
      [p.g, "16px"],
    ] as const) {
      expect(styles(p, id)).toMatchObject({
        "padding-top": "12px",
        "padding-right": other,
        "padding-bottom": other,
        "padding-left": other,
      });
    }
  });

  test("a node moved to another parent is sized for its new parent", async () => {
    const p = setup();
    const block = p.execute("createNode", {
      parent: p.a,
      type: "Frame",
      tag: "div",
      name: "B",
    }).nodeId!;
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    p.execute("moveNodes", { nodeIds: [p.f], parent: block });
    await settle();
    await m.choose("width sizing", "fill");
    expect(styles(p, p.f)).not.toHaveProperty("flex-grow");
    expect(styles(p, p.f)).not.toHaveProperty("flex-basis");
  });

  test("every control that takes a token binds one and shows its name and value", async () => {
    const p = setup();
    p.execute("setToken", { name: "--space", type: "dimension", value: "8px" });
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [
        { property: "padding-top", value: "var(--space)" },
        { property: "border-top-left-radius", value: "4px" },
        ...["top", "right", "bottom", "left"].map((side) => ({
          property: `border-${side}-width`,
          value: "var(--space)",
        })),
        { property: "margin-top", value: "var(--space)" },
      ],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    for (const property of [
      "padding-top",
      "border-top-width border-right-width border-bottom-width border-left-width",
      "margin-top",
    ]) {
      const chip = m.q(`[data-properties="${property}"] .od-token-chip`);
      expect(chip?.textContent).toContain("--space");
      expect(chip?.textContent).toContain("8px");
    }
    // One corner of the radius, bound alone.
    const corner = m.q('[data-properties="border-top-left-radius"]')!;
    corner.querySelector<HTMLElement>('[aria-label="Use a token"]')!.click();
    await settle();
    const option = Array.from(corner.querySelectorAll<HTMLElement>('[role="option"]')).find((one) =>
      one.textContent?.includes("--space"),
    )!;
    option.click();
    await settle();
    expect(styles(p, p.f)["border-top-left-radius"]).toBe("var(--space)");
    expect(styles(p, p.f)["border-top-right-radius"]).toBeUndefined();
  });

  test("a scrub or a picker drag cut short by an unmount ends, and leaves Escape alone", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    /** Whether Escape still reaches the page: no listener left behind swallows it. */
    const escapeFree = () => {
      const event = new m.window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      m.container.dispatchEvent(event as unknown as Event);
      return !event.defaultPrevented;
    };
    const label = m.q('[data-properties="opacity"] .od-label')!;
    m.pointer("pointerdown", label, 100);
    m.pointer("pointermove", label, 110);
    // A second pointer while the first drags starts nothing.
    m.pointer("pointerdown", label, 100, { pointerId: 2 });
    m.pointer("pointerup", label, 100, { pointerId: 2 });
    expect(p.gestures).toEqual([]);
    p.host.select([]);
    await settle();
    expect(p.gestures).toEqual([{ kept: true, runs: 1 }]);
    expect(escapeFree()).toBe(true);

    p.host.select([p.f]);
    await settle();
    await m.click("Fill: pick a color");
    const area = m.q('[aria-label="Saturation and brightness"]')!;
    m.pointer("pointerdown", area, 10);
    p.host.select([]);
    await settle();
    expect(p.gestures.at(-1)).toEqual({ kept: true, runs: 1 });
    expect(escapeFree()).toBe(true);
  });

  test("a message and a refused text belong to the selection they were for", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.type("width", "10vw");
    expect(m.messages().join(" ")).toContain("`vw`");
    p.host.select([p.g]);
    await settle();
    expect(m.messages()).toEqual([]);
    expect(m.field("width")?.value).toBe("");
  });

  test("the new declaration field empties once its declaration is added", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.type("New declaration", "z-index: 3");
    expect(styles(p, p.f)["z-index"]).toBe("3");
    expect(m.field("New declaration")?.value).toBe("");
    // Refused, it keeps the text to correct.
    await m.type("New declaration", "z-index: x");
    expect(m.field("New declaration")?.value).toBe("z-index: x");
  });

  test("a color typed in the picker: one command, kept only if accepted; Escape puts it back", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "background-color", value: "#ff0000" }],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.click("Fill: pick a color");
    const runs: string[] = [];
    const run = p.host.run;
    p.host.run = (name, input) => {
      runs.push(name);
      return run(name, input);
    };
    // Read by the picker, refused by `core` (legacy commas without `%`).
    await m.type("HSL", "hsl(120, 50, 50)");
    const input = m.field("HSL")!;
    input.dispatchEvent(new m.window.FocusEvent("blur") as unknown as Event);
    await settle();
    expect(runs).toEqual(["setStyles"]);
    expect(styles(p, p.f)["background-color"]).toBe("#ff0000");
    expect(m.field("Hex")?.value).toBe("#ff0000");
    input.dispatchEvent(new m.window.FocusEvent("focus") as unknown as Event);
    input.value = "hsl(0 0% 0%)";
    input.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(
      new m.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
    );
    expect(input.value).toBe(m.field("HSL")!.value);
    expect(input.value).not.toBe("hsl(0 0% 0%)");
  });

  test("a border or a radius whose sides differ shows them, and cannot hide them", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [
        ...sides(["1px", "2px", "3px", "4px"]),
        { property: "border-radius", value: "4px 8px" },
      ],
    });
    p.execute("setStyles", {
      nodeIds: [p.g],
      declarations: sides(["5px", "6px", "7px", "8px"]),
    });
    p.host.select([p.f, p.g]);
    const m = mount(p);
    await settle();
    const state = (label: string) => {
      const button = m.q<HTMLButtonElement>(`[aria-label="${label}"]`)!;
      return [button.getAttribute("aria-pressed"), button.disabled];
    };
    expect(state("Border: each side")).toEqual(["true", true]);
    expect(m.field("Border top width")?.placeholder).toBe("Mixed");
    p.host.select([p.f]);
    await settle();
    // Diagonal corners alike still differ: one field would hide it.
    expect(state("Radius: each corner")).toEqual(["true", true]);
    expect(m.field("Radius top right")?.value).toBe("8px");
    // The same on all sides: one border, opened on demand.
    p.host.select([p.a]);
    await settle();
    expect(state("Border: each side")).toEqual(["false", false]);
    await m.type("Border width", "2px");
    expect(styles(p, p.a)).toMatchObject({ "border-top-width": "2px", "border-left-width": "2px" });
    await m.click("Border: each side");
    await m.choose("Border left style", "dashed");
    expect(styles(p, p.a)["border-left-style"]).toBe("dashed");
    expect(styles(p, p.a)["border-top-style"]).toBeUndefined();
  });

  test("the sides and the corners show an icon, named in words, which scrubs them", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.a],
      declarations: [{ property: "border-radius", value: "1px 2px 3px 4px" }],
    });
    p.host.select([p.a]);
    const m = mount(p);
    await settle();
    for (const [corner, name, value] of [
      ["top-left", "Top left", "1px"],
      ["top-right", "Top right", "2px"],
      ["bottom-right", "Bottom right", "3px"],
      ["bottom-left", "Bottom left", "4px"],
    ] as const) {
      const cell = m.q(`.od-cell[data-properties="border-${corner}-radius"]`)!;
      const shown = cell.querySelector<HTMLElement>(".od-cell-icon")!;
      expect([shown.textContent, shown.title]).toEqual([name, name]);
      expect(shown.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
      expect(m.field(`Radius ${name.toLowerCase()}`)?.value).toBe(value);
    }
    const icon = m.q('[data-properties="padding-right padding-left"] .od-cell-icon')!;
    m.pointer("pointerdown", icon, 0);
    m.pointer("pointermove", icon, 6);
    m.pointer("pointerup", icon, 6);
    await settle();
    expect(styles(p, p.a)).toMatchObject({ "padding-left": "6px", "padding-right": "6px" });
    expect(p.gestures).toEqual([{ kept: true, runs: 1 }]);
  });

  test("one gap on one line, along the main axis; both once the children wrap", async () => {
    const p = setup();
    p.host.select([p.a]);
    const m = mount(p);
    await settle();
    expect(m.field("Gap vertical")).toBeNull();
    await m.type("Gap", "12px");
    expect(styles(p, p.a)["column-gap"]).toBe("12px");
    // Both, as a `gap` shorthand: turned, the container keeps its gap.
    expect(styles(p, p.a)["row-gap"]).toBe("12px");
    await m.click("Direction: column");
    expect(styles(p, p.a)["flex-direction"]).toBe("column");
    expect(m.field("Gap")?.value).toBe("12px");
    await m.click("Direction: row");
    await m.click("Wrap: wrap");
    expect(styles(p, p.a)["flex-wrap"]).toBe("wrap");
    expect(m.field("Gap horizontal")?.value).toBe("12px");
    await m.type("Gap vertical", "8px");
    // On one line again, the row gap counts for nothing but is set to something else: it shows.
    await m.click("Wrap: one line");
    expect(m.field("Gap vertical")?.value).toBe("8px");
    await m.type("Gap vertical", "");
    expect(m.field("Gap")?.value).toBe("12px");
  });

  test("a part of a text selected in the editor: Size and Color write to it, the rest to the node", async () => {
    const p = setup();
    p.execute("setText", { nodeId: p.t, text: "Hello" });
    p.host.select([p.t]);
    p.selectedText.value = { nodeId: p.t, start: 1, end: 3 };
    const m = mount(p);
    await settle();
    // The section keeps the text editor open: a press there does not leave it.
    expect(m.q('[data-section="typography"]')?.hasAttribute(KEEPS_TEXT_ATTRIBUTE)).toBe(true);
    await m.type("Size", "20px");
    await m.type("Color", "#ff0000");
    await m.type("Line height", "2");
    expect(p.runs.map((one) => one.name)).toEqual(["setTextStyles", "setTextStyles", "setStyles"]);
    const node = p.doc.nodes[p.t] as { ranges?: unknown; styles: Record<string, string> };
    expect(node.ranges).toEqual([
      { start: 1, end: 3, styles: { color: "#ff0000", "font-size": "20px" } },
    ]);
    expect(node.styles["font-size"]).toBe(undefined);
    expect(node.styles["line-height"]).toBe("2");
    // No part selected, or another node: the node again.
    p.selectedText.value = null;
    await settle();
    await m.type("Size", "12px");
    expect(node.styles["font-size"]).toBe("12px");
  });

  test("a part of a text selected: Size and Color show its value, or Mixed, the node's where unset", async () => {
    const p = setup();
    p.execute("setText", { nodeId: p.t, text: "Hello" });
    p.execute("setStyles", {
      nodeIds: [p.t],
      declarations: [
        { property: "font-size", value: "12px" },
        { property: "color", value: "#0000ff" },
      ],
    });
    p.execute("setTextStyles", {
      nodeId: p.t,
      start: 1,
      end: 3,
      declarations: [
        { property: "font-size", value: "30px" },
        { property: "color", value: "#ff0000" },
      ],
    });
    p.host.select([p.t]);
    p.selectedText.value = { nodeId: p.t, start: 1, end: 3 };
    const m = mount(p);
    await settle();
    expect(m.field("Size")?.value).toBe("30px");
    expect(m.field("Color")?.value).toBe("#ff0000");
    // Over the range and past it: the node's value there, so Mixed.
    p.selectedText.value = { nodeId: p.t, start: 1, end: 5 };
    await settle();
    expect(m.field("Size")?.placeholder).toBe("Mixed");
    // Past the range only: the node's own value.
    p.selectedText.value = { nodeId: p.t, start: 3, end: 5 };
    await settle();
    expect(m.field("Size")?.value).toBe("12px");
    // A range written meanwhile shows at once.
    p.execute("setTextStyles", {
      nodeId: p.t,
      start: 3,
      end: 5,
      declarations: [{ property: "font-size", value: "40px" }],
    });
    await settle();
    expect(m.field("Size")?.value).toBe("40px");
  });

  test("another part selected: its field starts afresh, so the same value is written to it too", async () => {
    const p = setup();
    p.execute("setText", { nodeId: p.t, text: "ab cd" });
    p.host.select([p.t]);
    p.selectedText.value = { nodeId: p.t, start: 0, end: 2 };
    const m = mount(p);
    await settle();
    await m.type("Size", "24px");
    p.selectedText.value = { nodeId: p.t, start: 3, end: 5 };
    await settle();
    expect(m.field("Size")?.value).toBe("");
    await m.type("Size", "24px");
    expect(p.doc.nodes[p.t]).toMatchObject({
      ranges: [
        { start: 0, end: 2, styles: { "font-size": "24px" } },
        { start: 3, end: 5, styles: { "font-size": "24px" } },
      ],
    });
  });

  test("a part of a text whose node color is a token: Detach writes the value to the part, then it is typed", async () => {
    const p = setup();
    p.execute("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    p.execute("setText", { nodeId: p.t, text: "Hello" });
    p.execute("setStyles", {
      nodeIds: [p.t],
      declarations: [{ property: "color", value: "var(--brand)" }],
    });
    p.host.select([p.t]);
    p.selectedText.value = { nodeId: p.t, start: 0, end: 2 };
    const m = mount(p);
    await settle();
    await m.click("Detach --brand");
    expect(styles(p, p.t).color).toBe("var(--brand)");
    expect(m.field("Color")?.value).toBe("#3366ff");
    await m.type("Color", "#ff0000");
    expect(p.doc.nodes[p.t]).toMatchObject({
      ranges: [{ start: 0, end: 2, styles: { color: "#ff0000" } }],
    });
  });

  test("a list item's edit merges into the list as it is when committed, not as it was", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [
        { property: "box-shadow", value: "1px 2px 3px red" },
        { property: "filter", value: "blur(2px)" },
      ],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    /** Types `text` in the field labeled `label`, then lets an agent change the node first. */
    const typedThen = async (label: string, text: string, agent: () => void) => {
      const input = m.field(label)!;
      input.dispatchEvent(new m.window.FocusEvent("focus") as unknown as Event);
      input.value = text;
      input.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
      agent();
      await settle();
      input.dispatchEvent(new m.window.FocusEvent("blur") as unknown as Event);
      await settle();
    };
    await typedThen("Shadow 1 x", "5px", () =>
      p.execute("setStyles", {
        nodeIds: [p.f],
        declarations: [{ property: "box-shadow", value: "1px 9px 3px blue, 1px 1px red" }],
      }),
    );
    expect(styles(p, p.f)["box-shadow"]).toBe("5px 9px 3px blue,1px 1px red");
    await typedThen("Filter 1 value", "4px", () =>
      p.execute("setStyles", {
        nodeIds: [p.f],
        declarations: [{ property: "filter", value: "blur(2px) grayscale(1)" }],
      }),
    );
    expect(styles(p, p.f).filter).toBe("blur(4px) grayscale(1)");
  });

  test("a refused text stays in its field after leaving it", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "width", value: "200px" }],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.type("width", "10vw");
    const input = m.field("width")!;
    input.dispatchEvent(new m.window.FocusEvent("blur") as unknown as Event);
    await settle();
    expect(input.value).toBe("10vw");
    expect(styles(p, p.f).width).toBe("200px");
  });

  test("a token: picked from those that fit, shown with its value, detached to the value", async () => {
    const p = setup();
    p.execute("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    p.execute("setToken", { name: "--space", type: "dimension", value: "8px" });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    const fill = m.q('[data-properties="background-color"]')!;
    fill
      .querySelector<HTMLElement>('[aria-label="Use a token"]')!
      .dispatchEvent(new m.window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await settle();
    const options = Array.from(fill.querySelectorAll(".od-option .od-token-name")).map(
      (one) => one.textContent,
    );
    expect(options).toEqual(["--brand"]);
    fill
      .querySelector<HTMLElement>(".od-option")!
      .dispatchEvent(new m.window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await settle();
    expect(styles(p, p.f)["background-color"]).toBe("var(--brand)");
    const chip = m.q('[data-properties="background-color"] .od-token-chip')!;
    expect(chip.querySelector(".od-token-name")?.textContent).toBe("--brand");
    expect(chip.querySelector(".od-token-value")?.textContent).toBe("#3366ff");
    await m.click("Detach --brand");
    expect(styles(p, p.f)["background-color"]).toBe("#3366ff");
  });

  test("the token list creates, edits, renames with every reference, and shows why a delete is refused", async () => {
    const p = setup();
    const m = mount(p);
    const draft = (label: string, value: string) => {
      const input = m.field(label)!;
      input.value = value;
      input.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
    };
    await m.press("New token");
    // The dashes of a CSS name may be left out: the panel does not show them.
    draft("New token name", "brand");
    draft("New token value", "red");
    await settle();
    await m.press("Add token");
    expect(p.doc.tokens.items["--brand"]).toEqual({ type: "color", values: { default: "red" } });
    await m.type("Token --brand value", "#00ff00");
    expect(p.doc.tokens.items["--brand"]?.values.default).toBe("#00ff00");
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "color", value: "var(--brand)" }],
    });
    expect(m.field("Token --brand name")?.value).toBe("brand");
    await m.type("Token --brand name", "--primary");
    expect(Object.keys(p.doc.tokens.items)).toEqual(["--primary"]);
    expect(styles(p, p.f).color).toBe("var(--primary)");
    expect(p.runs.at(-1)?.name).toBe("renameToken");
    await settle();
    await m.click("Delete --primary");
    expect(p.doc.tokens.items["--primary"]).toBeDefined();
    expect(m.messages().join(" ")).toContain(`(\`${p.f}\`, \`color\`)`);
  });

  test("token modes: the canvas mode, a value per mode, add, rename and delete a mode", async () => {
    const p = setup();
    p.execute("setToken", { name: "--brand", type: "color", value: "red" });
    p.execute("setToken", { name: "--accent", type: "color", value: "var(--brand)" });
    const m = mount(p);
    await settle();
    await m.pick("Mode options", "add");
    expect(p.doc.tokens.modes).toEqual(["default", "Mode 2"]);
    // Shown at once: the values listed are those of the mode shown.
    expect(p.shownMode.value).toBe("Mode 2");
    await m.pick("Mode options", "rename");
    await m.type("Name", "dark");
    expect(p.doc.tokens.modes).toEqual(["default", "dark"]);
    await m.click("Mode shown on the canvas: dark");
    // A value set in one mode only.
    await m.type("Token --brand value in dark", "#000");
    expect(p.doc.tokens.items["--brand"]?.values).toEqual({ default: "red", dark: "#000" });
    expect(p.runs.at(-1)?.input).toEqual({
      name: "--brand",
      type: "color",
      value: "#000",
      mode: "dark",
    });
    // An alias shows as written; its swatch shows what it resolves to in each mode.
    expect(m.field("Token --accent value in dark")?.value).toBe("var(--brand)");
    const swatch = () =>
      m.q('[data-token="--accent"] .od-swatch')?.style.getPropertyValue("--od-swatch");
    expect(swatch()).toBe("#000");
    await m.click("Mode shown on the canvas: default");
    expect([swatch(), m.field("Token --brand value in default")?.value]).toEqual(["red", "red"]);
    // The canvas mode is the window's: controls read the tokens as it shows them.
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "background-color", value: "var(--accent)" }],
    });
    p.host.select([p.f]);
    await settle();
    const chipValue = () =>
      m.q('[data-properties="background-color"] .od-token-chip .od-token-value')?.textContent;
    expect(chipValue()).toBe("red");
    const before = serializeDocument(p.doc);
    await m.click("Mode shown on the canvas: dark");
    expect(p.shownMode.value).toBe("dark");
    expect(chipValue()).toBe("#000");
    expect(serializeDocument(p.doc)).toBe(before);
    // The first mode is never deleted from the panel; another is, and the canvas falls back.
    await m.click("Mode shown on the canvas: default");
    await m.click("Mode options");
    expect(m.q('.od-popup [data-value="delete"]')?.getAttribute("aria-disabled")).toBe("true");
    await m.click("Mode options");
    await m.click("Mode shown on the canvas: dark");
    await m.pick("Mode options", "delete");
    expect(p.doc.tokens.modes).toEqual(["default"]);
    expect(p.shownMode.value).toBe("default");
    expect(m.field("Token --brand value")?.value).toBe("red");
  });

  test("the node's name, tag and flags; a tag the nesting rule refuses says why", async () => {
    const p = setup();
    const inner = p.execute("createNode", {
      parent: p.f,
      type: "Frame",
      tag: "div",
      name: "Inner",
    }).nodeId!;
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.type("Name", "Card");
    expect(p.doc.nodes[p.f]?.name).toBe("Card");
    await m.choose("Tag", "section");
    expect(p.doc.nodes[p.f]?.tag).toBe("section");
    const before = serializeDocument(p.doc);
    await m.choose("Tag", "p");
    expect(serializeDocument(p.doc)).toBe(before);
    expect(m.messages()[0]).toContain("cannot become a `p`");
    expect(inner).toBeDefined();
    await m.pick("Layer options", "locked");
    expect(p.doc.nodes[p.f]?.locked).toBe(true);
    p.host.select([p.g]);
    await settle();
    await m.pick("Layer options", "hidden");
    expect(p.doc.nodes[p.g]?.hidden).toBe(true);
  });

  test("a layer with no name shows the derived one as a placeholder: typing gives the first", async () => {
    const p = setup();
    const id = p.execute("createNode", { parent: p.g, type: "Text", tag: "p", text: "€" }).nodeId!;
    p.host.select([id]);
    const m = mount(p);
    await settle();
    const field = () => m.container.querySelector<HTMLInputElement>('[aria-label="Name"]')!;
    expect([field().value, field().placeholder]).toEqual(["", "€"]);
    await m.type("Name", "Currency");
    expect(p.doc.nodes[id]?.name).toBe("Currency");
    expect([field().value, field().placeholder]).toEqual(["Currency", ""]);
    // With one that has a name, their names differ: neither is shown.
    p.host.select([id, p.g]);
    await settle();
    expect([field().value, field().placeholder]).toEqual(["", "2 layers"]);
  });

  test("a tag change on several nodes is all or nothing", async () => {
    const p = setup();
    p.execute("createNode", { parent: p.g, type: "Frame", tag: "div", name: "Inner" });
    p.host.select([p.f, p.g]);
    const m = mount(p);
    await settle();
    const before = serializeDocument(p.doc);
    // F could become a `p`, G (which holds a `div`) cannot: neither changes.
    await m.choose("Tag", "p");
    expect(serializeDocument(p.doc)).toBe(before);
    expect(p.gestures.at(-1)).toEqual({ kept: false, runs: 2 });
  });

  test("a sizing mode writes core's translation; fixed takes the measured size", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.choose("width sizing", "fill");
    expect(styles(p, p.f)).toMatchObject({ "flex-grow": "1", "flex-basis": "0" });
    await m.choose("width sizing", "fixed");
    expect(m.messages()[0]).toContain("cannot be measured");
    p.measured(p.f, { x: 0, y: 0, width: 64, height: 20 });
    await m.choose("width sizing", "hug");
    await m.choose("width sizing", "fixed");
    expect(styles(p, p.f)).toMatchObject({ width: "64px", "flex-shrink": "0" });
  });

  test("shadows as a list: added, edited, removed", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.click("Add a shadow");
    expect(styles(p, p.f)["box-shadow"]).toBe("0 2px 8px rgba(0,0,0,.25)");
    await m.type("Shadow 1 spread", "2px");
    expect(styles(p, p.f)["box-shadow"]).toBe("0 2px 8px 2px rgba(0,0,0,.25)");
    const inset = m.q<HTMLInputElement>('[data-properties="box-shadow"] .od-check input')!;
    inset.checked = true;
    inset.dispatchEvent(new m.window.Event("change", { bubbles: true }) as unknown as Event);
    await settle();
    expect(styles(p, p.f)["box-shadow"]).toBe("inset 0 2px 8px 2px rgba(0,0,0,.25)");
    await m.click("Add a shadow");
    await m.click("Remove shadow 1");
    expect(styles(p, p.f)["box-shadow"]).toBe("0 2px 8px rgba(0,0,0,.25)");
    await m.click("Remove shadow 1");
    expect(styles(p, p.f)["box-shadow"]).toBeUndefined();
  });

  test("a grid: its tracks are a list each, with its flow and implicit tracks", async () => {
    const { p, m, own, drag, undo, icon } = await panelOf({ display: "grid" });
    await m.click("Add a column");
    await m.click("Add a column");
    expect(own()["grid-template-columns"]).toBe("1fr 1fr");
    await m.type("Columns 1", "200px");
    await m.type("Columns 2", "minmax(0, 1fr)");
    expect(own()["grid-template-columns"]).toBe("200px minmax(0,1fr)");
    await drag(icon("Columns 1"), 20);
    expect(own()["grid-template-columns"]).toBe("220px minmax(0,1fr)");
    expect(p.gestures).toEqual([{ kept: true, runs: 2 }]);
    await undo();
    expect(own()["grid-template-columns"]).toBe("200px minmax(0,1fr)");
    // Nothing to scrub in a `minmax()`.
    expect(icon("Columns 2").hasAttribute("data-scrub")).toBe(false);
    await m.type("Columns 2", "10vw");
    expect(m.messages()[0]).toContain("`vw`");
    expect(own()["grid-template-columns"]).toBe("200px minmax(0,1fr)");
    // Emptied, a track goes, as with its button; the last one takes the property away.
    await m.type("Columns 2", "");
    expect(own()["grid-template-columns"]).toBe("200px");
    await m.click("Remove column 1");
    expect(own()["grid-template-columns"]).toBeUndefined();

    await m.click("Add a row");
    expect(own()["grid-template-rows"]).toBe("1fr");
    await m.choose("Flow", "column dense");
    await m.type("Auto rows", "48px");
    await m.choose("Justify items", "center");
    expect(own()).toMatchObject({
      "grid-auto-flow": "column dense",
      "grid-auto-rows": "48px",
      "justify-items": "center",
    });
  });

  test("a grid's tracks with a token: a chip when it is the value, text when it is a part", async () => {
    const { p, m, own } = await panelOf({ display: "grid" });
    p.execute("setToken", { name: "--col", type: "dimension", value: "120px" });
    give(p, p.f, { "grid-template-columns": "var(--col)", "grid-template-rows": "var(--col) 1fr" });
    await settle();
    expect(m.q('[data-properties="grid-template-columns"] .od-token-name')?.textContent).toBe(
      "--col",
    );
    expect(m.field("Rows")?.value).toBe("var(--col) 1fr");
    expect(m.q<HTMLButtonElement>('[aria-label="Add a row"]')?.disabled).toBe(true);
    await m.click("Detach --col");
    expect(own()["grid-template-columns"]).toBe("120px");
    expect(m.field("Columns 1")?.value).toBe("120px");
  });

  test("an item of a grid, whatever its type, is placed by its lines and in its cells", async () => {
    const p = setup();
    p.host.select([p.t]);
    const m = mount(p);
    await settle();
    expect(m.field("Column start")).toBeNull();
    give(p, p.a, { display: "grid" });
    await settle();
    await m.type("Column start", "2");
    await m.type("Column end", "span 2");
    await m.type("Row start", "-1");
    await m.choose("Justify self", "end");
    await m.choose("Align self", "center");
    expect(styles(p, p.t)).toMatchObject({
      "grid-column-start": "2",
      "grid-column-end": "span 2",
      "grid-row-start": "-1",
      "justify-self": "end",
      "align-self": "center",
    });
    await m.type("Row end", "header");
    expect(m.messages()[0]).toContain("named grid lines");
    const label = m.q('[data-properties="grid-column-start"] .od-label')!;
    m.pointer("pointerdown", label, 100);
    m.pointer("pointermove", label, 120);
    m.pointer("pointerup", label, 120);
    await settle();
    expect(styles(p, p.t)["grid-column-start"]).toBe("4");
  });

  test("a gradient: added, its angle typed and scrubbed, drawn as another type", async () => {
    const { p, m, own, drag, undo } = await panelOf();
    await m.click("Add a gradient");
    expect(own()["background-image"]).toBe("linear-gradient(180deg,#ffffff 0%,#000000 100%)");
    // One gradient: there is no second layer to add.
    expect(m.q<HTMLButtonElement>('[aria-label="Add a gradient"]')?.disabled).toBe(true);
    await m.type("Gradient angle", "to right");
    expect(own()["background-image"]).toBe("linear-gradient(to right,#ffffff 0%,#000000 100%)");
    const label = m.field("Gradient angle")!.parentElement!.querySelector(".od-label")!;
    await drag(label, 10);
    expect(own()["background-image"]).toBe("linear-gradient(100deg,#ffffff 0%,#000000 100%)");
    expect(p.gestures).toEqual([{ kept: true, runs: 2 }]);
    await undo();
    expect(own()["background-image"]).toBe("linear-gradient(to right,#ffffff 0%,#000000 100%)");
    await m.click("Gradient type: Radial");
    expect(own()["background-image"]).toBe("radial-gradient(#ffffff 0%,#000000 100%)");
    await m.type("Gradient size", "20px 30px");
    await m.type("Gradient center", "left top");
    await m.click("Gradient shape: Circle");
    expect(own()["background-image"]).toBe(
      "radial-gradient(circle at left top,#ffffff 0%,#000000 100%)",
    );
    await m.click("Gradient type: Conic");
    await m.type("Gradient angle", "45deg");
    expect(own()["background-image"]).toBe(
      "conic-gradient(from 45deg at left top,#ffffff 0%,#000000 100%)",
    );
    await m.type("Gradient angle", "45");
    expect(m.messages()).toHaveLength(1);
    await m.click("Remove the gradient");
    expect(own()["background-image"]).toBeUndefined();
  });

  test("a gradient's stops: colors, positions, a midpoint, added and removed", async () => {
    const { p, m, own, drag, icon } = await panelOf({
      "background-image": "linear-gradient(red, 30%, blue 80%)",
    });
    const image = () => own()["background-image"];
    // Two colors are the least a gradient has.
    const remove = (n: number) =>
      m.q<HTMLButtonElement>(`[aria-label="Remove stop ${n}"]`)!.disabled;
    expect([remove(1), remove(2), remove(3)]).toEqual([true, false, true]);
    expect(m.field("Stop 2 color")).toBeNull();
    await m.type("Stop 1 color", "#FF8800");
    await m.type("Stop 2 position", "40%");
    expect(image()).toBe("linear-gradient(#ff8800,40%,blue 80%)");
    await drag(icon("Stop 3 position"), -10);
    expect(image()).toBe("linear-gradient(#ff8800,40%,blue 70%)");
    await m.click("Add a stop");
    expect(image()).toBe("linear-gradient(#ff8800,40%,#804480 55%,blue 70%)");
    await m.type("Stop 3 color", "blue");
    await m.type("Stop 3 position", "70%");
    await m.type("Stop 4 position", "90% 100%");
    expect(image()).toBe("linear-gradient(#ff8800,40%,blue 70%,blue 90% 100%)");
    await m.type("Stop 3 color", "");
    expect(m.messages()).toEqual(["A stop needs a color: remove it with its button."]);
    await m.click("Remove stop 1");
    expect(image()).toBe("linear-gradient(blue 70%,blue 90% 100%)");
    expect(m.messages()).toEqual([]);

    // The picker: a drag is one gesture, in the stop it was opened for.
    await m.click("Stop 2: pick a color");
    const from = p.gestures.length;
    const alpha = m.q('[aria-label="Alpha"]')!;
    m.pointer("pointerdown", alpha, 0);
    m.pointer("pointermove", alpha, 5);
    m.pointer("pointerup", alpha, 5);
    await settle();
    expect(p.gestures.slice(from)).toHaveLength(1);
    expect(image()).toMatch(/^linear-gradient\(blue 70%,#0000ff00 90% 100%\)$/);
    await m.type("Hex", "#123456");
    expect(image()).toBe("linear-gradient(blue 70%,#123456 90% 100%)");
  });

  test("a radial gradient's size goes with its shape: one a browser refuses is not written", async () => {
    const { m, own } = await panelOf({ "background-image": "radial-gradient(circle, red, blue)" });
    for (const [shape, size, why] of [
      ["Circle", "20px 30px", "A circle has one size"],
      ["Ellipse", "40px", "An ellipse has two sizes"],
    ] as const) {
      const button = m.q(`[aria-label="Gradient shape: ${shape}"]`)!;
      // oxlint-disable no-await-in-loop -- one edit at a time in one panel
      if (button.getAttribute("aria-pressed") !== "true") await m.click(`Gradient shape: ${shape}`);
      const before = own()["background-image"];
      await m.type("Gradient size", size);
      // oxlint-enable no-await-in-loop
      expect(own()["background-image"]).toBe(before!);
      expect(m.messages()[0]).toStartWith(why);
    }
    await m.type("Gradient size", "20px 30%");
    expect(own()["background-image"]).toBe("radial-gradient(ellipse 20px 30%,red,blue)");
    expect(m.messages()).toEqual([]);
  });

  test("a column can be added to a grid that repeats as many as fit", async () => {
    for (const fit of ["auto-fill", "auto-fit"]) {
      const repeat = `repeat(${fit},minmax(120px,1fr))`;
      // oxlint-disable-next-line no-await-in-loop -- one panel at a time
      const { m, own } = await panelOf({ display: "grid", "grid-template-columns": repeat });
      // oxlint-disable-next-line no-await-in-loop -- the same
      await m.click("Add a column");
      expect(m.messages()).toEqual([]);
      expect(own()["grid-template-columns"]).toBe(`${repeat} minmax(0,1fr)`);
    }
  });

  test("a stop's picker closes when its stop may no longer be the one it was opened for", async () => {
    const { p, m } = await panelOf({ "background-image": "linear-gradient(red,10px,blue)" });
    const open = () => m.q(".od-picker") !== null;
    await m.click("Stop 3: pick a color");
    expect(open()).toBe(true);
    // The midpoint goes: there are two stops, then three again.
    await m.click("Gradient type: Conic");
    await m.click("Add a stop");
    expect(open()).toBe(false);
    await m.click("Stop 3: pick a color");
    await m.click("Add a stop");
    expect(open()).toBe(false);
    await m.click("Stop 4: pick a color");
    give(p, p.g, { "background-image": "linear-gradient(red,blue)" });
    p.host.select([p.g]);
    await settle();
    await m.click("Add a stop");
    await m.click("Add a stop");
    expect(open()).toBe(false);
  });

  test("a gradient token is bound and detached; an image, layers or a token inside are text", async () => {
    const { p, m, own } = await panelOf();
    p.execute("setToken", {
      name: "--sunset",
      type: "gradient",
      value: "linear-gradient(red,blue)",
    });
    p.execute("setToken", { name: "--ink", type: "color", value: "#111111" });
    await settle();
    const box = () => m.q('[data-properties="background-image"]')!;
    box().querySelector<HTMLElement>('[aria-label="Use a token"]')!.click();
    await settle();
    const options = Array.from(box().querySelectorAll(".od-option"), (one) =>
      one.getAttribute("data-value"),
    );
    expect(options).toEqual(["--sunset"]);
    box().querySelector<HTMLElement>(".od-option")!.click();
    await settle();
    expect(own()["background-image"]).toBe("var(--sunset)");
    // The chip draws the gradient, too long to be read there.
    expect(box().querySelector<HTMLElement>(".od-token-gradient")?.style.backgroundImage).toContain(
      "linear-gradient",
    );
    expect(box().querySelector(".od-token-value")).toBeNull();
    await m.click("Detach --sunset");
    expect(own()["background-image"]).toBe("linear-gradient(red,blue)");
    expect(m.field("Stop 1 color")?.value).toBe("red");
    for (const value of [
      "linear-gradient(var(--ink),blue)",
      "linear-gradient(red,blue),linear-gradient(blue,red)",
      `url(${ASSETS[0]})`,
    ]) {
      give(p, p.f, { "background-image": value });
      // oxlint-disable-next-line no-await-in-loop -- one value at a time in one panel
      await settle();
      expect(m.field("Gradient")?.value).toBe(value);
      expect(m.q<HTMLButtonElement>('[aria-label="Add a gradient"]')?.disabled).toBe(true);
    }
    // `none`, which a `background: red` stores, is no gradient yet: one can be added.
    give(p, p.f, { "background-image": "none" });
    await settle();
    expect(m.field("Gradient")).toBeNull();
    await m.click("Add a gradient");
    expect(own()["background-image"]).toStartWith("linear-gradient(");
  });

  test("gradients and tracks that differ are mixed: Add replaces them all", async () => {
    const { p, m } = await panelOf({
      display: "grid",
      "background-image": "linear-gradient(red,blue)",
      "grid-template-columns": "1fr 1fr",
      transform: "rotate(5deg)",
    });
    p.host.select([p.f, p.g]);
    await settle();
    for (const [property, add, value] of [
      ["background-image", "Add a gradient", "linear-gradient(180deg,#ffffff 0%,#000000 100%)"],
      ["grid-template-columns", "Add a column", "1fr"],
      ["transform", "Add a transform function", "rotate(15deg)"],
    ] as const) {
      expect(m.q(`[data-properties="${property}"] .od-mixed`)?.textContent).toBe("Mixed");
      // oxlint-disable-next-line no-await-in-loop -- one control at a time in one panel
      await m.click(add);
      for (const id of [p.f, p.g]) expect(styles(p, id)[property]).toBe(value);
    }
  });

  test("transforms as a list of functions, and their origin once there is one", async () => {
    const { p, m, own, drag, icon } = await panelOf();
    expect(m.field("Origin")).toBeNull();
    await m.click("Add a transform function");
    expect(own().transform).toBe("rotate(15deg)");
    expect(m.field("Origin")?.placeholder).toBe("50% 50%");
    await m.type("Origin", "top left");
    expect(own()["transform-origin"]).toBe("top left");
    await drag(icon("Transform 1 value"), -20);
    expect(own().transform).toBe("rotate(-5deg)");
    expect(p.gestures).toEqual([{ kept: true, runs: 2 }]);
    await m.click("Add a transform function");
    await m.choose("Transform 2 function", "translatex");
    const list = m.q('.od-dropdown[aria-label="Transform 2 function"] .od-dropdown-text')!;
    expect(list.textContent).toBe("translateX");
    await m.type("Transform 2 value", "-50%");
    expect(own().transform).toBe("rotate(-5deg) translatex(-50%)");
    await m.type("Transform 2 value", "45deg");
    expect(m.messages()).toHaveLength(1);
    await m.choose("Transform 2 function", "translate");
    // Two numbers: typed, not scrubbed.
    expect(icon("Transform 2 value").hasAttribute("data-scrub")).toBe(false);
    await m.click("Remove transform 1");
    expect(own().transform).toBe("translate(10px,10px)");
    await m.click("Remove transform 1");
    expect(own().transform).toBeUndefined();
  });

  test("an edit of a stop or a track merges into the value as it is when committed", async () => {
    const { p, m, own } = await panelOf({
      display: "grid",
      "background-image": "linear-gradient(red, blue, lime)",
      "grid-template-columns": "1fr 2fr",
    });
    /** Types without committing, lets `change` happen, then leaves the field. */
    const typeOver = async (label: string, text: string, change: Record<string, string>) => {
      const input = m.field(label)!;
      input.value = text;
      input.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
      give(p, p.f, change);
      await settle();
      input.dispatchEvent(new m.window.FocusEvent("blur") as unknown as Event);
      await settle();
    };
    await typeOver("Stop 2 color", "black", {
      "background-image": "radial-gradient(white, blue, lime)",
    });
    expect(own()["background-image"]).toBe("radial-gradient(white,black,lime)");
    await typeOver("Columns 2", "3fr", { "grid-template-columns": "50px 2fr" });
    expect(own()["grid-template-columns"]).toBe("50px 3fr");
    await typeOver("Stop 3 color", "white", { "background-image": "linear-gradient(red, blue)" });
    expect(own()["background-image"]).toBe("linear-gradient(red,blue)");

    // An item that moved is followed; one that went, or is another kind of stop, is not guessed.
    const image = async (from: string, label: string, text: string, to: string) => {
      give(p, p.f, { "background-image": `linear-gradient(${from})` });
      await settle();
      await typeOver(label, text, { "background-image": `linear-gradient(${to})` });
      return own()["background-image"];
    };
    expect(await image("red,lime,blue", "Stop 2 color", "black", "lime,blue")).toBe(
      "linear-gradient(black,blue)",
    );
    expect(await image("red,lime,blue,white", "Stop 2 color", "black", "red,blue,white")).toBe(
      "linear-gradient(red,blue,white)",
    );
    expect(await image("red,35%,blue", "Stop 2 position", "", "red,lime,blue")).toBe(
      "linear-gradient(red,lime,blue)",
    );
    expect(await image("red,35%,blue", "Stop 2 position", "50%", "red,lime,blue")).toBe(
      "linear-gradient(red,lime,blue)",
    );
    expect(await image("red,35%,blue", "Stop 2 position", "", "red,blue")).toBe(
      "linear-gradient(red,blue)",
    );
    expect(m.messages()[0]).toContain("The list changed meanwhile");
    give(p, p.f, { "grid-template-columns": "10px 20px 30px" });
    await settle();
    await typeOver("Columns 2", "5fr", { "grid-template-columns": "20px 30px" });
    expect(own()["grid-template-columns"]).toBe("5fr 30px");
    await typeOver("Columns 1", "7fr", { "grid-template-columns": "30px" });
    expect(own()["grid-template-columns"]).toBe("30px");
  });

  test("filters as a list of functions", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.click("Add a filter function");
    expect(styles(p, p.f).filter).toBe("blur(4px)");
    await m.choose("Filter 1 function", "grayscale");
    expect(styles(p, p.f).filter).toBe("grayscale(100%)");
    await m.type("Filter 1 value", "50%");
    expect(styles(p, p.f).filter).toBe("grayscale(50%)");
    await m.click("Remove filter 1");
    expect(styles(p, p.f).filter).toBeUndefined();
  });

  test("a token inside a value shows as text: edited whole, never overwritten by Add (#160)", async () => {
    const p = setup();
    p.execute("setToken", { name: "--ink", type: "color", value: "#111111" });
    p.execute("setToken", { name: "--s", type: "dimension", value: "4px" });
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [
        { property: "box-shadow", value: "0 1px 2px var(--ink)" },
        { property: "filter", value: "blur(var(--s))" },
        { property: "min-width", value: "calc(var(--s) * 2)" },
      ],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    for (const property of ["box-shadow", "filter", "min-width"]) {
      expect(m.q(`[data-properties="${property}"] .od-token-chip`)).toBeNull();
    }
    expect(m.field("Shadows")?.value).toBe("0 1px 2px var(--ink)");
    expect(m.field("Filter")?.value).toBe("blur(var(--s))");
    for (const label of ["Add a shadow", "Add a filter function"]) {
      expect(m.q<HTMLButtonElement>(`[aria-label="${label}"]`)?.disabled).toBe(true);
    }
    await m.type("Shadows", "0 1px 3px var(--ink)");
    expect(styles(p, p.f)["box-shadow"]).toBe("0 1px 3px var(--ink)");
    await m.type("Shadows", "0 1px 3px red");
    expect(m.field("Shadow 1 blur")?.value).toBe("3px");
  });

  test("a partial color has no swatch to open, a partial weight is a text field (#160 review)", async () => {
    const p = setup();
    p.execute("setToken", { name: "--fade", type: "number", value: "0.5" });
    p.execute("setToken", { name: "--w", type: "fontWeight", value: "500" });
    const color = "rgb(255 0 0/var(--fade))";
    const text = p.execute("createNode", {
      parent: p.a,
      type: "Text",
      tag: "p",
      name: "T",
      text: "x",
    }).nodeId!;
    p.execute("setStyles", {
      nodeIds: [text],
      declarations: [
        { property: "background-color", value: color },
        { property: "border", value: "1px solid red" },
        { property: "border-top-color", value: color },
        { property: "font-weight", value: "calc(var(--w) + 100)" },
      ],
    });
    p.host.select([text]);
    const m = mount(p);
    await settle();
    expect(m.q('[data-properties="background-color"] .od-swatch')).toBeNull();
    expect(m.q('[data-properties="border-top-color"] .od-swatch')).toBeNull();
    expect(m.q('[data-properties="color"] .od-swatch')).not.toBeNull();
    expect(m.q('[data-properties="font-weight"] .od-dropdown')).toBeNull();
    await m.type("Weight", "calc(var(--w) + 200)");
    expect(styles(p, text)["font-weight"]).toBe("calc(var(--w) + 200)");
    await m.type("Weight", "700");
    expect(m.q('[data-properties="font-weight"] .od-dropdown')).not.toBeNull();
  });

  test("raw declarations: listed, edited, removed and added as text", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "margin-top", value: "4px" }],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    expect(m.q('[data-section="raw"] [data-properties="margin-top"]')).not.toBeNull();
    await m.type("margin-top", "6px");
    expect(styles(p, p.f)["margin-top"]).toBe("6px");
    await m.type("New declaration", "z-index: 3");
    expect(styles(p, p.f)["z-index"]).toBe("3");
    await m.type("margin-top", "");
    expect(styles(p, p.f)["margin-top"]).toBeUndefined();
    await m.type("New declaration", "cursor: pointer");
    expect(m.messages().join(" ")).toContain("`cursor` is not supported");
  });

  test("an Image's fit, and Replace sets its source", async () => {
    const p = setup();
    const image = p.execute("createNode", {
      parent: p.a,
      type: "Image",
      tag: "img",
      name: "I",
      src: ASSETS[0],
    }).nodeId!;
    p.host.select([image]);
    const m = mount(p);
    await settle();
    await m.choose("Fit", "cover");
    expect(styles(p, image)["object-fit"]).toBe("cover");
    p.choose({ ok: true, src: ASSETS[1]!, width: 8, height: 6 });
    const button = Array.from(m.container.querySelectorAll("button")).find((one) =>
      one.textContent?.startsWith("Replace"),
    )!;
    button.dispatchEvent(new m.window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await settle();
    expect(p.doc.nodes[image]).toMatchObject({ src: ASSETS[1] });
    p.choose({ ok: false, reason: "failed", message: "Not an image." });
    button.dispatchEvent(new m.window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await settle();
    expect(m.messages()).toContain("Not an image.");
  });

  test("a drag in the color picker is one gesture, one history entry", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    await m.click("Fill: pick a color");
    const hue = m.q('[aria-label="Hue"]')!;
    const area = m.q('[aria-label="Saturation and brightness"]')!;
    m.pointer("pointerdown", area, 10);
    m.pointer("pointermove", area, 20);
    m.pointer("pointerup", area, 20);
    await settle();
    expect(p.gestures).toEqual([{ kept: true, runs: 2 }]);
    expect(styles(p, p.f)["background-color"]).toMatch(/^#[0-9a-f]{6}$/);
    expect(hue).not.toBeNull();
    // Typed in a field, a color is one command.
    await m.type("RGB", "rgb(255 0 0)");
    expect(styles(p, p.f)["background-color"]).toBe("rgb(255 0 0)");
  });

  test("no control writes the document other than through a registered command", async () => {
    const p = setup();
    p.execute("setToken", { name: "--brand", type: "color", value: "red" });
    p.host.select([p.f, p.t]);
    const m = mount(p);
    await settle();
    const before = serializeDocument(p.doc);
    const from = p.runs.length;
    // Every text field of the panel gets a value it may refuse.
    const labels = Array.from(m.container.querySelectorAll<HTMLInputElement>("input.od-field"))
      .map((one) => one.getAttribute("aria-label")!)
      .filter((label) => !label.startsWith("New token"));
    for (const label of labels) {
      // oxlint-disable-next-line no-await-in-loop -- each edit renders the panel the next one reads
      if (m.field(label) !== null) await m.type(label, "1px");
    }
    const runs = p.runs.slice(from);
    for (const run of runs)
      expect(COMMAND_NAMES).toContain(run.name as (typeof COMMAND_NAMES)[number]);
    expect(runs.length).toBeGreaterThanOrEqual(15);
    // The same commands replayed on the document from before give the same document: nothing
    // changed it outside them.
    const copy = JSON.parse(before) as Document;
    const context = { ids: createIdGenerator("r") };
    for (const run of runs) executeCommand(copy, run.name, run.input, context);
    expect(serializeDocument(copy)).toBe(serializeDocument(p.doc));
    expect(serializeDocument(p.doc)).not.toBe(before);
  });

  test("no native select in any section, for every kind of selection (acceptance)", async () => {
    const p = setup();
    p.execute("setToken", { name: "--brand", type: "color", value: "red" });
    p.execute("addMode", { name: "dark" });
    const create = (type: string, tag: string, extra: object) =>
      p.execute("createNode", { parent: p.a, type, tag, name: type, ...extra }).nodeId!;
    const image = create("Image", "img", { src: ASSETS[0] });
    const everything = create("Frame", "div", {});
    p.execute("setStyles", {
      nodeIds: [everything],
      declarations: [
        ...MVP_PROPERTIES.map((property) => ({
          property,
          value: CSS_EXAMPLES[property]!.accepted[0]![1],
        })),
        { property: "display", value: "flex" },
        { property: "filter", value: "blur(2px)" },
        { property: "backdrop-filter", value: "blur(2px)" },
        { property: "box-shadow", value: "0 1px red" },
      ],
    });
    const m = mount(p);
    const seen = new Set<string>();
    for (const ids of [[], [p.a], [p.t], [image], [everything], [p.f, p.t, image]]) {
      p.host.select(ids);
      // oxlint-disable-next-line no-await-in-loop -- one selection at a time in one panel
      await settle();
      for (const section of m.container.querySelectorAll("[data-section]")) {
        seen.add(section.getAttribute("data-section")!);
        expect(section.querySelectorAll("select, datalist")).toHaveLength(0);
      }
    }
    expect([...seen].toSorted()).toEqual(
      [...SECTIONS, "color", "mode", "notes", "page", "raw", "tokens-color"].toSorted() as string[],
    );
  });

  test("every control round-trips the CSS examples, on one node and over mixed values (acceptance)", async () => {
    const problems: string[] = [];
    const p = setup();
    const pair = { Frame: [p.f, p.g], Text: [p.t, ""], Image: ["", ""] };
    const create = (type: string, tag: string, extra: object) =>
      p.execute("createNode", { parent: p.a, type, tag, name: type, ...extra }).nodeId!;
    pair.Text[1] = create("Text", "p", { text: "y" });
    pair.Image = [0, 1].map(() => create("Image", "img", { src: ASSETS[0] }));
    const m = mount(p);
    /** What the control of `property` shows: a list, pressed buttons or a text. */
    const read = (property: string) => {
      const box = m.q(`[data-properties="${property}"]`);
      const control = box?.querySelector(".od-dropdown, .od-segmented, input.od-field");
      if (control === null || control === undefined) return { control: null, value: null };
      if (control instanceof m.window.HTMLInputElement) {
        const input = control as unknown as HTMLInputElement;
        return { control: "text", value: input.value || null, empty: input.placeholder };
      }
      if (control.classList.contains("od-segmented")) {
        const pressed = control.querySelectorAll('[aria-pressed="true"]');
        return {
          control: "segments",
          value: pressed.length === 1 ? pressed[0]!.getAttribute("data-value") : null,
        };
      }
      return {
        control: "list",
        value: control.getAttribute("data-value"),
        empty: control.textContent,
      };
    };
    /** Sets `value` through the control: picked, pressed or typed. */
    const write = async (property: string, value: string) => {
      const box = m.q(`[data-properties="${property}"]`)!;
      const { control } = read(property);
      if (control === "list") {
        await m.choose(box.querySelector(".od-dropdown")!.getAttribute("aria-label")!, value);
      } else if (control === "segments") {
        const segment = box.querySelector<HTMLElement>(`.od-segment[data-value="${value}"]`);
        if (segment === null) throw new Error(`no segment ${value}`);
        segment.click();
        await settle();
      } else await m.type(box.querySelector("input")!.getAttribute("aria-label")!, value);
    };
    /** The values the control has a button or a line for. */
    const lines = async (property: string): Promise<string[]> => {
      const box = m.q(`[data-properties="${property}"]`)!;
      const { control } = read(property);
      if (control === "text") return [];
      const button = box.querySelector<HTMLElement>(".od-dropdown");
      button?.click();
      await settle();
      const found = box.querySelectorAll(".od-segment, .od-popup .od-option");
      const values = Array.from(found, (one) => one.getAttribute("data-value") ?? "");
      button?.click();
      await settle();
      return values.filter((value) => value !== "");
    };
    // Those with an enumerated control, and the font: shown and edited as one value.
    const properties = {
      Frame: [
        "display",
        "flex-direction",
        "flex-wrap",
        "justify-content",
        "align-items",
        "align-content",
        "grid-auto-flow",
        "grid-auto-columns",
        "grid-auto-rows",
        "justify-items",
        "justify-self",
        "align-self",
        "position",
        "transform-origin",
      ],
      Text: ["font-weight", "font-style", "text-align", "line-height", "letter-spacing"],
      Image: ["object-fit", "object-position"],
    };
    const base = [
      { property: "display", value: "flex" },
      { property: "flex-wrap", value: "wrap" },
    ];
    let count = 0;
    const unlisted: string[] = [];
    /* oxlint-disable no-await-in-loop -- one panel, one value at a time */
    for (const type of ["Frame", "Text", "Image"] as const) {
      const [one, two] = pair[type] as [string, string];
      for (const property of properties[type]) {
        // Set, so a control that shows only where it applies does.
        const [example] = CSS_EXAMPLES[property]!.accepted;
        p.execute("setStyles", {
          nodeIds: [one],
          declarations: [...(type === "Frame" ? base : []), { property, value: example![1] }],
        });
        p.host.select([one]);
        await settle();
        const values = [
          ...new Set([
            ...CSS_EXAMPLES[property]!.accepted.map(([, value]) => value),
            ...(await lines(property)),
          ]),
        ];
        for (const value of values) {
          const set = (nodeId: string, next: string | null) =>
            p.execute("setStyles", {
              nodeIds: [nodeId],
              declarations: [
                ...(type === "Frame" && next !== null ? base : []),
                { property, value: next },
              ],
            });
          const bad = (what: string, got: unknown) =>
            problems.push(`${property}: ${value}: ${what}: ${JSON.stringify(got)}`);
          count++;
          set(one, value);
          set(two, null);
          p.host.select([one]);
          await settle();
          const shown = read(property);
          if (shown.value !== value) bad("shows", shown);
          // Mixed: shown as such, and the value picked is written to both.
          p.host.select([one, two]);
          await settle();
          const mixed = read(property);
          if (mixed.value !== null || (mixed.empty ?? "Mixed") !== "Mixed") bad("mixed", mixed);
          // Set elsewhere to something else, so the control has no line of its own for the value.
          set(two, values.find((candidate) => candidate !== value) ?? null);
          await settle();
          if (mixed.control !== "text" && !(await lines(property)).includes(value)) {
            unlisted.push(`${property}: ${value}`);
            continue;
          }
          await write(property, value);
          for (const id of [one, two]) {
            if (styles(p, id)[property] !== value) bad("writes", styles(p, id)[property]);
          }
        }
        for (const id of [one, two]) {
          p.execute("setStyles", { nodeIds: [id], declarations: [{ property, value: null }] });
        }
      }
    }
    /* oxlint-enable no-await-in-loop */
    expect(problems).toEqual([]);
    // The ones with no button or line of their own: shown on a node that sets them (above), set
    // elsewhere from the Declarations field.
    expect(unlisted).toEqual([
      "display: -webkit-box",
      "font-weight: bold",
      "font-style: oblique 10deg",
      "font-style: oblique -90deg",
      "font-style: oblique 0.25turn",
      "font-style: oblique 2rad",
    ]);
    expect(count).toBeGreaterThan(60);
  }, 60_000);

  test("an unset value shows the one the canvas does, muted; nodes that differ show Mixed", async () => {
    const p = setup();
    p.computed.set(p.t, {
      "font-weight": "400",
      "font-size": "16px",
      "line-height": "normal",
      "font-style": "normal",
      "text-align": "start",
      "font-family": '"Inter Tight", sans-serif',
      color: "rgb(255, 0, 0)",
      opacity: "1",
      display: "block",
    });
    p.host.select([p.t]);
    const m = mount(p);
    await settle();
    const list = (label: string) => m.q(`.od-dropdown[aria-label="${label}"] .od-dropdown-text`)!;
    expect(list("Weight").textContent).toBe("400 Regular");
    expect(list("Weight").hasAttribute("data-empty")).toBe(true);
    expect(list("Font").textContent).toBe("Inter Tight");
    expect(m.field("Line height")?.placeholder).toBe("normal");
    expect(m.field("Opacity")?.placeholder).toBe("100%");
    expect(m.field("Color")?.placeholder).toBe("#ff0000");
    expect(m.q('[data-properties="color"] .od-swatch')?.style.getPropertyValue("--od-swatch")).toBe(
      "rgb(255, 0, 0)",
    );
    // The button that applies is marked, not pressed.
    const align = m.q('[aria-label="Align: left"]')!;
    expect([align.getAttribute("aria-pressed"), align.hasAttribute("data-fallback")]).toEqual([
      "false",
      true,
    ]);
    // A scrub starts from it.
    const size = m.q('[data-properties="font-size"] .od-cell-icon')!;
    m.pointer("pointerdown", size, 0);
    m.pointer("pointermove", size, 4);
    m.pointer("pointerup", size, 4);
    await settle();
    expect(styles(p, p.t)["font-size"]).toBe("20px");
    // Two nodes that inherit different values.
    p.computed.set(p.f, { opacity: "1", "font-weight": "700" });
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "font-style", value: "italic" }],
    });
    p.host.select([p.f, p.t]);
    await settle();
    expect(list("Weight").textContent).toBe("Mixed");
  });

  test("a value inherited follows the ancestor that gives it", async () => {
    const p = setup();
    const weight = () => styles(p, p.a)["font-weight"] ?? "400";
    p.host.computed = (id) =>
      id === p.t ? { getPropertyValue: (name) => (name === "font-weight" ? weight() : "") } : null;
    p.host.select([p.t]);
    const m = mount(p);
    await settle();
    const shown = () => m.q('.od-dropdown[aria-label="Weight"]')?.textContent;
    expect(shown()).toBe("400 Regular");
    p.execute("setStyles", {
      nodeIds: [p.a],
      declarations: [{ property: "font-weight", value: "700" }],
    });
    await settle();
    expect(shown()).toBe("700 Bold");
  });

  test("a size or an offset no style sets is never read from the canvas: that would lay it out", async () => {
    const p = setup();
    const read = new Set<string>();
    p.host.computed = () => ({
      getPropertyValue: (name) => {
        read.add(name);
        return "";
      },
    });
    p.execute("setStyles", {
      nodeIds: [p.a, p.f],
      declarations: [{ property: "position", value: "relative" }],
    });
    p.host.select([p.a, p.f]);
    const m = mount(p);
    await settle();
    expect(m.field("Top")?.placeholder).toBe("auto");
    expect(read).toContain("opacity");
    for (const property of ["width", "height", "top", "right", "bottom", "left"]) {
      expect(read).not.toContain(property);
    }
  });

  test("the alignment grid sets both axes in one command, and shows them", async () => {
    const p = setup();
    p.host.select([p.a]);
    const m = mount(p);
    await settle();
    await m.click("Align children: bottom center");
    expect(p.runs).toHaveLength(1);
    expect(styles(p, p.a)).toMatchObject({
      "justify-content": "center",
      "align-items": "flex-end",
    });
    const marked = () =>
      Array.from(m.container.querySelectorAll(".od-align-cell[data-on]"), (one) =>
        one.getAttribute("aria-label")?.replace("Align children: ", ""),
      );
    expect(marked()).toEqual(["bottom center"]);
    await m.choose("Justify", "space-between");
    expect(marked()).toEqual(["bottom left", "bottom center", "bottom right"]);
    await m.choose("Align", "");
    expect(styles(p, p.a)["align-items"]).toBeUndefined();
    // Off a container it says nothing: no grid.
    p.host.select([p.f]);
    await settle();
    expect(m.q(".od-align")).toBeNull();
  });

  test("a minimum or a maximum shows once set, or added, for the selection it was added to", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "max-width", value: "320px" }],
    });
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    expect(m.field("Max width")?.value).toBe("320px");
    expect(m.field("Min width")).toBeNull();
    await m.click("Add a limit or a side");
    const offered = Array.from(m.container.querySelectorAll(".od-popup .od-option"), (one) =>
      one.getAttribute("data-value"),
    );
    expect(offered).toEqual(["min-width", "min-height", "max-height"]);
    m.q('.od-option[data-value="min-width"]')!.click();
    await settle();
    expect(m.window.document.activeElement as unknown).toBe(m.field("Min width"));
    await m.type("Min width", "100px");
    expect(styles(p, p.f)["min-width"]).toBe("100px");
    p.host.select([p.g]);
    await settle();
    expect(m.field("Min width")).toBeNull();
  });

  test("a section folds from its title, and stays so for another selection", async () => {
    const p = setup();
    p.host.select([p.f]);
    const m = mount(p);
    await settle();
    const toggle = () => m.q('[data-section="layout"] .od-section-toggle')!;
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    toggle().click();
    await settle();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(m.q('[data-properties="display"]')).toBeNull();
    expect(m.folded.value).toEqual(new Set(["layout"]));
    p.host.select([p.g]);
    await settle();
    expect(m.q('[data-properties="display"]')).toBeNull();
    toggle().click();
    await settle();
    expect(m.q('[data-properties="display"]')).not.toBeNull();
  });

  test("Space and Enter on a button of the panel are its own; other keys still reach the canvas", async () => {
    const p = setup();
    p.host.select([p.a]);
    const m = mount(p);
    await settle();
    const reached: string[] = [];
    m.window.addEventListener("keydown", (event) => {
      reached.push((event as unknown as KeyboardEvent).key);
    });
    const press = (target: Element, key: string) =>
      target.dispatchEvent(
        new m.window.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event,
      );
    const button = m.q('[aria-label="Direction: column"]')!;
    for (const key of [" ", "Enter", "Escape"]) press(button, key);
    expect(reached).toEqual(["Escape"]);
    // In a list that is open, every key is the list's.
    await m.click("Display");
    for (const key of ["ArrowDown", "Delete", "z"]) press(m.q(".od-popup .od-options")!, key);
    expect(reached).toEqual(["Escape"]);
  });

  test("the tokens by type, and a color picked for one mode, live, in one history entry", async () => {
    const p = setup();
    p.execute("setToken", { name: "--space", type: "dimension", value: "8px" });
    p.execute("setToken", { name: "--ink", type: "color", value: "#111111" });
    p.execute("setToken", { name: "--brand", type: "color", value: "#ff0000" });
    p.execute("addMode", { name: "dark" });
    const m = mount(p);
    await settle();
    const groups = Array.from(m.container.querySelectorAll(".od-tokens[data-type]"), (group) => [
      group.getAttribute("aria-label"),
      ...Array.from(group.querySelectorAll("[data-token]"), (row) =>
        row.getAttribute("data-token"),
      ),
    ]);
    expect(groups).toEqual([
      ["Colors", "--brand", "--ink"],
      ["Dimensions", "--space"],
    ]);
    await m.click("Mode shown on the canvas: dark");
    await m.click("Token --brand value in dark: pick a color");
    const hue = m.q('[aria-label="Hue"]')!;
    m.pointer("pointerdown", hue, 10);
    m.pointer("pointermove", hue, 20);
    m.pointer("pointerup", hue, 20);
    await settle();
    expect(p.gestures).toEqual([{ kept: true, runs: 2 }]);
    expect(p.runs.at(-1)).toMatchObject({ name: "setToken", input: { mode: "dark" } });
    // Pointed to another token: to itself is not offered.
    const tokens = Array.from(
      m.container.querySelectorAll('[aria-label="Color tokens"] .od-swatch'),
      (one) => one.getAttribute("aria-label"),
    );
    expect(tokens).toEqual(["--ink"]);
    await m.click("--ink");
    expect(p.doc.tokens.items["--brand"]?.values).toEqual({
      default: "#ff0000",
      dark: "var(--ink)",
    });
  });

  test("a scrub that makes the sides equal goes on: the control keeps its fields until it ends", async () => {
    const p = setup();
    p.execute("setStyles", {
      nodeIds: [p.a],
      declarations: [
        { property: "padding", value: "12px 12px 10px 12px" },
        { property: "border-radius", value: "4px 4px 2px 4px" },
        { property: "gap", value: "10px 12px" },
        { property: "border", value: "3px solid red" },
        { property: "border-bottom-width", value: "1px" },
      ],
    });
    p.host.select([p.a]);
    const m = mount(p);
    await settle();
    for (const [property, label, from, over] of [
      ["padding-bottom", ".od-cell-icon", "10px", "14px"],
      ["border-bottom-right-radius", ".od-cell-icon", "2px", "6px"],
      ["row-gap", ".od-cell-icon", "10px", "14px"],
      ["border-bottom-width", "", "1px", "5px"],
    ] as const) {
      const scrubbed =
        label === ""
          ? m.q('.od-border[data-side="bottom"] .od-label')!
          : m.q(`[data-properties="${property}"] ${label}`)!;
      m.pointer("pointerdown", scrubbed, 0);
      /* oxlint-disable no-await-in-loop -- one scrub at a time, each step rendered */
      for (const x of [1, 2, 4]) {
        m.pointer("pointermove", scrubbed, x);
        await settle();
      }
      expect([property, styles(p, p.a)[property], scrubbed.isConnected]).toEqual([
        property,
        over,
        true,
      ]);
      scrubbed.dispatchEvent(
        new m.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
      );
      await settle();
      /* oxlint-enable no-await-in-loop */
      expect([property, styles(p, p.a)[property]]).toEqual([property, from]);
    }
    // Released where they are equal, the control is simple again.
    const bottom = m.q('[data-properties="padding-bottom"] .od-cell-icon')!;
    m.pointer("pointerdown", bottom, 0);
    m.pointer("pointermove", bottom, 2);
    await settle();
    m.pointer("pointerup", bottom, 2);
    await settle();
    expect(p.gestures.at(-1)).toEqual({ kept: true, runs: 1 });
    expect(m.field("Padding vertical")?.value).toBe("12px");
  });

  test("a token's picker offers the other tokens' colors in the mode it edits", async () => {
    const p = setup();
    p.execute("addMode", { name: "dark" });
    p.execute("setToken", { name: "--ink", type: "color", value: "#ffffff" });
    p.execute("setToken", { name: "--ink", type: "color", value: "#000000", mode: "dark" });
    p.execute("setToken", { name: "--brand", type: "color", value: "#ff0000" });
    const m = mount(p);
    await settle();
    await m.click("Mode shown on the canvas: dark");
    await m.click("Token --brand value in dark: pick a color");
    const offered = () =>
      m
        .q('[aria-label="Color tokens"] [aria-label="--ink"]')
        ?.style.getPropertyValue("--od-swatch");
    expect(offered()).toBe("#000000");
    // Another mode is another value: its picker opens for it alone.
    await m.click("Mode shown on the canvas: default");
    expect(offered()).toBeUndefined();
    await m.click("Token --brand value in default: pick a color");
    expect(offered()).toBe("#ffffff");
  });
});

describe("the font picker", () => {
  const FAMILIES: FontFamilies = {
    installed: [
      {
        family: "Georgia",
        faces: [
          { weight: 400, style: "normal" },
          { weight: 700, style: "normal" },
        ],
      },
    ],
    installedError: null,
    google: [
      { family: "Inter", faces: [{ weight: 400, style: "normal" }] },
      { family: "Lora", faces: [500, 600].map((weight) => ({ weight, style: "normal" as const })) },
    ],
  };

  async function open() {
    const p = setup();
    p.fontFamilies.value = FAMILIES;
    p.cachedFonts.value = [{ family: "Inter", weight: 400, style: "normal", src: "opendesign:x" }];
    p.execute("setStyles", {
      nodeIds: [p.t],
      declarations: [{ property: "font-family", value: "Georgia, serif" }],
    });
    p.host.select([p.t]);
    const m = mount(p);
    await settle();
    await m.click("Font");
    const rows = () =>
      Array.from(m.container.querySelectorAll<HTMLElement>(".od-font"), (row) => [
        row.dataset.value,
        row.dataset.source,
      ]);
    const search = async (text: string) => {
      const input = m.field("Search fonts")!;
      input.value = text;
      input.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
      await settle();
    };
    const press = async (key: string) => {
      m.field("Search fonts")!.dispatchEvent(
        new m.window.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event,
      );
      await settle();
    };
    return { p, m, rows, search, press };
  }

  test("lists what the computer has, then Google Fonts, each available one in its own face", async () => {
    const { p, m, rows, search } = await open();
    expect(p.fontCalls).toContain("load");
    expect(rows()).toEqual([
      ["Georgia", "installed"],
      ["Inter", "cached"],
      ["Lora", "google"],
    ]);
    const face = (family: string) =>
      m.q(`.od-font[data-value="${family}"] .od-option-label`)!.style.fontFamily;
    expect(face("Inter")).toContain("Inter");
    expect(face("Lora")).toBe("");
    // A family of the cache is made usable to show its name.
    expect(p.fontCalls).toContain("preview Inter");
    await search("lo");
    expect(rows()).toEqual([["Lora", "google"]]);
    await search("zzz");
    expect(rows()).toEqual([]);
    expect(m.q(".od-fonts .od-panel-empty")?.textContent).toBe("No font has this name.");
  });

  test("a pick keeps the fallbacks, and downloads a Google family the computer does not have", async () => {
    const { p, m, search, press } = await open();
    const { promise, resolve: done } = Promise.withResolvers<FontAdded>();
    p.adding(promise);
    await search("lora");
    await press("Enter");
    expect(m.q(".od-popup")).toBeNull();
    expect(styles(p, p.t)["font-family"]).toBe('"Lora",serif');
    expect(p.fontCalls).toContain("add Lora");
    expect(m.q(".od-field-note")?.textContent).toBe("Downloading Lora…");
    done({ ok: false, message: "Google Fonts could not be reached." });
    await settle();
    expect(m.q(".od-field-note")).toBeNull();
    expect(m.messages()).toEqual(["Google Fonts could not be reached."]);
    // The weights are the family's.
    await m.click("Weight");
    const weights = Array.from(m.container.querySelectorAll(".od-popup .od-option"), (one) =>
      one.getAttribute("data-value"),
    );
    expect(weights).toEqual(["", "500", "600"]);
  });

  test("a download that ends after another selection says nothing there", async () => {
    const { p, m, search, press } = await open();
    const { promise, resolve: done } = Promise.withResolvers<FontAdded>();
    p.adding(promise);
    await search("lora");
    await press("Enter");
    p.host.select([p.f, p.t]);
    await settle();
    done({ ok: false, message: "No network." });
    await settle();
    expect(m.messages()).toEqual([]);
    expect(m.q(".od-field-note")).toBeNull();
  });

  test("the whole stack stays editable as text", async () => {
    const { p, m } = await open();
    expect(m.field("Font stack")?.value).toBe(styles(p, p.t)["font-family"]!);
    await m.type("Font stack", "Georgia, 'Times New Roman', serif");
    expect(styles(p, p.t)["font-family"]).toBe('Georgia,"Times New Roman",serif');
    await m.type("Font stack", "");
    expect(styles(p, p.t)["font-family"]).toBeUndefined();
  });

  test("a refused stack is said in the popup, which covers the control, then by the control", async () => {
    const { m } = await open();
    await m.type("Font stack", "Georgia,, serif");
    expect(m.messages()).toHaveLength(1);
    expect(m.q(".od-popup .od-field-message")).not.toBeNull();
    await m.click("Font");
    expect(m.q(".od-popup")).toBeNull();
    expect(m.messages()).toHaveLength(1);
  });

  test("a stack typed as a token closes the popup: unbound, the picker is closed", async () => {
    const { p, m } = await open();
    p.execute("setToken", { name: "--face", type: "fontFamily", value: "Georgia" });
    await m.type("Font stack", "var(--face)");
    expect(styles(p, p.t)["font-family"]).toBe("var(--face)");
    expect(m.q(".od-popup")).toBeNull();
    p.execute("setStyles", {
      nodeIds: [p.t],
      declarations: [{ property: "font-family", value: "Georgia" }],
    });
    await settle();
    expect(m.q('.od-dropdown[aria-label="Font"]')?.textContent).toBe("Georgia");
    expect(m.q(".od-popup")).toBeNull();
  });

  test("arrows pressed before the families are known leave the keyboard on the first", async () => {
    const { p, m, press } = await open();
    p.fontFamilies.value = null;
    p.cachedFonts.value = [];
    await settle();
    expect(m.q(".od-font")).toBeNull();
    await press("ArrowDown");
    await press("ArrowUp");
    p.fontFamilies.value = FAMILIES;
    await settle();
    expect(m.q(".od-font[data-active]")?.dataset.value).toBe("Georgia");
  });

  test("a pick for nodes whose stacks differ keeps each one's fallbacks, in one history entry", async () => {
    const { p, m, press } = await open();
    const { promise, resolve: done } = Promise.withResolvers<FontAdded>();
    p.adding(promise);
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "font-family", value: "Arial, monospace" }],
    });
    p.host.select([p.t, p.f]);
    await settle();
    expect(m.q('.od-dropdown[aria-label="Font"]')?.textContent).toBe("Mixed");
    const search = m.field("Search fonts")!;
    search.value = "lora";
    search.dispatchEvent(new m.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
    await press("Enter");
    expect(styles(p, p.t)["font-family"]).toBe('"Lora",serif');
    expect(styles(p, p.f)["font-family"]).toBe('"Lora",monospace');
    // What comes of its download is said for both.
    expect(m.q(".od-field-note")?.textContent).toBe("Downloading Lora…");
    done({ ok: false, message: "No network." });
    await settle();
    expect(m.messages()).toEqual(["No network."]);
    const undone = p.session.undo();
    if (undone.ok) p.host.store.applyPatches(undone.patches);
    expect(styles(p, p.t)["font-family"]).toBe("Georgia,serif");
    expect(styles(p, p.f)["font-family"]).toBe("Arial,monospace");
  });

  test("one family with other fallbacks on each node: it shows, with its weights; the stack is mixed", async () => {
    const { p, m, search, press } = await open();
    await m.click("Font");
    p.execute("setStyles", {
      nodeIds: [p.f],
      declarations: [{ property: "font-family", value: "Arial, monospace" }],
    });
    p.execute("setStyles", {
      nodeIds: [p.t],
      declarations: [{ property: "font-family", value: "Inter, serif" }],
    });
    p.host.select([p.t, p.f]);
    await settle();
    const font = () => m.q('.od-dropdown[aria-label="Font"]')?.textContent;
    const weights = async () => {
      await m.click("Weight");
      const offered = Array.from(m.container.querySelectorAll(".od-popup .od-option"), (one) =>
        one.getAttribute("data-value"),
      );
      await m.click("Weight");
      return offered;
    };
    expect(font()).toBe("Mixed");
    expect(await weights()).toHaveLength(10);
    await m.click("Font");
    await search("georgia");
    await press("Enter");
    expect(styles(p, p.t)["font-family"]).toBe('"Georgia",serif');
    expect(styles(p, p.f)["font-family"]).toBe('"Georgia",monospace');
    expect(font()).toBe("Georgia");
    expect(await weights()).toEqual(["", "400", "700"]);
    await m.click("Font");
    expect(m.q('.od-font[aria-selected="true"]')?.dataset.value).toBe("Georgia");
    expect(m.field("Font stack")?.value).toBe("");
    expect(m.field("Font stack")?.placeholder).toBe("Mixed");
  });

  test("a download says nothing of a font the node no longer has", async () => {
    const { p, m, search, press } = await open();
    const { promise, resolve: done } = Promise.withResolvers<FontAdded>();
    p.adding(promise);
    await search("lora");
    await press("Enter");
    expect(m.q(".od-field-note")).not.toBeNull();
    p.execute("setStyles", {
      nodeIds: [p.t],
      declarations: [{ property: "font-family", value: "Georgia, serif" }],
    });
    await settle();
    expect(m.q(".od-field-note")).toBeNull();
    done({ ok: false, message: "No network." });
    await settle();
    expect(m.messages()).toEqual([]);
  });
});

test("where nothing can be written, the panel shows the values and only the mode shown changes", async () => {
  const p = setup();
  p.execute("addMode", { name: "dark" });
  p.execute("setToken", { name: "--ink", type: "color", value: "#112233" });
  p.execute("setStyles", {
    nodeIds: [p.f],
    declarations: [{ property: "color", value: "#445566" }],
  });
  p.selection.value = [p.f];
  const m = mount({ ...p, host: { ...p.host, writable: false } });
  await settle();
  const enabled = () =>
    [...m.container.querySelectorAll("input, button, select")]
      .filter((control) => control.closest("fieldset[disabled]") === null)
      .map((control) => control.getAttribute("title") ?? control.textContent);
  // The folds of the sections, and the token mode the canvas shows.
  expect(enabled().filter((name) => !/^(Show|Hide) /.test(name ?? ""))).toEqual([
    "default",
    "dark",
  ]);
  expect(m.field("Token --ink value in default")?.value).toBe("#112233");
  expect(m.container.textContent).not.toContain("New token");
  expect(m.field("New declaration")).toBeNull();
  // An empty list is nothing to show.
  expect(m.shown().has("box-shadow")).toBe(false);
  // Nor is there a number to scrub.
  expect(m.container.querySelectorAll("[data-scrub]")).toHaveLength(0);
  const dark = [...m.container.querySelectorAll("button")].find((b) => b.textContent === "dark")!;
  dark.click();
  await settle();
  expect(p.shownMode.value).toBe("dark");
  expect(p.runs).toEqual([]);
});
