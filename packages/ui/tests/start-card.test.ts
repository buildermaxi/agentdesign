import { expect, test } from "bun:test";
import { type Document, getChildren } from "@opendesign/core";
import { settle } from "./helpers.ts";
import { MCP } from "./mcp.ts";
import { editorOn } from "./renderer.ts";

const card = (e: ReturnType<typeof editorOn>) =>
  e.container.querySelector<HTMLElement>(".od-start");
const ways = (e: ReturnType<typeof editorOn>) => [
  ...card(e)!.querySelectorAll<HTMLButtonElement>("button"),
];

/** An editor whose page lost its artboards. */
async function emptied() {
  const e = editorOn();
  await settle();
  expect(card(e)).toBeNull();
  const { document } = e.ask({ kind: "read" }) as { document: Document };
  const pageId = Object.keys(document.pages)[0]!;
  e.run("deleteNodes", { nodeIds: getChildren(document, pageId) });
  await settle();
  return { ...e, pageId };
}

test("an empty page says how to begin, and goes with its first node, whoever adds it", async () => {
  const e = await emptied();
  expect(ways(e).map((way) => way.textContent)).toEqual([
    "Draw an artboardF",
    "Place an image",
    "Connect an agent",
  ]);
  e.run("createArtboard", { pageId: e.pageId, name: "B", width: 100, height: 100 });
  await settle();
  expect(card(e)).toBeNull();
});

test("its first way takes the artboard tool, its last one connects an agent", async () => {
  const e = await emptied();
  ways(e)[2]!.click();
  await settle();
  // At once: nothing opens behind it.
  const watches = () => e.sent.filter(({ type }) => type === "mcp-watch");
  expect(watches()).toEqual([{ type: "mcp-watch", of: "here" }]);
  e.deliver({ type: "mcp", report: MCP });
  await settle();
  const dialog = () => e.container.querySelector<HTMLElement>('[role="dialog"]');
  expect(dialog()?.textContent).toContain("claude mcp add");
  dialog()!.querySelector<HTMLElement>("[data-autofocus]")!.click();
  await settle();
  expect(dialog()).toBeNull();
  expect(watches().at(-1)).toEqual({ type: "mcp-watch", of: null });
  ways(e)[0]!.click();
  await settle();
  const pressed = e.container.querySelector('.od-toolbar [aria-pressed="true"]');
  expect(pressed?.getAttribute("aria-label")).toBe("Frame Tool");
});

test("a tool has the whole canvas to draw on: the card is back with the pointer", async () => {
  const e = await emptied();
  e.key("f");
  await settle();
  expect(card(e)).toBeNull();
  e.key("Escape");
  await settle();
  expect(card(e)).not.toBeNull();
});
