import { describe, expect, test } from "bun:test";
import { WINDOW_COLORS } from "@opendesign/core";
import { Plus } from "lucide-preact";
import { createRef, h, render, type ComponentChild } from "preact";
import { Button, Select, TextInput } from "../src/controls.tsx";
import { HUD_ROLES } from "../src/hud.ts";
import { Icon } from "../src/icon.tsx";
import { page } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

const stylesheet = () => Bun.file(new URL("../src/renderer.css", import.meta.url)).text();

function shown(node: ComponentChild) {
  const { window, container } = page();
  render(node, container);
  return { window, container };
}

describe("the shared controls", () => {
  test("a button submits nothing, says its variant, and takes what a button takes", () => {
    const pressed: string[] = [];
    const { container } = shown([
      h(Button, { onClick: () => pressed.push("normal") }, "Go"),
      h(Button, { variant: "danger", disabled: true, "aria-label": "Delete" }, "X"),
    ]);
    const [go, gone] = [...container.querySelectorAll("button")];
    go!.click();
    gone!.click();
    expect(pressed).toEqual(["normal"]);
    expect(go!.type).toBe("button");
    expect(go!.dataset.variant).toBe("normal");
    expect(gone!.dataset.variant).toBe("danger");
    expect(gone!.disabled).toBe(true);
    expect(gone!.getAttribute("aria-label")).toBe("Delete");
  });

  test("a field hands its element to `ref`, and its class adds to the look", () => {
    const ref = createRef<HTMLInputElement>();
    const { container } = shown(
      h(TextInput, { ref, type: "search", class: "od-home-search", defaultValue: "abc" }),
    );
    expect(ref.current).toBe(container.querySelector("input"));
    expect(ref.current?.value).toBe("abc");
    expect(ref.current?.type).toBe("search");
    expect([...ref.current!.classList]).toEqual(["od-ui-input", "od-home-search"]);
  });

  test("a select stays native: its options, its value, its label", () => {
    const options = ["a", "b"].map((value) => h("option", { value }, value));
    const { container } = shown(h("label", {}, "Sort", h(Select, { value: "b" }, options)));
    const select = container.querySelector("select")!;
    expect(select.value).toBe("b");
    expect(select.options).toHaveLength(2);
    // The arrow says nothing: the label's text is the select's name, as before.
    expect(container.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  test("an icon goes before a button's text, which stays its name; alone, it makes a square", () => {
    const { container } = shown([
      h(Button, { icon: Plus, quiet: true }, "New"),
      h(Button, { icon: Plus, "aria-label": "Add" }),
    ]);
    const [named, square] = [...container.querySelectorAll("button")];
    expect(named!.textContent).toBe("New");
    expect(named!.firstElementChild?.localName).toBe("svg");
    expect(named!.hasAttribute("data-quiet")).toBe(true);
    expect(named!.hasAttribute("data-square")).toBe(false);
    expect(square!.hasAttribute("data-square")).toBe(true);
    expect(square!.getAttribute("aria-label")).toBe("Add");
  });

  test("a field with an icon or a hint is one box in its place, its `ref` still the element", () => {
    const ref = createRef<HTMLInputElement>();
    const { container } = shown(
      h(TextInput, { ref, icon: Plus, hint: "⌘F", class: "od-home-search" }),
    );
    const box = container.querySelector(".od-home-search")!;
    expect(box.localName).toBe("span");
    expect(ref.current).toBe(box.querySelector("input"));
    // What hides the hint once something is typed needs a placeholder.
    expect(ref.current?.placeholder).not.toBe("");
    expect(box.querySelector(".od-ui-input-hint")?.getAttribute("aria-hidden")).toBe("true");
  });

  test("each has its hover, focus and disabled states in the stylesheet", async () => {
    const css = await stylesheet();
    for (const name of ["button", "input", "select"]) {
      for (const state of [":enabled:hover", ":focus-visible", ":disabled"]) {
        expect(css).toContain(`.od-ui-${name}${state}`);
      }
    }
  });
});

describe("the shared icon", () => {
  test("is hidden from assistive technology, its lines as thick at any size", () => {
    const { container } = shown([h(Icon, { of: Plus }), h(Icon, { of: Plus, size: 12 })]);
    const icons = [...container.querySelectorAll("svg")];
    expect(icons.map((icon) => icon.getAttribute("width"))).toEqual(["16", "12"]);
    // In CSS pixels: Lucide's 24 px grid drawn at the icon's size.
    const weights = icons.map(
      (icon) =>
        (Number(icon.getAttribute("stroke-width")) * Number(icon.getAttribute("width"))) / 24,
    );
    for (const weight of weights) expect(weight).toBeCloseTo(1.4);
    for (const icon of icons) expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(container.textContent).toBe("");
  });

  test("in a text, its label is the word read in its place", () => {
    const { container } = shown(h("span", {}, "Gap ", h(Icon, { of: Plus, label: "vertical" })));
    expect(container.textContent).toBe("Gap vertical");
  });
});

/**
 * The elements a design's `var(--od-ui-…)` or `var(--od-font)` would read, among a scene's node and its ancestors: those
 * a rule of `css` that declares one matches. (happy-dom stops custom properties at `all: initial`,
 * unlike Chrome: the smoke test reads the computed value.)
 */
function declaringAbove(css: string): string[] {
  const e = editorOn();
  // The dark palette, nested in its rule, is declared on the same elements.
  const rules = css
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/@media[^{}]*\{[^{}]*\}/g, "")
    .matchAll(/([^{}]+)\{([^{}]*)\}/g);
  const selectors = [...rules]
    .filter(([, , body]) => /(^|[;\s])--od-(ui-[\w-]+|font)\s*:/.test(body!))
    // A pseudo-element holds nothing: no node inherits from it.
    .flatMap(([, selector]) => selector!.split(",").map((one) => one.trim()))
    .filter((selector) => !selector.includes("::"));
  expect(selectors).not.toEqual([]);
  const found: string[] = [];
  let element = e.container.querySelector(`[data-od-id="${e.ids.Inner}"]`);
  expect(element).not.toBeNull();
  for (; element !== null; element = element.parentElement) {
    if (selectors.some((selector) => element!.matches(selector))) found.push(element.className);
  }
  return found;
}

describe("the interface's font", () => {
  test("is named in one place, under a name no design asks for", async () => {
    const css = (await stylesheet()).replaceAll(/\/\*[\s\S]*?\*\//g, "");
    const [face, ...others] = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
    expect(others).toEqual([]);
    expect(face).toContain('font-family: "opendesign UI";');
    // Under its own name, or from the computer, it would hide that a design's Geist is missing.
    expect(css).not.toMatch(/\bGeist\b(?!-Variable\.woff2)|local\(/i);
    expect(css.match(/--od-font:[^;]*;/g)).toEqual([
      '--od-font: "opendesign UI", system-ui, sans-serif;',
    ]);
    const families = [...css.replace(face!, "").matchAll(/[;{\s]font(?:-family)?:\s*([^;]+);/g)]
      .map(([, value]) => value!.replace(/^(?:\d+ )?\d+px(?:\/[\d.]+)? /, ""))
      .map((family) => family.replaceAll(/\s+/g, " "))
      .filter((family) => family !== "inherit" && family !== "ui-monospace, monospace");
    // The first is the page's own, which holds the scene: nothing of the editor shows in it.
    expect(families[0]).toBe("sans-serif");
    expect(new Set(families.slice(1))).toEqual(new Set(["var(--od-font)"]));
  });
});

describe("the shared values (`--od-ui-*`)", () => {
  test("are declared on no element a node of a design inherits from", async () => {
    expect(declaringAbove(await stylesheet())).toEqual([]);
    // What it guards against: declared on the document's area, or on the page.
    expect(declaringAbove(".od-x, .od-document { --od-ui-accent: #0d99ff; }")).toEqual([
      "od-document",
    ]);
    expect(declaringAbove(":root { --od-ui-accent: #0d99ff; }")).toHaveLength(1);
  });

  test("have every role the HUD draws with: a canvas ignores a color it cannot read", async () => {
    const css = await stylesheet();
    const missing = Object.values(HUD_ROLES).filter((role) => !css.includes(`  ${role}: #`));
    expect(missing).toEqual([]);
  });

  test("give the window the canvas's color before its page paints, light then dark", async () => {
    const declared = (await stylesheet()).matchAll(/--od-ui-canvas: (#\w+);/g);
    expect([...declared].map(([, color]) => color!)).toEqual([
      WINDOW_COLORS.light,
      WINDOW_COLORS.dark,
    ]);
  });
});
