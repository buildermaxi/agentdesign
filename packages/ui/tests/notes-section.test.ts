// The project notes in the right panel (#4), in the whole page: what is typed is never lost to what
// an agent writes meanwhile, nor the other way round, without the person being told.

import { type Document, MAX_NOTES_LENGTH } from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

async function shown(notes?: string) {
  const e = editorOn();
  const agent = (text: string) => e.run("setNotes", { text });
  if (notes !== undefined) agent(notes);
  await settle();
  const area = (label: string) =>
    e.container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`);
  const field = () => area("Project notes")!;
  const section = () => e.container.querySelector<HTMLElement>('[data-section="notes"]');
  const type = async (text: string) => {
    field().focus();
    field().value = text;
    field().dispatchEvent(new e.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
  };
  const leave = async () => {
    field().blur();
    await settle();
  };
  const press = async (label: string) => {
    const found = [...section()!.querySelectorAll("button")].find((b) => b.textContent === label);
    if (found === undefined) throw new Error(`no button ${label}`);
    found.click();
    await settle();
  };
  return {
    e,
    agent,
    area,
    field,
    section,
    type,
    leave,
    press,
    notes: () => (e.ask({ kind: "read" }) as { document: Document }).document.meta.notes,
    said: () => section()?.textContent ?? "",
  };
}

const THEIRS = "The notes as they are now";

describe("the notes in the panel", () => {
  test("show with nothing selected, follow the document, and are written on leaving the field", async () => {
    const s = await shown("Calm.");
    expect(s.field().value).toBe("Calm.");
    s.agent("Calm, no red.");
    await settle();
    expect(s.field().value).toBe("Calm, no red.");
    const saves = s.e.saves();
    await s.type("Calm.\nFor nurses.");
    expect(s.e.saves()).toBe(saves);
    await s.leave();
    expect(s.notes()).toBe("Calm.\nFor nurses.");
    expect(s.e.saves()).toBe(saves + 1);
    await s.leave();
    expect(s.e.saves()).toBe(saves + 1);
    s.e.click(50, 90);
    await settle();
    expect(s.section()).toBeNull();
  });

  test("Undo takes back what was written", async () => {
    const s = await shown("Calm.");
    s.e.advance(3_600_000);
    await s.type("Loud.");
    await s.leave();
    s.e.ask({ kind: "undo" });
    await settle();
    expect(s.field().value).toBe("Calm.");
  });

  test("Escape leaves the field and keeps what was typed", async () => {
    const s = await shown();
    await s.type("Calm.");
    const escape = new s.e.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    s.field().dispatchEvent(escape as unknown as Event);
    await settle();
    expect(s.notes()).toBe("Calm.");
    expect(s.e.window.document.activeElement as unknown).not.toBe(s.field());
  });

  test("emptied, the design has none", async () => {
    const s = await shown("Calm.");
    await s.type(" \n");
    await s.leave();
    expect(s.notes()).toBeUndefined();
    expect(s.field().value).toBe("");
  });

  test("a hold writes what is being typed", async () => {
    const s = await shown();
    await s.type("Calm.");
    expect(s.e.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(s.notes()).toBe("Calm.");
  });

  test("the section folded or a layer selected, what was typed is written", async () => {
    const s = await shown();
    await s.type("Calm.");
    s.section()!.querySelector<HTMLElement>(".od-section-toggle")!.click();
    await settle();
    expect(s.area("Project notes")).toBeNull();
    expect(s.notes()).toBe("Calm.");
  });
});

describe("what the notes cannot hold", () => {
  test("a text too long is counted, refused and stays in the field, whole", async () => {
    const s = await shown("Calm.");
    const long = "a".repeat(MAX_NOTES_LENGTH + 1);
    await s.type(long);
    expect(s.said()).toContain("8,001 of 8,000 characters");
    expect(s.field().getAttribute("aria-invalid")).toBe("true");
    await s.leave();
    expect(s.notes()).toBe("Calm.");
    expect(s.field().value).toBe(long);
    expect(s.said()).toContain("at most 8000 characters");
    // It is still there after a layer was looked at, and named by a hold.
    s.e.click(50, 90);
    await settle();
    s.e.key("Escape");
    s.e.key("Escape");
    await settle();
    expect(s.field().value).toBe(long);
    expect(s.e.ask({ kind: "hold" })).toMatchObject({
      refused: [expect.stringContaining("your project notes were refused")],
    });
    s.e.release();
    await s.type("a".repeat(MAX_NOTES_LENGTH));
    await s.leave();
    expect(s.notes()).toHaveLength(MAX_NOTES_LENGTH);
  });

  test("a pasted character that does not show is taken out, and said", async () => {
    const s = await shown();
    await s.type("Calm\u0007.\u000cNo red.");
    await s.leave();
    expect(s.notes()).toBe("Calm.\nNo red.");
    expect(s.field().value).toBe("Calm.\nNo red.");
    expect(s.said()).toContain("taken out");
    // It is about those notes, and no others.
    s.agent("Loud.");
    await settle();
    expect(s.said()).not.toContain("taken out");
  });
});

describe("notes an agent replaces while the person writes", () => {
  test("neither is lost: both show, and leaving the field writes nothing", async () => {
    const s = await shown("Calm.");
    await s.type("Calm, says the person.");
    s.agent("Loud, says the agent.");
    await settle();
    expect(s.field().value).toBe("Calm, says the person.");
    expect(s.area(THEIRS)?.value).toBe("Loud, says the agent.");
    expect(s.said()).toContain("changed while you wrote");
    await s.leave();
    expect(s.notes()).toBe("Loud, says the agent.");
    expect(s.field().value).toBe("Calm, says the person.");
    // Nor by looking elsewhere, nor by a hold.
    s.e.click(50, 90);
    await settle();
    expect(s.e.ask({ kind: "hold" })).toMatchObject({
      refused: [expect.stringContaining("changed while you wrote them")],
    });
    expect(s.notes()).toBe("Loud, says the agent.");
  });

  test("`Keep mine` writes the person's over them, undoable", async () => {
    const s = await shown("Calm.");
    await s.type("Mine");
    s.agent("Theirs");
    await settle();
    await s.press("Keep mine");
    expect(s.notes()).toBe("Mine");
    expect(s.area(THEIRS)).toBeNull();
    expect(s.e.window.document.activeElement as unknown).toBe(s.field());
    await s.leave();
    s.e.ask({ kind: "undo" });
    await settle();
    expect(s.field().value).toBe("Theirs");
  });

  test("`Use these` gives up what was typed", async () => {
    const s = await shown("Calm.");
    await s.type("Mine");
    s.agent("Theirs");
    await settle();
    await s.press("Use these");
    expect(s.field().value).toBe("Theirs");
    expect(s.notes()).toBe("Theirs");
    expect(s.area(THEIRS)).toBeNull();
  });

  test("the same words on both sides are no conflict, and leave nothing to write", async () => {
    const s = await shown("Calm.");
    await s.type("Same");
    s.agent("Same");
    await settle();
    expect(s.area(THEIRS)).toBeNull();
    s.agent("Other");
    await settle();
    expect(s.field().value).toBe("Other");
    // Typed back to what the document has: untouched again.
    await s.type("Othe");
    await s.type("Other");
    s.agent("Next");
    await settle();
    expect(s.field().value).toBe("Next");
  });
});
