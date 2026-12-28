import { expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  exportHtml,
  getChildren,
  type NodeId,
  nodeNameIn,
  openDocument,
  serializeDocument,
} from "../src/index.ts";
import { MILESTONE_1_CARD as CARD } from "../src/testing.ts";

test("milestone 1: tokens, HTML in, edits, save and open, HTML out, full undo and redo", () => {
  const session = createSession({ document: createDocument(), sessionSuffix: "e" });
  const doc = session.document;
  const empty = serializeDocument(doc);
  let time = 0;
  const run = <O>(name: string, input: unknown): O => {
    time += 1000;
    const result = session.execute(name, input, { author: { kind: "agent", id: "a" }, time });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const byName = (name: string): NodeId => {
    const id = Object.keys(doc.nodes).find((key) => nodeNameIn(doc, key) === name);
    if (id === undefined) throw new Error(`No node named ${name}.`);
    return id;
  };

  const { pageId } = run<{ pageId: string }>("createPage", { name: "Wallet" });
  run("setToken", { name: "--brand", type: "color", value: "#F7931A" });
  run("setToken", { name: "--ink", type: "color", value: "#111827" });
  const inserted = run<{ nodeIds: NodeId[]; diagnostics: unknown[] }>("insertHtml", {
    parent: pageId,
    html: CARD,
  });
  expect(inserted.diagnostics).toEqual([]);
  const [card] = inserted.nodeIds as [NodeId];
  expect(getChildren(doc, pageId)).toEqual([card]);

  const setStyles = run<{ diagnostics: unknown[] }>("setStyles", {
    nodeIds: [card, byName("Send")],
    declarations: [
      { property: "border-radius", value: null },
      { property: "width", value: "320px" },
    ],
  });
  expect(setStyles.diagnostics).toEqual([]);
  run("setText", { nodeId: byName("Title"), text: "  Send   BTC " });
  run("moveNodes", { nodeIds: [byName("Value")], parent: byName("Amount"), index: 0 });
  run("deleteNodes", { nodeIds: [byName("Step"), byName("Cancel")] });
  const final = serializeDocument(doc);

  // Saved and opened again: valid, and the same JSON.
  const opened = openDocument(final);
  expect(opened.ok).toBe(true);
  if (opened.ok) expect(serializeDocument(opened.document)).toBe(final);
  const tampered = JSON.parse(final) as { nodes: Record<string, { styles: object }> };
  (tampered.nodes[card] as { styles: object }).styles = { width: "10pt" };
  expect(openDocument(JSON.stringify(tampered))).toMatchObject({
    ok: false,
    reason: "invalid-document",
    errors: [{ path: ["nodes", card, "styles", "width"], reason: "unsupported-unit" }],
  });

  expect(exportHtml(doc, card)).toEqual({
    ok: true,
    html:
      `<div data-od-type="Frame" data-od-name="Card" style="background-color: #fff; ` +
      `border: 1px solid #e5e7eb; display: flex; flex-direction: column; gap: 12px; ` +
      `padding: 16px 24px; width: 320px">` +
      `<header data-od-type="Frame" style="align-items: center; display: flex; justify-content: space-between">` +
      `<h2 data-od-type="Text" data-od-name="Title" style="color: var(--ink); font-size: 18px; font-weight: 600">Send BTC</h2>` +
      `</header>` +
      `<p data-od-type="Text" style="line-height: 20px">Choose an amount &amp; a recipient.</p>` +
      `<div data-od-type="Frame" data-od-name="Amount" style="display: flex; gap: 8px">` +
      `<span data-od-type="Text" data-od-name="Value" style="font-weight: 700">0.015 BTC</span>` +
      `<label data-od-type="Text">Amount</label>` +
      `</div>` +
      `<footer data-od-type="Frame" style="display: flex; justify-content: flex-end">` +
      `<button data-od-type="Text" data-od-name="Send" style="background-color: var(--brand); color: #fff; ` +
      `padding: 8px 16px; width: 320px">Send</button>` +
      `</footer>` +
      `</div>`,
  });

  while (session.canUndo) expect(session.undo().ok).toBe(true);
  expect(serializeDocument(doc)).toBe(empty);
  while (session.canRedo) expect(session.redo().ok).toBe(true);
  expect(serializeDocument(doc)).toBe(final);
});
