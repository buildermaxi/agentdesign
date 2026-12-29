import { expect, test } from "bun:test";
import { h } from "preact";
import { Button } from "../src/controls.tsx";
import { createDialogs, Dialog } from "../src/dialog.tsx";
import { page, settle } from "./helpers.ts";

async function shown() {
  const { window, container } = page();
  const behind = window.document.createElement("button") as unknown as HTMLButtonElement;
  container.append(behind);
  behind.focus();
  let closed = 0;
  let sent = 0;
  const dialogs = createDialogs(container, 52, () => {});
  const close = () => {
    closed++;
    dialogs.hide();
  };
  const content = h(Dialog, {
    title: "Name it",
    width: 400,
    close,
    submit: () => sent++,
    buttons: h(Button, { variant: "primary" as const }, "Save"),
    children: h("input", { "aria-label": "Name" }),
  });
  dialogs.show(content, close);
  await settle();
  const root = container.querySelector<HTMLElement>(".od-dialog-area")!;
  const press = (target: Element, key: string, shiftKey = false) =>
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key,
        shiftKey,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
  const active = () => container.ownerDocument.activeElement!;
  const named = () => active().getAttribute("aria-label") ?? active().textContent;
  return {
    window,
    container,
    behind,
    dialogs,
    root,
    press,
    active,
    named,
    closed: () => closed,
    sent: () => sent,
  };
}

test("a dialog has the focus, which Tab keeps inside, and Enter in a field sends it", async () => {
  const d = await shown();
  const dialog = d.root.querySelector('[role="dialog"]')!;
  const title = d.root.querySelector(`[id="${dialog.getAttribute("aria-labelledby")}"]`);
  expect([dialog.getAttribute("aria-modal"), title?.textContent]).toEqual(["true", "Name it"]);
  expect(d.named()).toBe("Name");
  d.press(d.active(), "Enter");
  expect(d.sent()).toBe(1);
  // From the last to the first, and back.
  d.root.querySelector<HTMLElement>(".od-dialog-buttons button")!.focus();
  d.press(d.active(), "Tab");
  expect(d.named()).toBe("Close");
  d.press(d.active(), "Tab", true);
  expect(d.named()).toBe("Save");
});

test("no key reaches what is behind, and Escape closes it from anywhere: the focus goes back", async () => {
  const d = await shown();
  const reached: string[] = [];
  d.window.addEventListener("keydown", (event) => {
    reached.push((event as unknown as KeyboardEvent).key);
  });
  d.press(d.active(), "Delete");
  // The focus went behind all the same: a key brings it back.
  d.behind.focus();
  d.press(d.behind, "Delete");
  expect(d.root.contains(d.active())).toBe(true);
  expect(reached).toEqual([]);
  d.behind.focus();
  d.press(d.behind, "Escape");
  expect([d.closed(), d.dialogs.shown, d.root.isConnected]).toEqual([1, false, false]);
  expect(d.active()).toBe(d.behind);
  // Closed, it takes no key.
  d.press(d.behind, "Delete");
  expect(reached).toEqual(["Delete"]);
});

test("a press beside it closes it, one in it does not", async () => {
  const d = await shown();
  const down = (target: Element) =>
    target.dispatchEvent(
      new d.window.PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
  down(d.root.querySelector(".od-dialog-title")!);
  expect(d.closed()).toBe(0);
  down(d.root);
  expect(d.closed()).toBe(1);
});
