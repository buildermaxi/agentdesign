import { describe, expect, test } from "bun:test";
import { exportHtml, getChildren, type Node, type NodeId } from "../src/index.ts";
import { workspace } from "./helpers.ts";

type Workspace = ReturnType<typeof workspace>;
type Diagnostic = {
  reason: string;
  tag: string;
  message: string;
  attribute?: string;
  property?: string;
  value?: string;
};
type InsertOutput = { nodeIds: string[]; diagnostics: Diagnostic[] };

const html = (w: Workspace, id: NodeId) => {
  const exported = exportHtml(w.doc, id);
  if (!exported.ok) throw new Error(exported.message);
  return exported.html;
};

/**
 * A board with: a keypad key (a flex `button` around one `span` Text), a paragraph Text with a bold
 * range, a pre-wrap Text, a row of two Texts, an empty box and a block `div` around one Text.
 */
function setup() {
  const w = workspace();
  const page = w.page("Main");
  const board = w.frame(page);
  const ids = w.ok<InsertOutput>("insertHtml", {
    parent: board,
    html:
      `<button data-od-name="Key" style="display: flex; padding: 8px; color: #111111">` +
      `<span data-od-name="Label">1</span></button>` +
      `<p data-od-name="Para">Hello <b>bold</b></p>` +
      `<div data-od-name="Pre" style="white-space: pre-wrap">a  b\n c</div>` +
      `<div data-od-name="Pair"><p>One</p><p>Two</p></div>` +
      `<div data-od-name="Box" style="width: 10px"></div>` +
      `<div data-od-name="Block"><p>Block</p></div>`,
  }).output.nodeIds;
  const [key = "", para = "", pre = "", pair = "", box = "", block = ""] = ids;
  const label = getChildren(w.doc, key)[0] as NodeId;
  const target = w.frame(page);
  return { w, board, target, key, label, para, pre, pair, box, block };
}

/** Inserts `markup` at the end of `parent`, and returns its top-level nodes and diagnostics. */
function insert(w: Workspace, parent: NodeId, markup: string) {
  const { output } = w.ok<InsertOutput>("insertHtml", { parent, html: markup });
  return {
    ids: output.nodeIds,
    diagnostics: output.diagnostics,
    node: (id: string) => node(w, id),
  };
}

function node(w: Workspace, id: string): Node {
  const found = w.doc.nodes[id];
  if (found === undefined) throw new Error(`no node ${id}`);
  return found;
}

/** The only child of `id`, which must have exactly one. */
function onlyChild(w: Workspace, id: NodeId): Node {
  const children = getChildren(w.doc, id);
  expect(children).toHaveLength(1);
  return node(w, children[0] as NodeId);
}

describe("od-clone overrides: style", () => {
  test("`style` is merged into the copy's root styles; the rest of the copy is unchanged", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}" style="padding: 4px; background-color: #ff0000"></od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    const copy = node(w, ids[0] as string);
    expect(copy.styles).toEqual({
      display: "flex",
      color: "#111111",
      "padding-top": "4px",
      "padding-right": "4px",
      "padding-bottom": "4px",
      "padding-left": "4px",
      "background-color": "#ff0000",
    });
    expect(copy.name).toBe("Key");
    expect(onlyChild(w, ids[0] as string)).toMatchObject({ type: "Text", text: "1" });
    // The original keeps its own styles.
    expect(node(w, key).styles["padding-top"]).toBe("8px");
  });

  test("a rejected declaration is a diagnostic, as on any `style`; the others apply", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}" style="color: nope; width: 40px; float: left"/>`,
    );
    expect(node(w, ids[0] as string).styles).toMatchObject({ width: "40px", color: "#111111" });
    expect(diagnostics.map((d) => [d.reason, d.tag, d.attribute, d.property])).toEqual([
      ["invalid-value", "od-clone", "style", "color"],
      ["unsupported-property", "od-clone", "style", "float"],
    ]);
  });

  test("`white-space: pre` on a Frame root is dropped with a diagnostic, as on an element", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}" style="white-space: pre; width: 40px"/>`,
    );
    const copy = node(w, ids[0] as string);
    expect(copy.styles["white-space"]).toBeUndefined();
    expect(copy.styles.width).toBe("40px");
    expect(diagnostics).toEqual([
      expect.objectContaining({
        reason: "unsupported-value",
        tag: "od-clone",
        attribute: "style",
        property: "white-space",
        value: "pre",
      }),
    ]);
  });

  test("a `white-space` that stops keeping spaces on a Text root collapses its text", () => {
    const { w, target, pre } = setup();
    expect(node(w, pre)).toMatchObject({ type: "Text", text: "a  b\n c" });
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${pre}" style="white-space: normal"/>`,
    );
    expect(diagnostics).toEqual([]);
    // A `\n` is a line break, kept; the spaces around it collapse, as `setStyles` does.
    expect(node(w, ids[0] as string)).toMatchObject({ type: "Text", text: "a b\nc" });
    w.ok("setStyles", { nodeIds: [pre], declarations: [{ property: "white-space", value: null }] });
    expect(node(w, pre)).toMatchObject({ text: "a b\nc" });
  });
});

