import { describe, expect, test } from "bun:test";
import { workspace } from "./helpers.ts";

/**
 * `text-wrap` makes a text wrap that a `white-space` kept on its lines, as in Chrome: each node
 * stores the `white-space` it needs for that, whatever set the `nowrap` (#126, review of #213).
 */

function fixture(html: string) {
  const w = workspace();
  const pageId = w.page();
  w.ok("insertHtml", { parent: pageId, html });
  const idOf = (name: string) => {
    const id = Object.keys(w.doc.nodes).find((each) => w.doc.nodes[each]?.name === name);
    if (id === undefined) throw new Error(`no node named ${name}`);
    return id;
  };
  const whiteSpace = (name: string) => w.doc.nodes[idOf(name)]?.styles["white-space"];
  return { ...w, pageId, idOf, whiteSpace };
}

const NAMED = (name: string, style = "") => `data-od-name="${name}" style="${style}"`;

describe("`text-wrap` in inserted HTML", () => {
  test("wraps under an inherited `nowrap`, at any depth", () => {
    const f = fixture(
      `<div ${NAMED("Outer", "white-space: nowrap")}><div ${NAMED("Inner")}>` +
        `<p ${NAMED("Wrap", "text-wrap: balance")}>a b</p>` +
        `<p ${NAMED("Style", "text-wrap-style: balance")}>a b</p>` +
        `<p ${NAMED("After", "text-wrap: balance; white-space: nowrap")}>a b</p></div></div>`,
    );
    expect(f.whiteSpace("Wrap")).toBe("normal");
    // The longhand alone, or a `white-space` written after it, keeps the text on its line.
    expect(f.whiteSpace("Style")).toBeUndefined();
    expect(f.whiteSpace("After")).toBe("nowrap");
  });

  test("stores nothing more where the text wraps already", () => {
    const f = fixture(
      `<div style="white-space: nowrap"><div style="white-space: normal">` +
        `<p ${NAMED("Wrap", "text-wrap: balance")}>a b</p></div></div>`,
    );
    expect(f.whiteSpace("Wrap")).toBeUndefined();
  });

  test("a `pre` keeps its spaces, and wraps", () => {
    const f = fixture(
      `<pre ${NAMED("Pre", "text-wrap: pretty")}>a  b</pre><pre ${NAMED("Plain")}>a  b</pre>`,
    );
    expect(f.whiteSpace("Pre")).toBe("pre-wrap");
    expect(f.whiteSpace("Plain")).toBe("pre");
    expect(f.doc.nodes[f.idOf("Pre")]).toMatchObject({ text: "a  b" });
  });

  test("wraps under the `nowrap` of where it goes: inserted, replacing, or a clone's override", () => {
    const f = fixture(
      `<div ${NAMED("Outer", "white-space: nowrap")}><p ${NAMED("Old")}>a b</p></div>` +
        `<p ${NAMED("Source")}>a b</p>`,
    );
    const wrap = "text-wrap: balance";
    f.ok("insertHtml", { parent: f.idOf("Outer"), html: `<p ${NAMED("New", wrap)}>a b</p>` });
    f.ok("insertHtml", {
      parent: f.idOf("Outer"),
      html: `<od-clone node="${f.idOf("Source")}" ${NAMED("Copy", wrap)}></od-clone>`,
    });
    f.ok("insertHtml", { replace: f.idOf("Old"), html: `<p ${NAMED("Swap", wrap)}>a b</p>` });
    expect(["New", "Copy", "Swap"].map(f.whiteSpace)).toEqual(["normal", "normal", "normal"]);
  });
});

describe("`text-wrap` in `setStyles`", () => {
  const HTML =
    `<div ${NAMED("Outer", "white-space: nowrap")}><p ${NAMED("Inherits")}>a b</p></div>` +
    `<p ${NAMED("Own", "white-space: nowrap")}>a b</p><pre ${NAMED("Pre")}>a  b</pre>` +
    `<p ${NAMED("Plain")}>a b</p>`;
  const NAMES = ["Inherits", "Own", "Pre", "Plain"];

  test("each node of a mixed selection gets what it needs", () => {
    const f = fixture(HTML);
    f.ok("setStyles", { nodeIds: NAMES.map(f.idOf), style: "text-wrap: balance", atomic: true });
    expect(NAMES.map(f.whiteSpace)).toEqual(["normal", "normal", "pre-wrap", undefined]);
  });

  test("the last of `text-wrap` and `white-space` says whether it wraps, a removal included", () => {
    const f = fixture(HTML);
    const nodeIds = ["Inherits", "Own"].map(f.idOf);
    const wrap = { property: "text-wrap", value: "balance" };
    f.ok("setStyles", {
      nodeIds,
      declarations: [wrap, { property: "white-space", value: "nowrap" }],
    });
    expect(["Inherits", "Own"].map(f.whiteSpace)).toEqual(["nowrap", "nowrap"]);
    f.ok("setStyles", { nodeIds, declarations: [wrap, { property: "white-space", value: null }] });
    expect(["Inherits", "Own"].map(f.whiteSpace)).toEqual([undefined, undefined]);
    f.ok("setStyles", { nodeIds, declarations: [{ property: "white-space", value: null }, wrap] });
    expect(["Inherits", "Own"].map(f.whiteSpace)).toEqual(["normal", undefined]);
  });
});
