import { describe, expect, test } from "bun:test";
import {
  createDocument,
  type Document,
  type DocumentErrorReason,
  type Tag,
  validateDocument,
} from "../src/index.ts";

const PAGE = "p-a";

type Spec = [id: string, tag: Tag, parent: string, options?: { text?: true; sortKey?: string }];

/** One page `p-a` and the given nodes; the n-th node gets the sort key `a<n>` unless given. */
function build(...specs: Spec[]): Document {
  const doc = createDocument();
  doc.pages[PAGE] = { name: "Page", sortKey: "a0" };
  specs.forEach(([id, tag, parent, options = {}], index) => {
    const base = { name: id, tag, styles: {}, hidden: false, locked: false };
    doc.nodes[id] = options.text
      ? { ...base, type: "Text", text: "x" }
      : { ...base, type: "Frame" };
    const sortKey = options.sortKey ?? `a${index}`;
    doc.relations[id] =
      parent === PAGE ? { parent, sortKey, position: { x: 0, y: 0 } } : { parent, sortKey };
  });
  return doc;
}

/** `1-a` under the page, `2-a` under `1-a`, and so on: one node per tag. */
function chain(...tags: Tag[]): Document {
  return build(...tags.map((tag, i): Spec => [`${i + 1}-a`, tag, i === 0 ? PAGE : `${i}-a`]));
}

/** Expects exactly these errors, in this order. */
function expectErrors(doc: Document, ...expected: [string[], DocumentErrorReason][]): void {
  expect(validateDocument(doc)).toEqual({
    ok: false,
    errors: expected.map(([path, reason]) => ({ path, reason, message: expect.any(String) })),
  });
}

function expectValid(doc: Document): void {
  expect(validateDocument(doc)).toEqual({ ok: true, document: doc });
}

describe("validateDocument: relations", () => {
  test("rejects a relation without a node", () => {
    const doc = build(["1-a", "div", PAGE]);
    doc.relations["9-a"] = { parent: PAGE, sortKey: "a9", position: { x: 0, y: 0 } };
    expectErrors(doc, [["relations", "9-a"], "missing-node"]);
  });

  test("rejects a node without a relation", () => {
    const doc = build(["1-a", "div", PAGE], ["2-a", "div", "1-a"]);
    delete doc.relations["2-a"];
    expectErrors(doc, [["nodes", "2-a"], "missing-relation"]);
  });

  test("rejects an unknown parent", () => {
    expectErrors(build(["1-a", "div", "8-a"]), [["relations", "1-a", "parent"], "unknown-parent"]);
  });

  test("rejects a parent that has a relation but no node", () => {
    const doc = build(["1-a", "div", "9-a"]);
    doc.relations["9-a"] = { parent: PAGE, sortKey: "a9", position: { x: 0, y: 0 } };
    expectErrors(
      doc,
      [["relations", "9-a"], "missing-node"],
      [["relations", "1-a", "parent"], "unknown-parent"],
    );
  });

  test("rejects a Text parent", () => {
    expectErrors(build(["1-a", "p", PAGE, { text: true }], ["2-a", "span", "1-a"]), [
      ["relations", "2-a", "parent"],
      "parent-not-frame",
    ]);
  });

  test("rejects a cycle of two nodes, and terminates", () => {
    expectErrors(
      build(["1-a", "div", "2-a"], ["2-a", "div", "1-a"]),
      [["relations", "1-a", "parent"], "cycle"],
      [["relations", "2-a", "parent"], "cycle"],
    );
  });

  test("reports every error of a very large document", () => {
    // 650,000 relations under the page with no matching nodes and identical sortKey yield 650,000
    // `missing-node` and 649,999 buffered `duplicate-sort-key` errors — each above Bun/JSC's ~638k
    // spread-argument limit, so a spread in either `appendAll` or `validateDocument` overflows.
    const count = 650_000;
    const doc = build();
    for (let i = 1; i <= count; i++) {
      doc.relations[`${i}-a`] = { parent: PAGE, sortKey: "a0", position: { x: 0, y: 0 } };
    }
    const result = validateDocument(doc);
    const errors = result.ok ? [] : result.errors;
    expect(errors).toHaveLength(count * 2 - 1);
    const counts = { "missing-node": 0, "duplicate-sort-key": 0 };
    for (const err of errors) {
      if (err.reason in counts) counts[err.reason as keyof typeof counts]++;
    }
    expect(counts).toEqual({
      "missing-node": count,
      "duplicate-sort-key": count - 1,
    });
  });

  test("rejects a node that is its own parent", () => {
    expectErrors(build(["1-a", "div", "1-a"]), [["relations", "1-a", "parent"], "cycle"]);
  });

  test("reports only the nodes on a cycle, not the ones hanging from it", () => {
    expectErrors(
      build(["3-a", "div", "1-a"], ["1-a", "div", "2-a"], ["2-a", "div", "1-a"]),
      [["relations", "1-a", "parent"], "cycle"],
      [["relations", "2-a", "parent"], "cycle"],
    );
  });

  test("checks a very deep tree without overflowing the stack", () => {
    // Deeper than a recursive tree walk can survive on JSC (~35–45k frames), built directly without
    // intermediate arrays.
    const depth = 50_000;
    const doc = build();
    for (let i = 1; i <= depth; i++) {
      const id = `${i}-a`;
      doc.nodes[id] = {
        type: "Frame",
        name: id,
        tag: "div",
        styles: {},
        hidden: false,
        locked: false,
      };
      doc.relations[id] =
        i === 1
          ? { parent: PAGE, sortKey: "a0", position: { x: 0, y: 0 } }
          : { parent: `${i - 1}-a`, sortKey: "a0" };
    }
    expectValid(doc);
  });
});

