import { describe, expect, test } from "bun:test";
import { type Document, getPages, type RendererMessage } from "@opendesign/core";
import { exportedNodes } from "../src/export-dialog.tsx";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

type Asked = Extract<RendererMessage, { type: "export-nodes" }>;

function exporting() {
  const e = editorOn();
  const dialog = () => e.container.querySelector<HTMLElement>(".od-dialog");
  const buttons = () => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
  return {
    ...e,
    dialog,
    title: () => dialog()?.querySelector(".od-dialog-title")?.textContent,
    problem: () => dialog()?.querySelector(".od-dialog-problem")?.textContent,
    status: () => e.container.querySelector<HTMLElement>(".od-status")!,
    go: () => buttons().at(-1)!,
    asked: () => e.sent.filter((message): message is Asked => message.type === "export-nodes"),
    async ask() {
      e.deliver({ type: "export-ask" });
      await settle();
    },
    async press(name: string) {
      buttons()
        .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name)!
        .click();
      await settle();
    },
    async answer(
      outcome: Extract<Parameters<typeof e.deliver>[0], { type: "exported" }>["outcome"],
    ) {
      const { id } = e.sent.findLast(
        (message): message is Asked => message.type === "export-nodes",
      )!;
      e.deliver({ type: "exported", id, outcome });
      await settle();
    },
  };
}

test("what is exported: the selection in document order, else the artboards that show", async () => {
  const e = editorOn();
  const read = () => (e.ask({ kind: "read" }) as { document: Document }).document;
  const names = (selection: string[]) =>
    exportedNodes(read(), getPages(read())[0]!, selection).map(({ name }) => name);
  expect(names([])).toEqual(["A", "D"]);
  expect(names([e.ids.D, e.ids.Inner, "gone", e.ids.A])).toEqual(["A", "Inner", "D"]);
  e.run("setNodeProps", { nodeIds: [e.ids.A], hidden: true });
  expect(names([])).toEqual(["D"]);
  e.deliver({ type: "export-ask" });
  await settle();
  expect(e.container.querySelector(".od-dialog-title")?.textContent).toBe("Export “D”");
  expect(exportedNodes(read(), null, [])).toEqual([]);
});

describe("File › Export…", () => {
  test("with nothing selected, it is for the artboards of the page, but for the hidden ones", async () => {
    const e = exporting();
    await e.ask();
    expect(e.title()).toBe("Export 2 artboards");
    await e.press("Format: PDF");
    // A PDF has no scale.
    expect(e.dialog()?.textContent).not.toContain("Scale");
    e.go().click();
    await settle();
    const [asked] = e.asked();
    expect(asked?.request.nodes.map(({ name }) => name)).toEqual(["A", "D"]);
    expect(asked?.request).toMatchObject({ format: "pdf", mode: "default" });
    expect(e.go().disabled).toBe(true);
    await e.answer({ ok: true, notice: null });
    expect(e.dialog()).toBeNull();
    expect(e.status().hidden).toBe(true);
  });

  test("canceled or failed, it stays, says why, and can be sent again", async () => {
    const e = exporting();
    await e.ask();
    await e.press("Format: JPEG");
    await e.press("Scale: 3×");
    e.go().click();
    await settle();
    await e.answer({ ok: false, reason: "canceled", message: "Nothing was picked." });
    expect([e.problem(), e.go().disabled]).toEqual(["", false]);
    e.go().click();
    await settle();
    await e.answer({ ok: false, reason: "failed", message: "The disk is full." });
    expect([e.problem(), e.go().disabled]).toEqual(["The disk is full.", false]);
    e.go().click();
    await settle();
    expect([e.problem(), e.asked().length]).toEqual(["", 3]);
    expect(new Set(e.asked().map(({ id }) => id)).size).toBe(3);
    expect(e.asked().at(-1)?.request).toMatchObject({ format: "jpeg", scale: 3 });
    // What was chosen is there the next time.
    await e.answer({ ok: true, notice: null });
    await e.ask();
    const pressed = [...e.dialog()!.querySelectorAll('[aria-pressed="true"]')];
    expect(pressed.map((each) => each.getAttribute("aria-label"))).toEqual([
      "Format: JPEG",
      "Scale: 3×",
    ]);
  });

  test("what the file could not hold is said once it is written", async () => {
    const e = exporting();
    await e.ask();
    e.go().click();
    await settle();
    await e.answer({ ok: true, notice: "Not all of it." });
    expect(e.dialog()).toBeNull();
    expect(e.status().textContent).toBe("Not all of it.");
    // Its dialog closed before: the same.
    await e.ask();
    e.go().click();
    await settle();
    await e.press("Close");
    await e.answer({ ok: true, notice: "Nor this." });
    expect(e.status().textContent).toBe("Nor this.");
  });

  test("closed while it is written, a failure is said all the same, and no other dialog hears it", async () => {
    const e = exporting();
    await e.ask();
    e.go().click();
    await settle();
    await e.press("Close");
    expect(e.dialog()).toBeNull();
    await e.ask();
    await e.answer({ ok: false, reason: "failed", message: "The disk is full." });
    expect(e.problem()).toBe("");
    expect(e.dialog()).not.toBeNull();
    expect(e.status().textContent).toBe("Could not export: The disk is full.");
  });
});
