import { describe, expect, test } from "bun:test";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

/**
 * A field of the panels holds what the human typed until Enter or a blur. A hold (a close, an
 * export, a save asked by the main process) must not leave it behind (#236).
 */
async function typedIn(label: string, text: string) {
  const e = editorOn();
  e.click(50, 90);
  expect(e.selected()).toEqual(["A"]);
  await settle();
  const input = e.container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
  if (input === null) throw new Error(`no field ${label}`);
  input.focus();
  input.value = text;
  input.dispatchEvent(new e.window.Event("input", { bubbles: true }) as unknown as Event);
  return { e, input };
}

const width = (e: ReturnType<typeof editorOn>) =>
  (e.node("A").styles as Record<string, unknown> | undefined)?.["width"];

describe("a draft in a panel field at a hold (#236)", () => {
  test("is committed; the field keeps the focus", async () => {
    const { e, input } = await typedIn("width", "175px");
    const saves = e.saves();
    expect(e.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(e.saves()).toBe(saves + 1);
    expect(width(e)).toBe("175px");
    expect(e.window.document.activeElement as unknown).toBe(input);
    await settle();
    expect(input.value).toBe("175px");
    // Left afterwards, it sends nothing again.
    e.release();
    input.blur();
    expect(e.saves()).toBe(saves + 1);
  });

  test("cancelled with Escape, it commits nothing", async () => {
    const { e, input } = await typedIn("width", "175px");
    input.dispatchEvent(
      new e.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
    );
    const saves = e.saves();
    expect(e.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(e.saves()).toBe(saves);
    expect(width(e)).toBe("100px");
  });

  test("refused, it stays in the field and the reply names it", async () => {
    const { e, input } = await typedIn("width", "wide");
    const saves = e.saves();
    const reply = e.ask({ kind: "hold" });
    expect(reply).toEqual({ ok: true, refused: ["“wide” in the width field was refused"] });
    expect(e.saves()).toBe(saves);
    await settle();
    expect(input.value).toBe("wide");
    // Asked again, with nothing typed since: still there, still named.
    e.release();
    expect(e.ask({ kind: "hold" })).toEqual(reply);
  });

  test("refused earlier and left, it is still named", async () => {
    const { e, input } = await typedIn("width", "wide");
    input.blur();
    await settle();
    expect(input.value).toBe("wide");
    expect(e.ask({ kind: "hold" })).toMatchObject({ ok: true, refused: [expect.any(String)] });
  });
});

describe("an emptied color text at a hold (#236)", () => {
  test("sets nothing, and is not refused: the close goes on", async () => {
    const e = editorOn();
    e.click(50, 90);
    await settle();
    // Folded in a new window.
    e.container
      .querySelector<HTMLElement>('[data-section="appearance"] .od-section-toggle')!
      .click();
    await settle();
    e.container.querySelector<HTMLElement>('[aria-label="Fill: pick a color"]')!.click();
    await settle();
    const hex = e.container.querySelector<HTMLInputElement>('[aria-label="Hex"]');
    if (hex === null) throw new Error("no Hex field");
    hex.focus();
    hex.value = "";
    hex.dispatchEvent(new e.window.Event("input", { bubbles: true }) as unknown as Event);
    const saves = e.saves();
    expect(e.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(e.saves()).toBe(saves);
  });
});

describe("a rename in the layers at a hold (#236)", () => {
  test("is committed", async () => {
    const e = editorOn();
    e.click(25, 25);
    await settle();
    const name = [...e.container.querySelectorAll<HTMLElement>(".od-layer-name")].find(
      (one) => one.textContent === "Card",
    );
    if (name === undefined) throw new Error("no layer Card");
    name.dispatchEvent(new e.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event);
    await settle();
    const field = e.container.querySelector<HTMLInputElement>(".od-rename");
    if (field === null) throw new Error("no rename field");
    field.value = "Hero";
    const saves = e.saves();
    expect(e.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(e.saves()).toBe(saves + 1);
    expect(e.node("Card").name).toBe("Hero");
  });
});
