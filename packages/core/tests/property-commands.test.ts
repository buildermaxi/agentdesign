import { describe, expect, test } from "bun:test";
import { workspace } from "./helpers.ts";

function nodes() {
  const w = workspace();
  const pageId = w.page();
  const div = w.frame(pageId);
  const p = w.text(div, "hello");
  const label = w.text(div, "hi", "label");
  return { w, pageId, div, p, label };
}

describe("setNodeProps", () => {
  test("sets one property on one node", () => {
    const { w, div } = nodes();
    const { patches } = w.ok("setNodeProps", { nodeIds: [div], name: "Card" });
    expect(patches).toEqual([{ op: "update", path: ["nodes", div, "name"], value: "Card" }]);
    expect(w.doc.nodes[div]?.name).toBe("Card");
  });

  test("sets several properties on several nodes", () => {
    const { w, div, p } = nodes();
    const { patches } = w.ok("setNodeProps", {
      nodeIds: [div, p],
      name: "Same",
      hidden: true,
      locked: true,
    });
    expect(patches).toHaveLength(6);
    for (const id of [div, p]) {
      expect(w.doc.nodes[id]).toMatchObject({ name: "Same", hidden: true, locked: true });
    }
  });

  test("emits no patch for unchanged or untouched fields", () => {
    const { w, div, p } = nodes();
    w.ok("setNodeProps", { nodeIds: [div], hidden: true });
    const { patches } = w.ok("setNodeProps", { nodeIds: [div, p], hidden: true, locked: false });
    expect(patches).toEqual([{ op: "update", path: ["nodes", p, "hidden"], value: true }]);
    expect(w.ok("setNodeProps", { nodeIds: [div, div], hidden: true }).patches).toEqual([]);
  });

  test.each([
    ["empty list", () => ({ nodeIds: [], hidden: true }), "invalid-input", "empty"],
    [
      "unknown ID",
      (ids: { div: string }) => ({ nodeIds: [ids.div, "zz-z"], hidden: true }),
      "rejected",
      "not a node",
    ],
    [
      "no property",
      (ids: { div: string }) => ({ nodeIds: [ids.div] }),
      "invalid-input",
      "at least one",
    ],
    [
      "empty name",
      (ids: { div: string }) => ({ nodeIds: [ids.div], name: "" }),
      "invalid-input",
      "name",
    ],
    [
      "control in name",
      (ids: { div: string }) => ({ nodeIds: [ids.div], name: "\u007f" }),
      "invalid-input",
      "name",
    ],
    [
      "non-boolean hidden",
      (ids: { div: string }) => ({ nodeIds: [ids.div], hidden: 1 }),
      "invalid-input",
      "hidden",
    ],
    [
      "non-boolean locked",
      (ids: { div: string }) => ({ nodeIds: [ids.div], locked: "yes" }),
      "invalid-input",
      "locked",
    ],
    [
      "unknown property",
      (ids: { div: string }) => ({ nodeIds: [ids.div], tag: "p" }),
      "invalid-input",
      "tag",
    ],
  ] as const)("rejects: %s", (_, input, reason, message) => {
    const { w, ...ids } = nodes();
    w.rejected("setNodeProps", input(ids), reason, message);
  });
});

describe("setText", () => {
  test("stores the text normalized for the node's tag, a newline as a line break", () => {
    const { w, p, label } = nodes();
    const { patches } = w.ok("setText", { nodeId: p, text: "  a  \n b " });
    expect(patches).toEqual([{ op: "update", path: ["nodes", p, "text"], value: "a\nb" }]);
    w.ok("setText", { nodeId: label, text: "  a \t b " });
    expect(w.doc.nodes[label]).toMatchObject({ text: " a b " });
  });

  test("emits no patch when the normalized text does not change", () => {
    const { w, p } = nodes();
    expect(w.ok("setText", { nodeId: p, text: " hello  " }).patches).toEqual([]);
  });

  test.each([
    ["unknown node", () => ({ nodeId: "zz-z", text: "x" }), "rejected", "not a node"],
    ["Frame node", (ids: { div: string }) => ({ nodeId: ids.div, text: "x" }), "rejected", "Frame"],
    [
      "non-string text",
      (ids: { p: string }) => ({ nodeId: ids.p, text: 3 }),
      "invalid-input",
      "text",
    ],
    ["missing text", (ids: { p: string }) => ({ nodeId: ids.p }), "invalid-input", "text"],
    [
      "text and html",
      (ids: { p: string }) => ({ nodeId: ids.p, text: "x", html: "x" }),
      "invalid-input",
      "either",
    ],
    [
      "a range past the text",
      (ids: { p: string }) => ({
        nodeId: ids.p,
        text: "ab",
        ranges: [{ start: 0, end: 3, styles: {} }],
      }),
      "invalid-input",
      "Range 0",
    ],
    [
      "a range style that makes a box",
      (ids: { p: string }) => ({
        nodeId: ids.p,
        text: "ab",
        ranges: [{ start: 0, end: 1, styles: { padding: "4px" } }],
      }),
      "rejected",
      "setStyles",
    ],
    [
      "html that is not inline",
      (ids: { p: string }) => ({ nodeId: ids.p, html: "a<div>b</div>" }),
      "rejected",
      "insert_html",
    ],
  ] as const)("rejects: %s", (_, input, reason, message) => {
    const { w, ...ids } = nodes();
    w.rejected("setText", input(ids), reason, message);
  });
});

describe("setTag", () => {
  test("changes a Frame's tag; the same tag emits no patch", () => {
    const { w, div } = nodes();
    const { patches } = w.ok("setTag", { nodeId: div, tag: "section" });
    expect(patches).toEqual([{ op: "update", path: ["nodes", div, "tag"], value: "section" }]);
    expect(w.ok("setTag", { nodeId: div, tag: "section" }).patches).toEqual([]);
  });

  test("normalizes a Text node's text again for its new tag", () => {
    const { w, div } = nodes();
    const span = w.text(div, " hi ", "span");
    expect(w.doc.nodes[span]).toMatchObject({ text: " hi " });
    w.ok("setTag", { nodeId: span, tag: "p" });
    expect(w.doc.nodes[span]).toMatchObject({ tag: "p", text: "hi" });
  });

  test("checks the nesting rule with the node's whole subtree and its parent", () => {
    const { w, div, p } = nodes();
    const inner = w.frame(div);
    w.frame(inner);
    // A `div` holding a `div` cannot become a `p`.
    w.rejected("setTag", { nodeId: inner, tag: "p" }, "rejected", "cannot become a `p`");
    // A `p` holding... nothing but text may become a heading, not an `a` holding a `div`.
    w.ok("setTag", { nodeId: p, tag: "h2" });
    const link = w.frame(div, "a");
    const nested = w.frame(link, "span");
    w.rejected("setTag", { nodeId: nested, tag: "a" }, "rejected", "cannot become a `a`");
  });

  test.each([
    ["an Image", "image", "div", "rejected", "always `img`"],
    ["an Svg", "svg", "div", "rejected", "always `svg`"],
    ["the tag `img`", "div", "img", "invalid-input", "belong to Image and Svg"],
    ["an unknown tag", "div", "table", "invalid-input", "`tag` must be one of"],
    ["an unknown node", "nope", "div", "rejected", "not a node"],
  ] as const)("rejects %s, the document unchanged", (_, which, tag, reason, message) => {
    const { w, div } = nodes();
    const ids: Record<string, string> = {
      div,
      image: w.image(div),
      svg: w.svg(div),
      nope: "zz-nope",
    };
    w.rejected("setTag", { nodeId: ids[which], tag }, reason, message);
  });
});