describe("od-clone overrides: name", () => {
  test("`data-od-name` names the copy's root", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}" data-od-name="Key 7"/>`,
    );
    expect(diagnostics).toEqual([]);
    expect(node(w, ids[0] as string).name).toBe("Key 7");
    expect(onlyChild(w, ids[0] as string).name).toBe("Label");
  });

  test("an invalid name is an `invalid-name` diagnostic: the copy keeps its name", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(w, target, `<od-clone node="${key}" data-od-name=""/>`);
    expect(node(w, ids[0] as string).name).toBe("Key");
    expect(diagnostics).toEqual([
      expect.objectContaining({
        reason: "invalid-name",
        tag: "od-clone",
        attribute: "data-od-name",
        value: "",
      }),
    ]);
  });
});

describe("od-clone overrides: replacement text", () => {
  test("the content replaces the text of the copy's one Text node, a descendant", () => {
    const { w, target, key, label } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<div style="display: flex">` +
        `<od-clone node="${key}">7</od-clone><od-clone node="${key}">8</od-clone>` +
        `<od-clone node="${key}" data-od-name="Key 9" style="color: #00ff00">9</od-clone></div>`,
    );
    expect(diagnostics).toEqual([]);
    const row = ids[0] as string;
    const keys = getChildren(w.doc, row);
    expect(keys.map((id) => onlyChild(w, id))).toMatchObject([
      { type: "Text", name: "Label", text: "7" },
      { type: "Text", name: "Label", text: "8" },
      { type: "Text", name: "Label", text: "9" },
    ]);
    expect(node(w, keys[2] as string)).toMatchObject({
      name: "Key 9",
      styles: expect.objectContaining({ color: "#00ff00", display: "flex" }),
    });
    // The original keeps its label.
    expect(node(w, label)).toMatchObject({ text: "1" });
  });

  test("the copy's root may be the Text: its old ranges are dropped", () => {
    const { w, target, para } = setup();
    expect(node(w, para)).toMatchObject({ text: "Hello bold" });
    expect((node(w, para) as { ranges?: unknown[] }).ranges).toHaveLength(1);
    const { ids, diagnostics } = insert(w, target, `<od-clone node="${para}">Bye now</od-clone>`);
    expect(diagnostics).toEqual([]);
    const copy = node(w, ids[0] as string);
    expect(copy).toMatchObject({ type: "Text", name: "Para", text: "Bye now" });
    expect(copy.type === "Text" ? copy.ranges : "not a text").toBeUndefined();
  });

  test("inline markup is read as `setText { html }` reads it: line breaks and ranges", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}">2<br><b>ABC</b></od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    expect(onlyChild(w, ids[0] as string)).toMatchObject({
      text: "2\nABC",
      ranges: [{ start: 2, end: 5, styles: { "font-weight": "bolder" } }],
    });
  });

  test("markup that is not inline is dropped with a diagnostic: the copy keeps its text", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}" class="x"><p>inside</p></od-clone>`,
    );
    expect(html(w, ids[0] as string)).toBe(html(w, key));
    expect(diagnostics.map((d) => [d.reason, d.tag, d.attribute])).toEqual([
      ["unsupported-attribute", "od-clone", "class"],
      ["unsupported-element", "od-clone", undefined],
    ]);
  });

  test.each(["pair", "box"] as const)(
    "a copy with no Text node or several (%s) keeps its text: `clone-text-ambiguous`",
    (which) => {
      const s = setup();
      const id = s[which];
      const { ids, diagnostics } = insert(s.w, s.target, `<od-clone node="${id}">7</od-clone>`);
      expect(html(s.w, ids[0] as string)).toBe(html(s.w, id));
      expect(diagnostics).toEqual([
        expect.objectContaining({ reason: "clone-text-ambiguous", tag: "od-clone" }),
      ]);
      expect(diagnostics[0]?.message).toContain(which === "pair" ? "2 Text nodes" : "no Text");
    },
  );

  test("whitespace-only content (pretty-printed HTML) keeps the text, with no diagnostic", () => {
    const { w, target, key, pair } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}">\n  \n</od-clone><od-clone node="${pair}">\n</od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    expect(html(w, ids[0] as string)).toBe(html(w, key));
    expect(html(w, ids[1] as string)).toBe(html(w, pair));
  });

  test("the text is normalized for the target's tag and its `white-space` after the merge", () => {
    const { w, target, para, pre } = setup();
    const { ids } = insert(
      w,
      target,
      `<od-clone node="${pre}">x   y</od-clone>` +
        `<od-clone node="${pre}" style="white-space: normal">x   y</od-clone>` +
        `<od-clone node="${para}" style="white-space: pre">x   y</od-clone>` +
        `<od-clone node="${para}">  x   y  </od-clone>`,
    );
    expect(ids.map((id) => (node(w, id) as { text?: string }).text)).toEqual([
      "x   y",
      "x y",
      "x   y",
      "x y",
    ]);
  });

  test("the parser's own changes inside the content are reported, never silent", () => {
    const { w, target, key } = setup();
    // Outside a table, the HTML parser ignores `<td>` and keeps its content, as anywhere in the
    // HTML of insert_html: said with `ignored-tag`.
    const cell = insert(w, target, `<od-clone node="${key}"><td>7</td></od-clone>`);
    expect(cell.diagnostics.map((d) => [d.reason, d.tag])).toEqual([["ignored-tag", "td"]]);
    expect(onlyChild(w, cell.ids[0] as string)).toMatchObject({ text: "7" });
    const stray = insert(w, target, `<od-clone node="${key}">7</b></od-clone>`);
    expect(stray.diagnostics.map((d) => [d.reason, d.tag])).toEqual([["ignored-end-tag", "b"]]);
  });

  test("an invalid name on a copy with none says so, not a name its new text would change", () => {
    const { w, target } = setup();
    const { ids } = insert(w, target, `<p>Old</p>`);
    const copy = insert(w, target, `<od-clone node="${ids[0]}" data-od-name="">New</od-clone>`);
    expect(node(w, copy.ids[0] as string)).not.toHaveProperty("name");
    expect(copy.diagnostics.map((d) => d.reason)).toEqual(["invalid-name"]);
    expect(copy.diagnostics[0]?.message).toEndWith("the copy has no name of its own.");
    expect(copy.diagnostics[0]?.message).not.toContain("Old");
  });

  test("an unknown clone drops its content with it: one diagnostic", () => {
    const { w, target } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="zz-z" style="color: nope" data-od-name="">7</od-clone>`,
    );
    expect(ids).toEqual([]);
    expect(diagnostics.map((d) => d.reason)).toEqual(["unknown-clone"]);
  });

  test("flags, type and image attributes are still dropped, each with a diagnostic", () => {
    const { w, target, key } = setup();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${key}" data-od-hidden="true" data-od-locked="true" data-od-type="Text" src="x" alt=""/>`,
    );
    expect(html(w, ids[0] as string)).toBe(html(w, key));
    expect(diagnostics.map((d) => [d.reason, d.attribute])).toEqual([
      ["unsupported-attribute", "data-od-hidden"],
      ["unsupported-attribute", "data-od-locked"],
      ["unsupported-attribute", "data-od-type"],
      ["unsupported-attribute", "src"],
      ["unsupported-attribute", "alt"],
    ]);
  });
});