describe("validateDocument: sort keys", () => {
  test("rejects two siblings with the same sortKey", () => {
    expectErrors(
      build(["1-a", "div", PAGE, { sortKey: "a0" }], ["2-a", "div", PAGE, { sortKey: "a0" }]),
      [["relations", "2-a", "sortKey"], "duplicate-sort-key"],
    );
  });

  test("rejects two pages with the same sortKey", () => {
    const doc = build();
    doc.pages["q-a"] = { name: "Page 2", sortKey: "a0" };
    expectErrors(doc, [["pages", "q-a", "sortKey"], "duplicate-sort-key"]);
  });

  test("accepts the same sortKey under different parents, and on a page and a node", () => {
    expectValid(
      build(
        ["1-a", "div", PAGE, { sortKey: "a0" }],
        ["2-a", "div", PAGE, { sortKey: "a1" }],
        ["3-a", "div", "1-a", { sortKey: "a0" }],
        ["4-a", "div", "2-a", { sortKey: "a0" }],
      ),
    );
  });
});

describe("validateDocument: HTML nesting rule", () => {
  test.each<[string, Tag[], DocumentErrorReason]>([
    ["div under p", ["p", "div"], "block-in-p"],
    ["div under span under p", ["p", "span", "div"], "block-in-p"],
    ["ul under p", ["p", "ul"], "block-in-p"],
    ["p under p", ["p", "p"], "block-in-p"],
    ["h2 directly under h1", ["h1", "h2"], "heading-in-heading"],
    ["a under div under a", ["a", "div", "a"], "a-in-a"],
    ["button under span under button", ["button", "span", "button"], "button-in-button"],
    // Read back identically by the parser, but rejected on purpose so the rule stays simple.
    ["div under button under p", ["p", "button", "div"], "block-in-p"],
    ["li under div under li", ["li", "div", "li"], "li-in-li"],
  ])("rejects %s", (_, tags, reason) => {
    expectErrors(chain(...tags), [["nodes", `${tags.length}-a`, "tag"], reason]);
  });

  test.each<[string, Tag[]]>([
    ["span under p", ["p", "span"]],
    ["a under p", ["p", "a"]],
    ["button under p", ["p", "button"]],
    ["label under p", ["p", "label"]],
    ["div under h1", ["h1", "div"]],
    ["h2 under span under h1", ["h1", "span", "h2"]],
    ["p under span under div", ["div", "span", "p"]],
    ["li under ul under li", ["li", "ul", "li"]],
    ["li under ol under div under li", ["li", "ol", "div", "li"]],
    ["li under div, with no li above", ["div", "li"]],
    ["div under a", ["a", "div"]],
  ])("accepts %s", (_, tags) => {
    expectValid(chain(...tags));
  });

  test("checks a Text node's tag too", () => {
    expectErrors(build(["1-a", "p", PAGE], ["2-a", "div", "1-a", { text: true }]), [
      ["nodes", "2-a", "tag"],
      "block-in-p",
    ]);
  });

  test("reports nesting errors in document order", () => {
    expectErrors(
      build(
        ["1-a", "p", PAGE],
        ["3-a", "div", "1-a", { sortKey: "a1" }],
        ["2-a", "ul", "1-a", { sortKey: "a0" }],
      ),
      [["nodes", "2-a", "tag"], "block-in-p"],
      [["nodes", "3-a", "tag"], "block-in-p"],
    );
  });

  test("checks each artboard on its own", () => {
    expectValid(build(["1-a", "a", PAGE], ["2-a", "div", PAGE], ["3-a", "a", "2-a"]));
  });
});
