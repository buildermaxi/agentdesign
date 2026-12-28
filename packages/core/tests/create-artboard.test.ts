import { describe, expect, test } from "bun:test";
import { getChildren, MAX_COORDINATE, type StyleDiagnostic } from "../src/index.ts";
import { isCommandOutput } from "../src/command-output.ts";
import { workspace } from "./helpers.ts";

/** A page with one artboard and a node inside it. */
function board() {
  const w = workspace();
  const pageId = w.page();
  const existing = w.frame(pageId);
  const inner = w.frame(existing);
  return { w, pageId, existing, inner };
}

describe("createArtboard", () => {
  test("adds a sized white flex-column div Frame at the end of the page", () => {
    const { w, pageId, existing } = board();
    // `w.ok` also checks that the document stays valid and that `inverse` restores it.
    const { output, patches } = w.ok<{ nodeId: string }>("createArtboard", {
      pageId,
      name: "iPhone 15",
      width: 390,
      height: 844,
    });
    expect(getChildren(w.doc, pageId)).toEqual([existing, output.nodeId]);
    expect(w.doc.nodes[output.nodeId]).toEqual({
      type: "Frame",
      name: "iPhone 15",
      tag: "div",
      // Ordinary styles (#122): HTML written as agents write it (flex, `border-box`, absolute
      // children) renders as meant, and the defaults show, can be edited and are exported.
      styles: {
        "background-color": "#ffffff",
        "box-sizing": "border-box",
        display: "flex",
        "flex-direction": "column",
        height: "844px",
        position: "relative",
        width: "390px",
      },
      hidden: false,
      locked: false,
    });
    expect(patches).toEqual([
      { op: "add", path: ["nodes", output.nodeId], value: expect.any(Object) },
      { op: "add", path: ["relations", output.nodeId], value: expect.any(Object) },
    ]);
  });

  test("goes where `position` says, if it is a place on the canvas", () => {
    const { w, pageId } = board();
    const input = { pageId, name: "Drawn", width: 50, height: 60 };
    const position = { x: -120, y: 40 };
    const { output } = w.ok<{ nodeId: string }>("createArtboard", { ...input, position });
    expect(w.doc.relations[output.nodeId]?.position).toEqual(position);
    for (const wrong of [{ x: MAX_COORDINATE + 1, y: 0 }, { x: 0 }, "0,0", null]) {
      w.rejected("createArtboard", { ...input, position: wrong }, "invalid-input");
    }
  });

  test("accepts a fractional size, on an empty page", () => {
    const w = workspace();
    const pageId = w.page();
    const { output } = w.ok<{ nodeId: string }>("createArtboard", {
      pageId,
      name: "Half",
      width: 0.5,
      height: 100.25,
    });
    expect(w.doc.nodes[output.nodeId]?.styles).toMatchObject({
      width: "0.5px",
      height: "100.25px",
    });
    expect(getChildren(w.doc, pageId)).toEqual([output.nodeId]);
  });

  type Ids = { pageId: string; existing: string; inner: string };
  const valid = (ids: Ids) => ({ pageId: ids.pageId, name: "Board", width: 390, height: 844 });
  const rejections: [string, (ids: Ids) => unknown, string, string][] = [
    [
      "a node ID as `pageId`",
      (ids) => ({ ...valid(ids), pageId: ids.existing }),
      "rejected",
      "not a page",
    ],
    ["a nested node ID", (ids) => ({ ...valid(ids), pageId: ids.inner }), "rejected", "not a page"],
    ["an unknown page", (ids) => ({ ...valid(ids), pageId: "zz-z" }), "rejected", "not a page"],
    ["a non-string `pageId`", (ids) => ({ ...valid(ids), pageId: 1 }), "invalid-input", "pageId"],
    ["an empty name", (ids) => ({ ...valid(ids), name: "" }), "invalid-input", "name"],
    [
      "a name with a control character",
      (ids) => ({ ...valid(ids), name: "a\nb" }),
      "invalid-input",
      "name",
    ],
    ["a zero width", (ids) => ({ ...valid(ids), width: 0 }), "invalid-input", "width"],
    ["a negative height", (ids) => ({ ...valid(ids), height: -1 }), "invalid-input", "height"],
    ["an infinite width", (ids) => ({ ...valid(ids), width: Infinity }), "invalid-input", "width"],
    ["a NaN height", (ids) => ({ ...valid(ids), height: Number.NaN }), "invalid-input", "height"],
    ["a non-numeric width", (ids) => ({ ...valid(ids), width: "390" }), "invalid-input", "width"],
    [
      "a missing height",
      (ids) => ({ pageId: ids.pageId, name: "B", width: 1 }),
      "invalid-input",
      "height",
    ],
    ["an extra key", (ids) => ({ ...valid(ids), tag: "section" }), "invalid-input", "tag"],
    ["a non-string `style`", (ids) => ({ ...valid(ids), style: 3 }), "invalid-input", "style"],
    ["a null `style`", (ids) => ({ ...valid(ids), style: null }), "invalid-input", "style"],
  ];

  test.each(rejections)(
    "rejects %s, leaving the document unchanged",
    (_, input, reason, message) => {
      const { w, ...ids } = board();
      // `w.rejected` checks the reason, the message, and that the document did not change.
      w.rejected("createArtboard", input(ids), reason, message);
    },
  );
});