/** The texts of `id`'s children, and the names given to those that are not Texts. */
function texts(w: Workspace, id: NodeId): (string | undefined)[] {
  return getChildren(w.doc, id).map((child) => {
    const found = node(w, child);
    return found.type === "Text" ? found.text : found.name;
  });
}

describe("od-clone overrides: the whitespace around the copy", () => {
  test("a copy made `display: none` is no neighbor: the text around it keeps its spaces", () => {
    const { w, target, block } = setup();
    // Chrome renders `one three`: the hidden box is not there, the spaces around it are.
    const plain = insert(w, target, `<div>one <od-clone node="${block}"></od-clone> three</div>`);
    expect(texts(w, plain.ids[0] as string)).toEqual(["one", "Block", "three"]);
    const hidden = insert(
      w,
      target,
      `<div>one <od-clone node="${block}" style="display: none"></od-clone>three</div>`,
    );
    expect(hidden.diagnostics).toEqual([]);
    expect(texts(w, hidden.ids[0] as string)).toEqual(["one ", "Block", "three"]);
  });

  test("a block copy made `display: inline-block` is an inline neighbor", () => {
    const { w, target, block } = setup();
    // Chrome keeps the spaces around an inline-level box, whatever its tag.
    const { ids, diagnostics } = insert(
      w,
      target,
      `<div>one <od-clone node="${block}" style="display: inline-block"></od-clone> three</div>`,
    );
    expect(diagnostics).toEqual([]);
    expect(texts(w, ids[0] as string)).toEqual(["one ", "Block", " three"]);
  });
});

