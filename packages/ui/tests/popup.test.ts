import { describe, expect, test } from "bun:test";
import { h, render } from "preact";
import { Dropdown } from "../src/dropdown.tsx";
import { Segmented } from "../src/segmented.tsx";
import { page, settle } from "./helpers.ts";

const OPTIONS = ["flex-start", "center", "flex-end", "stretch"].map((value) => ({
  value,
  label: value,
}));

function dropdown(props: Partial<Parameters<typeof Dropdown>[0]> = {}) {
  const { window, container } = page();
  const picked: (string | null)[] = [];
  render(
    h(Dropdown, {
      label: "Align",
      value: "center",
      options: OPTIONS,
      onPick: (value) => void picked.push(value),
      ...props,
    }),
    container,
  );
  const q = (selector: string) => container.querySelector<HTMLElement>(selector);
  const button = q(".od-dropdown")!;
  return {
    window,
    container,
    picked,
    button,
    q,
    open: async () => {
      button.click();
      await settle();
    },
    press: async (key: string, target = q(".od-options")!) => {
      target.dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event,
      );
      await settle();
    },
    active: () => q(".od-option[data-active]")?.getAttribute("data-value"),
    values: () =>
      Array.from(container.querySelectorAll(".od-option"), (one) => one.getAttribute("data-value")),
  };
}

describe("a dropdown", () => {
  test("opens on its value, moves with the keyboard and by letters, picks with Enter", async () => {
    const d = dropdown();
    expect(d.button.textContent).toBe("center");
    await d.open();
    expect(d.window.document.activeElement as unknown).toBe(d.q(".od-options"));
    expect(d.active()).toBe("center");
    await d.press("ArrowDown");
    expect(d.active()).toBe("flex-end");
    await d.press("End");
    await d.press("ArrowDown");
    expect(d.active()).toBe("stretch");
    await d.press("f");
    expect(d.active()).toBe("flex-start");
    await d.press("Enter");
    expect(d.picked).toEqual(["flex-start"]);
    expect(d.q(".od-popup")).toBeNull();
    // The focus is back on the button.
    expect(d.window.document.activeElement as unknown).toBe(d.button);
  });

  test("takes the focus once it shows: nothing hidden can have it", async () => {
    const d = dropdown();
    const order: string[] = [];
    const prototype = d.window.HTMLElement.prototype as unknown as { showPopover(): void };
    prototype.showPopover = () => void order.push("shown");
    d.window.addEventListener("focusin", () => void order.push("focused"));
    await d.open();
    expect(order).toEqual(["shown", "focused"]);
  });

  test("Escape, a press elsewhere, a second click and the window's blur close it, picking nothing", async () => {
    const d = dropdown();
    await d.open();
    await d.press("Escape");
    expect(d.q(".od-popup")).toBeNull();
    await d.open();
    d.container.dispatchEvent(
      new d.window.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(d.q(".od-popup")).toBeNull();
    await d.open();
    d.button.dispatchEvent(
      new d.window.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(d.q(".od-popup")).not.toBeNull();
    await d.open();
    expect(d.q(".od-popup")).toBeNull();
    await d.open();
    d.window.dispatchEvent(new d.window.Event("blur"));
    await settle();
    expect(d.q(".od-popup")).toBeNull();
    expect(d.picked).toEqual([]);
  });

  test("the value set is never picked again; its unset line takes it away", async () => {
    const d = dropdown({ unset: "Default" });
    await d.open();
    expect(d.values()[0]).toBe("");
    d.q('.od-option[data-value="center"]')!.click();
    await settle();
    expect(d.picked).toEqual([]);
    await d.open();
    d.q('.od-option[data-value=""]')!.click();
    await settle();
    expect(d.picked).toEqual([null]);
  });

  test("a value of its own is listed as it is; mixed values take any line, the unset one too", async () => {
    const own = dropdown({ value: "anchor-center" });
    expect(own.button.textContent).toBe("anchor-center");
    await own.open();
    expect(own.values().at(-1)).toBe("anchor-center");
    const mixed = dropdown({ value: null, mixed: true, unset: "Default" });
    expect(mixed.button.textContent).toBe("Mixed");
    await mixed.open();
    expect(mixed.q('[aria-selected="true"]')).toBeNull();
    mixed.q('.od-option[data-value=""]')!.click();
    await settle();
    expect(mixed.picked).toEqual([null]);
  });
});

describe("a segmented control", () => {
  const segments = [
    { value: "normal", label: "normal" },
    { value: "italic", label: "italic" },
  ];
  function segmented(value: string | null, fallback: string | null = null) {
    const { container } = page();
    const picked: (string | null)[] = [];
    render(
      h(Segmented, {
        label: "Style",
        value,
        fallback,
        segments,
        unsets: true,
        onPick: (next) => void picked.push(next),
      }),
      container,
    );
    const segment = (name: string) =>
      container.querySelector<HTMLElement>(`[aria-label="Style: ${name}"]`);
    return { container, picked, segment };
  }

  test("the one set is pressed, and pressed again it goes; the one that applies is only marked", () => {
    const set = segmented("italic", "normal");
    expect(set.segment("italic")!.getAttribute("aria-pressed")).toBe("true");
    expect(set.segment("normal")!.hasAttribute("data-fallback")).toBe(false);
    set.segment("italic")!.click();
    expect(set.picked).toEqual([null]);
    const unset = segmented(null, "normal");
    expect(unset.segment("normal")!.getAttribute("aria-pressed")).toBe("false");
    expect(unset.segment("normal")!.hasAttribute("data-fallback")).toBe(true);
    unset.segment("normal")!.click();
    expect(unset.picked).toEqual(["normal"]);
  });

  test("a value with no segment gets one, so it shows as it is", () => {
    const { segment, container } = segmented("oblique 10deg");
    expect(segment("oblique 10deg")!.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelectorAll(".od-segment")).toHaveLength(3);
  });
});