describe("createArtboard: `style` (#150)", () => {
  type Output = { nodeId: string; diagnostics?: StyleDiagnostic[] };
  const create = (w: ReturnType<typeof workspace>, pageId: string, style?: string) =>
    w.ok<Output>("createArtboard", {
      pageId,
      name: "Board",
      width: 390,
      height: 844,
      ...(style === undefined ? {} : { style }),
    });

  test("adds styles over the defaults in the same command; `background-color` replaces the white", () => {
    const { w, pageId } = board();
    w.ok("setToken", { name: "--surface", type: "color", value: "#f4f4f5" });
    const { output, patches } = create(
      w,
      pageId,
      "background-color: var(--surface); padding: 24px 16px; gap: 12px; align-items: center",
    );
    expect(output).toEqual({ nodeId: output.nodeId, diagnostics: [] });
    // One command: the node and its relation, so one undo step.
    expect(patches).toHaveLength(2);
    expect(w.doc.nodes[output.nodeId]?.styles).toEqual({
      "align-items": "center",
      "background-color": "var(--surface)",
      "box-sizing": "border-box",
      "column-gap": "12px",
      display: "flex",
      "flex-direction": "column",
      height: "844px",
      "padding-bottom": "24px",
      "padding-left": "16px",
      "padding-right": "16px",
      "padding-top": "24px",
      position: "relative",
      "row-gap": "12px",
      width: "390px",
    });
  });

  test("a default can be changed: `display`, `flex-direction`, `position`", () => {
    const { w, pageId } = board();
    const { output } = create(w, pageId, "display: grid; position: static; flex-direction: row");
    expect(w.doc.nodes[output.nodeId]?.styles).toMatchObject({
      display: "grid",
      position: "static",
      "flex-direction": "row",
    });
  });

  test("so are their logical names, which would be lost without a word (review of #213)", () => {
    const { w, pageId } = board();
    const { output } = create(w, pageId, "inline-size: 600px; block-size: 50%; color: red");
    expect(output.diagnostics?.map(({ property, reason }) => [property, reason])).toEqual([
      ["inline-size", "unsupported-property"],
      ["block-size", "unsupported-property"],
    ]);
    expect(output.diagnostics?.[0]?.message).toContain("`width` argument");
  });

  test("`width` and `height` are refused: they come from the arguments", () => {
    const { w, pageId } = board();
    const { output } = create(w, pageId, "width: 100%; color: red; height: 10px; min-height: 5px");
    expect(output.diagnostics?.map(({ property, reason }) => [property, reason])).toEqual([
      ["width", "unsupported-property"],
      ["height", "unsupported-property"],
    ]);
    expect(output.diagnostics?.[0]?.message).toContain("pixel size");
    expect(w.doc.nodes[output.nodeId]?.styles).toMatchObject({
      width: "390px",
      height: "844px",
      color: "red",
      "min-height": "5px",
    });
  });

  test("a refused declaration is reported and the others applied, as in setStyles", () => {
    const { w, pageId } = board();
    const style = "float: left; color: red !important; opacity: ; padding: 8px";
    const { output } = create(w, pageId, style);
    // The same diagnostics `setStyles` gives the same text.
    const node = w.frame(pageId);
    const styled = w.ok<{ diagnostics: StyleDiagnostic[] }>("setStyles", {
      nodeIds: [node],
      style,
    }).output;
    expect(output.diagnostics).toEqual(styled.diagnostics);
    expect(output.diagnostics?.map(({ reason }) => reason)).toEqual([
      "unsupported-property",
      "important-not-supported",
      "syntax-error",
    ]);
    expect(w.doc.nodes[output.nodeId]?.styles["padding-top"]).toBe("8px");
    expect(isCommandOutput("createArtboard", output)).toBe(true);
  });

  test("`white-space: pre` is refused, as on any Frame", () => {
    const { w, pageId } = board();
    const { output } = create(w, pageId, "white-space: pre-wrap; color: red");
    expect(output.diagnostics?.map(({ property, reason }) => [property, reason])).toEqual([
      ["white-space", "unsupported-value"],
    ]);
    expect(w.doc.nodes[output.nodeId]?.styles).not.toHaveProperty("white-space");
    // A fallback stored nowhere is not said to be stored: only the refusal is.
    const fallback = create(w, pageId, "white-space: var(--nope, pre)").output;
    expect(fallback.diagnostics?.map(({ reason }) => reason)).toEqual(["unsupported-value"]);
    // One that does not preserve is kept.
    const kept = create(w, pageId, "white-space: nowrap").output;
    expect(w.doc.nodes[kept.nodeId]?.styles["white-space"]).toBe("nowrap");
  });

  test("without `style`, no `diagnostics`; an empty one gives an empty list", () => {
    const { w, pageId } = board();
    expect(create(w, pageId).output).toEqual({ nodeId: expect.any(String) });
    expect(create(w, pageId, "").output).toEqual({ nodeId: expect.any(String), diagnostics: [] });
  });
});