/** A stat card: its two texts named, a third one that is not, whose shown name is its text. */
function stat() {
  const s = setup();
  const { ids } = insert(
    s.w,
    s.board,
    `<div data-od-name="Stat"><span data-od-name="Value">0%</span>` +
      `<p data-od-name="Label">nothing <b>yet</b></p><p>Footnote</p></div>`,
  );
  return { ...s, stat: ids[0] as string };
}
const textsOf = (w: Workspace, id: string) =>
  getChildren(w.doc, id).map((child) => (node(w, child) as { text?: string }).text);
const reasons = (diagnostics: Diagnostic[]) =>
  diagnostics.map((d) => [d.reason, d.tag, d.attribute, d.value]);

describe("od-clone overrides: named texts (#198)", () => {
  test("a row of 4 two-text cards in one insert, each with its value and label", () => {
    const { w, target, stat: id } = stat();
    const cards = [
      ["99%", "uptime"],
      ["12ms", "latency"],
      ["4.2k", "users"],
      ["0", "incidents"],
    ];
    const { ids, diagnostics } = insert(
      w,
      target,
      `<div>\n${cards
        .map(
          ([value, label]) =>
            `  <od-clone node="${id}" data-od-name="${label}">\n` +
            `    <od-text name="Value">${value}</od-text>\n` +
            `    <od-text name="Label">${label}</od-text>\n  </od-clone>\n`,
        )
        .join("")}</div>`,
    );
    expect(diagnostics).toEqual([]);
    const copies = getChildren(w.doc, ids[0] as string);
    expect(copies.map((copy) => textsOf(w, copy))).toEqual(
      cards.map((card) => [...card, "Footnote"]),
    );
    expect(copies.map((copy) => node(w, copy).name)).toEqual(cards.map(([, label]) => label));
    // The texts keep their names, the original its texts, and the styled part of the old text is gone.
    expect(getChildren(w.doc, copies[0] as string).map((text) => node(w, text).name)).toEqual([
      "Value",
      "Label",
      undefined,
    ]);
    expect(getChildren(w.doc, copies[0] as string).map((text) => node(w, text))).not.toContainEqual(
      expect.objectContaining({ ranges: expect.anything() }),
    );
    expect(textsOf(w, id)).toEqual(["0%", "nothing yet", "Footnote"]);
  });

  test("inline markup as `set_text` takes; what is not named keeps its text", () => {
    const { w, target, stat: id } = stat();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${id}"><od-text name="Label">up<br><b>now</b></od-text></od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    expect(textsOf(w, ids[0] as string)).toEqual(["0%", "up\nnow", "Footnote"]);
    expect(node(w, getChildren(w.doc, ids[0] as string)[1] as string)).toMatchObject({
      ranges: [{ start: 3, end: 6, styles: { "font-weight": "bolder" } }],
    });
  });

  test("a name given to no text, or only shown, is `clone-text-unknown`, the names there given", () => {
    const { w, target, stat: id, pair } = stat();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${id}"><od-text name="value">a</od-text><od-text name="Footnote">b</od-text>` +
        `<od-text name="Stat">c</od-text><od-text>d</od-text><od-text name="Value">1</od-text></od-clone>` +
        `<od-clone node="${pair}"><od-text name="One">e</od-text></od-clone>`,
    );
    expect(reasons(diagnostics)).toEqual([
      ["clone-text-unknown", "od-text", "name", "value"],
      ["clone-text-unknown", "od-text", "name", "Footnote"],
      ["clone-text-unknown", "od-text", "name", "Stat"],
      ["clone-text-unknown", "od-text", undefined, undefined],
      ["clone-text-unknown", "od-text", "name", "One"],
    ]);
    expect(diagnostics[0]?.message).toContain("Its named texts: `Value`, `Label`.");
    expect(diagnostics[4]?.message).toContain("set_node_props");
    expect(textsOf(w, ids[0] as string)).toEqual(["1", "nothing yet", "Footnote"]);
    expect(html(w, ids[1] as string)).toBe(html(w, pair));
  });

  test("a name two texts have is `clone-text-ambiguous-name`: both keep their text", () => {
    const { w, target, pair } = stat();
    w.ok("setNodeProps", { nodeIds: getChildren(w.doc, pair), name: "Line" });
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${pair}"><od-text name="Line">x</od-text></od-clone>`,
    );
    expect(reasons(diagnostics)).toEqual([
      ["clone-text-ambiguous-name", "od-text", "name", "Line"],
    ]);
    expect(diagnostics[0]?.message).toContain("2 Text nodes");
    expect(html(w, ids[0] as string)).toBe(html(w, pair));
  });

  test("two `od-text` for one text: the first is kept, the other said", () => {
    const { w, target, stat: id } = stat();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${id}"><od-text name="Value">1</od-text><od-text name="Value">2</od-text></od-clone>`,
    );
    expect(reasons(diagnostics)).toEqual([
      ["clone-text-ambiguous-name", "od-text", "name", "Value"],
    ]);
    expect(textsOf(w, ids[0] as string)[0]).toBe("1");
  });

  test("plain content beside an `od-text` is dropped with a diagnostic; the named texts change", () => {
    const { w, target, stat: id } = stat();
    for (const plain of ["7", "<b>7</b>", "<br>", "<p>7</p>"]) {
      const { ids, diagnostics } = insert(
        w,
        target,
        `<od-clone node="${id}">${plain}<od-text name="Value">1</od-text></od-clone>`,
      );
      expect(reasons(diagnostics)).toEqual([
        ["unsupported-element", "od-clone", undefined, undefined],
      ]);
      expect(textsOf(w, ids[0] as string)).toEqual(["1", "nothing yet", "Footnote"]);
    }
  });

  test("an empty `od-text` empties the text, written with `/>` too; a comment is nothing", () => {
    const { w, target, stat: id } = stat();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${id}"><!-- no value --><od-text name="Value"/><od-text name="Label"> \n </od-text></od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    expect(textsOf(w, ids[0] as string)).toEqual(["", "", "Footnote"]);
  });

  test("content that is not inline, and other attributes, are dropped with a diagnostic", () => {
    const { w, target, stat: id } = stat();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${id}"><od-text name="Value" style="color: red"><div>1</div></od-text>` +
        `<od-text name="Label" data-od-name="L">ok</od-text></od-clone>`,
    );
    expect(reasons(diagnostics)).toEqual([
      ["unsupported-attribute", "od-text", "style", undefined],
      ["unsupported-element", "od-text", "name", "Value"],
      ["unsupported-attribute", "od-text", "data-od-name", undefined],
    ]);
    expect(textsOf(w, ids[0] as string)).toEqual(["0%", "ok", "Footnote"]);
  });

  test("a cloned Text is named as in the document, whatever the clone names it", () => {
    const { w, target, label } = stat();
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${label}" data-od-name="Digit" style="white-space: pre">` +
        `<od-text name="Label">a  b</od-text></od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    expect(node(w, ids[0] as string)).toMatchObject({ name: "Digit", text: "a  b" });
  });

  test("a text in a nested frame is found; `od-text` outside a clone is an ordinary element", () => {
    const { w, target, stat: id } = stat();
    const outer = insert(
      w,
      target,
      `<div><od-clone node="${id}"/></div><od-text name="Value">x</od-text>`,
    );
    expect(reasons(outer.diagnostics)).toEqual([
      ["converted-element", "od-text", undefined, undefined],
      ["unsupported-attribute", "od-text", "name", undefined],
    ]);
    const { ids, diagnostics } = insert(
      w,
      target,
      `<od-clone node="${outer.ids[0]}"><od-text name="Value">5</od-text></od-clone>`,
    );
    expect(diagnostics).toEqual([]);
    expect(textsOf(w, getChildren(w.doc, ids[0] as string)[0] as string)[0]).toBe("5");
  });

  test("plain content for a copy with several texts points to `od-text`", () => {
    const { w, target, stat: id } = stat();
    const { diagnostics } = insert(w, target, `<od-clone node="${id}">7</od-clone>`);
    expect(diagnostics[0]).toMatchObject({ reason: "clone-text-ambiguous" });
    expect(diagnostics[0]?.message).toContain('<od-text name="NAME">');
  });
});
