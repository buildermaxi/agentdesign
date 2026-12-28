import { describe, expect, test } from "bun:test";
import { signal } from "@preact/signals";
import { h, render } from "preact";
import {
  createPanelLayout,
  PANEL_DEFAULT_WIDTH,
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
  const key = (target: Element, name: string, shiftKey = false) =>
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: name,
        shiftKey,
        bubbles: true,
      }) as unknown as Event,
    );
  return { container, layout, canvas, key };
}

describe("shell", () => {
  test("each panel's toggle is in its first heading, with no row of its own", async () => {
    const m = mountShell();
    await settle();
    const first = (side: string) => {
      const heading = m.container.querySelector(`aside[data-side="${side}"] .od-panel-heading`)!;
      return [heading.textContent, heading.querySelectorAll(".od-panel-toggle").length];
    };
    expect(first("left")).toEqual(["Pages", 1]);
    expect(first("right")).toEqual(["Properties", 1]);
    expect(m.container.querySelectorAll(".od-panel-toggle")).toHaveLength(2);
  });

  test("the splitter says the panel's width and its range, and arrow keys resize it", async () => {
    const m = mountShell();
    await settle();
    const splitter = () => m.container.querySelector<HTMLElement>(".od-splitter")!;
    expect(splitter().getAttribute("aria-valuenow")).toBe(`${PANEL_DEFAULT_WIDTH}`);
    expect(splitter().getAttribute("aria-valuemin")).toBe(`${PANEL_MIN_WIDTH}`);
    expect(splitter().getAttribute("aria-valuemax")).toBe(`${PANEL_MAX_WIDTH}`);
    m.key(splitter(), "ArrowRight");
    await settle();
    expect(m.layout.left.width.value).toBe(PANEL_DEFAULT_WIDTH + 16);
    for (let i = 0; i < 10; i++) m.key(splitter(), "ArrowLeft", true);
    await settle();
    expect(m.layout.left.width.value).toBe(PANEL_MIN_WIDTH);
    expect(splitter().getAttribute("aria-valuenow")).toBe(`${PANEL_MIN_WIDTH}`);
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
