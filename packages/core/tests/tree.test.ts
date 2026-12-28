import { describe, expect, test } from "bun:test";
import {
  checkNesting,
  createDocument,
  type Document,
  getChildren,
  getDescendants,
  getPages,
  keyBetween,
  type NodeTag,
  type Tag,
  type TagTree,
} from "../src/index.ts";

const PAGE = "p-a";
/** Sorted with `<`: "Zz" < "a0" by code unit, while `localeCompare` would put "a0" first. */
const [K0, K1, K2] = [keyBetween(null, "a0"), "a0", "a1"] as const;

/** One page and the given `[id, tag, parent, sortKey]` nodes, inserted in this order. */
function build(...specs: [string, Tag, string, string, "Text"?][]): Document {
  const doc = createDocument();
  doc.pages[PAGE] = { name: "Page", sortKey: "a0" };
  for (const [id, tag, parent, sortKey, type] of specs) {
    const base = { name: id, tag, styles: {}, hidden: false, locked: false };
    doc.nodes[id] = type === "Text" ? { ...base, type, text: "x" } : { ...base, type: "Frame" };
    doc.relations[id] = { parent, sortKey };
  }
  return doc;
}

function tree(tag: NodeTag, ...children: TagTree[]): TagTree {
  return { tag, children };
}

describe("readers", () => {
  // Inserted out of order: 1-a has children 3-a (K2), 2-a (K0), 4-a (K1); 2-a has 6-a (K1), 5-a (K0).
  const doc = build(
    ["1-a", "div", PAGE, K0],
    ["3-a", "div", "1-a", K2],
    ["6-a", "span", "2-a", K1],
    ["5-a", "span", "2-a", K0],
    ["2-a", "div", "1-a", K0],
    ["4-a", "div", "1-a", K1],
  );

  test("getChildren returns a node's children in sortKey order", () => {
    expect(getChildren(doc, "1-a")).toEqual(["2-a", "4-a", "3-a"]);
  });

  test("getChildren returns a page's children, and nothing for a leaf", () => {
    expect(getChildren(doc, PAGE)).toEqual(["1-a"]);
    expect(getChildren(doc, "5-a")).toEqual([]);
  });

  test("getPages returns the pages in sortKey order", () => {
    const withPages = createDocument();
    withPages.pages["c-a"] = { name: "C", sortKey: K2 };
    withPages.pages["a-a"] = { name: "A", sortKey: K0 };
    withPages.pages["b-a"] = { name: "B", sortKey: K1 };
    expect(getPages(withPages)).toEqual(["a-a", "b-a", "c-a"]);
    expect(getPages(createDocument())).toEqual([]);
  });

  test("getDescendants returns every descendant in document order", () => {
    expect(getDescendants(doc, "1-a")).toEqual(["2-a", "5-a", "6-a", "4-a", "3-a"]);
    expect(getDescendants(doc, "2-a")).toEqual(["5-a", "6-a"]);
    expect(getDescendants(doc, "5-a")).toEqual([]);
  });

  test("getDescendants walks a very deep tree without overflowing the stack", () => {
    const depth = 50_000;
    const deep = build(["1-a", "div", PAGE, K0]);
    for (let i = 2; i <= depth; i++)
      deep.relations[`${i}-a`] = { parent: `${i - 1}-a`, sortKey: K0 };
    expect(getDescendants(deep, "1-a")).toHaveLength(depth - 1);
  });
});

describe("checkNesting", () => {
  // p-a > 1-a div > 2-a p > 3-a span; p-a > 4-a li > 5-a ul; p-a > 6-a h1; 7-a Text under p-a.
  const doc = build(
    ["1-a", "div", PAGE, "a0"],
    ["2-a", "p", "1-a", "a0"],
    ["3-a", "span", "2-a", "a0"],
    ["4-a", "li", PAGE, "a1"],
    ["5-a", "ul", "4-a", "a0"],
    ["6-a", "h1", PAGE, "a2"],
    ["7-a", "span", PAGE, "a3", "Text"],
  );

  test("refuses a subtree with children under an img: an image is a leaf", () => {
    expect(checkNesting(doc, PAGE, [tree("div", tree("img", tree("span")))])).toMatchObject({
      ok: false,
      reason: "parent-not-frame",
    });
    expect(checkNesting(doc, PAGE, [tree("p", tree("img"))])).toEqual({ ok: true });
  });

  test("accepts any valid subtree under a page", () => {
    expect(checkNesting(doc, PAGE, [tree("p", tree("span")), tree("li", tree("div"))])).toEqual({
      ok: true,
    });
  });

  test("reads the ancestors of the parent, not only the parent", () => {
    expect(checkNesting(doc, "3-a", [tree("a")])).toEqual({ ok: true });
    expect(checkNesting(doc, "3-a", [tree("div")])).toMatchObject({
      ok: false,
      reason: "block-in-p",
    });
  });

  test("checks the descendants of the subtree", () => {
    expect(
      checkNesting(doc, "1-a", [tree("div", tree("a", tree("span", tree("a"))))]),
    ).toMatchObject({
      ok: false,
      reason: "a-in-a",
    });
  });

  test("checks every subtree", () => {
    expect(checkNesting(doc, "1-a", [tree("div"), tree("p", tree("ul"))])).toMatchObject({
      ok: false,
      reason: "block-in-p",
    });
  });

  test("reports the first violation in document order", () => {
    expect(checkNesting(doc, "1-a", [tree("p", tree("div")), tree("a", tree("a"))])).toMatchObject({
      ok: false,
      reason: "block-in-p",
    });
    expect(
      checkNesting(doc, "1-a", [tree("div", tree("a", tree("a")), tree("p", tree("div")))]),
    ).toMatchObject({
      ok: false,
      reason: "a-in-a",
    });
  });

  test("lets a ul or ol reset the li rule", () => {
    expect(checkNesting(doc, "5-a", [tree("li")])).toEqual({ ok: true });
    expect(checkNesting(doc, "4-a", [tree("div", tree("li"))])).toMatchObject({
      ok: false,
      reason: "li-in-li",
    });
  });

  test("only forbids a heading as the direct child of a heading", () => {
    expect(checkNesting(doc, "6-a", [tree("h2")])).toMatchObject({
      ok: false,
      reason: "heading-in-heading",
    });
    expect(checkNesting(doc, "6-a", [tree("span", tree("h2"))])).toEqual({ ok: true });
  });

  test("rejects an unknown parent and a Text parent", () => {
    expect(checkNesting(doc, "9-a", [tree("div")])).toMatchObject({
      ok: false,
      reason: "unknown-parent",
    });
    expect(checkNesting(doc, "7-a", [tree("span")])).toMatchObject({
      ok: false,
      reason: "parent-not-frame",
    });
  });

  test("terminates on a cyclic document", () => {
    const cyclic = build(["1-a", "div", "2-a", "a0"], ["2-a", "div", "1-a", "a0"]);
    expect(checkNesting(cyclic, "1-a", [tree("div")])).toMatchObject({
      ok: false,
      reason: "cycle",
    });
  });
});
