import { describe, expect, test } from "bun:test";
import { signal } from "@preact/signals";
import { h, render } from "preact";
import {
  createPanelLayout,
  PANEL_DEFAULT_WIDTHS,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  type PanelHost,
} from "../src/panel-host.ts";
import { Shell } from "../src/panels.tsx";
import { page, panelHost, settle, toolbarHost } from "./helpers.ts";

function mountShell() {
  const { window, container } = page();
  const layout = createPanelLayout();
  const p = panelHost();
  const host = signal<PanelHost | null>(p.host);
  const canvas = window.document.createElement("div") as unknown as HTMLElement;
  render(h(Shell, { layout, host, canvas, toolbar: toolbarHost() }), container);
  /** False once the page took it. */
  const key = (target: Element, name: string, shiftKey = false, more: KeyboardEventInit = {}) =>
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: name,
        shiftKey,
        bubbles: true,
        cancelable: true,
        ...more,
      } as object) as unknown as Event,
    );
  return { container, layout, canvas, key };
}

describe("shell", () => {
  test("each panel's toggle is in its first row, with no row of its own", async () => {
    const m = mountShell();
    await settle();
    const left = m.container.querySelector('aside[data-side="left"] .od-panel-heading')!;
    expect(left.textContent).toBe("Pages");
    expect(left.querySelectorAll(".od-panel-toggle")).toHaveLength(1);
    const right = m.container.querySelector('aside[data-side="right"] .od-panel-tabs')!;
    const tabs = [...right.querySelectorAll<HTMLElement>('[role="tab"]')];
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Design", "Tokens"]);
    expect(right.querySelectorAll(".od-panel-toggle")).toHaveLength(1);
    expect(m.container.querySelectorAll(".od-panel-toggle")).toHaveLength(2);
  });

  test("the right panel shows one tab at a time, picked by mouse or with the arrow keys", async () => {
    const m = mountShell();
    await settle();
    const tab = (id: string) =>
      m.container.querySelector<HTMLElement>(`.od-panel-tab[data-panel-tab="${id}"]`)!;
    const shown = () =>
      ["design", "tokens"].map((id) => tab(id).getAttribute("aria-selected") === "true");
    const modes = () => m.container.querySelector('[data-section="mode"]');
    expect(shown()).toEqual([true, false]);
    tab("tokens").click();
    await settle();
    expect(shown()).toEqual([false, true]);
    expect(modes()).not.toBeNull();
    m.key(tab("tokens"), "ArrowLeft");
    await settle();
    expect(shown()).toEqual([true, false]);
    expect(modes()).toBeNull();
    expect(m.container.ownerDocument.activeElement).toBe(tab("design"));
  });

  test("the splitter says the panel's width and its range, and arrow keys resize it", async () => {
    const m = mountShell();
    await settle();
    const splitter = () => m.container.querySelector<HTMLElement>(".od-splitter")!;
    expect(splitter().getAttribute("aria-valuenow")).toBe(`${PANEL_DEFAULT_WIDTHS.left}`);
    expect(splitter().getAttribute("aria-valuemin")).toBe(`${PANEL_MIN_WIDTH}`);
    expect(splitter().getAttribute("aria-valuemax")).toBe(`${PANEL_MAX_WIDTH}`);
    m.key(splitter(), "ArrowRight");
    await settle();
    expect(m.layout.left.width.value).toBe(PANEL_DEFAULT_WIDTHS.left + 16);
    for (let i = 0; i < 10; i++) m.key(splitter(), "ArrowLeft", true);
    await settle();
    expect(m.layout.left.width.value).toBe(PANEL_MIN_WIDTH);
    expect(splitter().getAttribute("aria-valuenow")).toBe(`${PANEL_MIN_WIDTH}`);
  });

  test("Alt and an arrow go back and forward, whichever of the two has the focus (#111)", async () => {
    const m = mountShell();
    await settle();
    const reached: string[] = [];
    m.container.addEventListener("keydown", (event) => reached.push(event.key));
    const tab = m.container.querySelector('.od-panel-tab[data-panel-tab="design"]')!;
    const targets = [tab, ...m.container.querySelectorAll(".od-splitter")];
    expect(targets).toHaveLength(3);
    for (const target of targets) {
      for (const held of ["altKey", "ctrlKey", "metaKey"]) {
        expect(m.key(target, "ArrowLeft", false, { [held]: true })).toBe(true);
      }
    }
    await settle();
    expect(reached).toHaveLength(9);
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(m.layout.left.width.value).toBe(PANEL_DEFAULT_WIDTHS.left);
    expect(m.layout.right.width.value).toBe(PANEL_DEFAULT_WIDTHS.right);
  });

  test("a collapsed panel keeps only its toggle, and opens back as it was", async () => {
    const m = mountShell();
    await settle();
    m.layout.left.width.value = 300;
    const left = () => m.container.querySelector<HTMLElement>('aside[data-side="left"]')!;
    const toggle = () => left().querySelector<HTMLButtonElement>(".od-panel-toggle")!;
    expect(left().querySelector(".od-layers")).not.toBe(null);
    toggle().click();
    await settle();
    expect(m.layout.left.collapsed.value).toBe(true);
    expect(left().querySelector(".od-layers")).toBe(null);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    toggle().click();
    await settle();
    expect(left().style.width).toBe("300px");
    expect(left().querySelector(".od-layers")).not.toBe(null);
    // The canvas stays where it was put, between the panels.
    expect(m.canvas.parentElement?.classList.contains("od-canvas-slot")).toBe(true);
  });
});
