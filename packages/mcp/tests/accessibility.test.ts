import { describe, expect, test } from "bun:test";
import { type AccessibilityNode, cutAccessibilityTree } from "../src/index.ts";

// How `get_accessibility_tree` cuts Chrome's tree down (#62). The rows are the shape Chrome 140
// gives for a heading, a paragraph, a button, an `a` without `href`, a list and an icon inside an
// ignored artboard (the real tree is checked by the smoke test).

type Row = [
  string,
  string,
  string,
  string | null,
  string[],
  { ignored?: boolean; inside?: boolean }?,
];

function tree(rows: Row[]): AccessibilityNode[] {
  return rows.map(([id, role, name, nodeId, children, extra = {}]) => ({
    id,
    role,
    name,
    nodeId,
    children,
    ignored: extra.ignored ?? false,
    inside: extra.inside ?? true,
  }));
}

const PAGE = tree([
  ["1", "RootWebArea", "", null, ["2"], { inside: false }],
  ["2", "none", "", null, ["3"], { ignored: true, inside: false }],
  ["3", "none", "", "board", ["10", "11", "12", "13", "14", "15"], { ignored: true }],
  ["10", "heading", "Title here", "h", ["20", "21"]],
  ["20", "StaticText", "Title ", "h", ["30"]],
  ["30", "InlineTextBox", "Title ", null, []],
  ["21", "StaticText", "here", "hs", []],
  ["11", "paragraph", "", "p", ["22"]],
  ["22", "StaticText", "Hello world", "p", ["31"]],
  ["31", "InlineTextBox", "Hello world", null, []],
  ["12", "button", "Buy", "b", ["23"]],
  ["23", "StaticText", "Buy", "b", []],
  ["13", "StaticText", "Link", "a", []],
  ["14", "list", "", "ul", ["24", "25"]],
  ["24", "listitem", "", "li1", ["26", "27"]],
  ["26", "ListMarker", "• ", "li1", ["32"]],
  ["32", "StaticText", "• ", "li1", []],
  ["27", "StaticText", "One", "li1", []],
  ["25", "listitem", "", "li2", ["28"]],
  ["28", "StaticText", "Two", "li2", []],
  ["15", "image", "", "icon", []],
]);

/** `PAGE` with `inside` set by `isInside`, as if another node were asked. */
function within(isInside: (id: string) => boolean): AccessibilityNode[] {
  return PAGE.map((node) => Object.assign(structuredClone(node), { inside: isInside(node.id) }));
}

describe("cutAccessibilityTree", () => {
  test("ignored nodes give way to their children; text boxes and list bullets go; named entries drop their text", () => {
    expect(cutAccessibilityTree(PAGE, "board")).toEqual({
      role: "none",
      name: "",
      nodeId: "board",
      children: [
        { role: "heading", name: "Title here", nodeId: "h" },
        {
          role: "paragraph",
          name: "",
          nodeId: "p",
          children: [{ role: "StaticText", name: "Hello world", nodeId: "p" }],
        },
        { role: "button", name: "Buy", nodeId: "b" },
        { role: "StaticText", name: "Link", nodeId: "a" },
        {
          role: "list",
          name: "",
          nodeId: "ul",
          children: [
            {
              role: "listitem",
              name: "",
              nodeId: "li1",
              children: [{ role: "StaticText", name: "One", nodeId: "li1" }],
            },
            {
              role: "listitem",
              name: "",
              nodeId: "li2",
              children: [{ role: "StaticText", name: "Two", nodeId: "li2" }],
            },
          ],
        },
        { role: "image", name: "", nodeId: "icon" },
      ],
    });
  });

  test("a node Chrome keeps is the root itself, with only what comes from inside it", () => {
    const inside = new Set(["14", "24", "25", "26", "27", "28", "32"]);
    const nodes = within((id) => inside.has(id));
    expect(cutAccessibilityTree(nodes, "ul")).toMatchObject({
      role: "list",
      nodeId: "ul",
      children: [{ nodeId: "li1" }, { nodeId: "li2" }],
    });
  });

  test("a node with no entry of its own (an inline span) gets a `none` root over its text", () => {
    const nodes = within((id) => id === "21");
    expect(cutAccessibilityTree(nodes, "hs")).toEqual({
      role: "none",
      name: "",
      nodeId: "hs",
      children: [{ role: "StaticText", name: "here", nodeId: "hs" }],
    });
  });

  test("an empty tree, a cycle and children that do not exist end without an error", () => {
    expect(cutAccessibilityTree([], "x")).toEqual({ role: "none", name: "", nodeId: "x" });
    const cycle = tree([
      ["1", "generic", "", "x", ["2", "9"]],
      ["2", "generic", "", "y", ["1"]],
    ]);
    expect(cutAccessibilityTree(cycle, "x")).toEqual({
      role: "generic",
      name: "",
      nodeId: "x",
      children: [{ role: "generic", name: "", nodeId: "y" }],
    });
  });
});
