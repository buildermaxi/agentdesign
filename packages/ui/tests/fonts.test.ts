import { describe, expect, test } from "bun:test";
import { type CachedFontFace, createDocument, createSession, type Patch } from "@opendesign/core";
import { createFontRegistry, listInstalledFonts } from "../src/fonts.ts";

const src = (n: number) => `font://${n.toString(16).padStart(2, "0").repeat(32)}`;
const FACES: CachedFontFace[] = [
  { family: "Inter", weight: 400, style: "normal", src: src(1) },
  { family: "Inter", weight: 700, style: "italic", src: src(2) },
  { family: "Lora", weight: 400, style: "normal", src: src(3) },
  { family: "Unused", weight: 400, style: "normal", src: src(4) },
];

/**
 * A registry on a fake font set: `added` lists each face made, as `family weight style source`,
 * and `used` each list of families it reported.
 */
function registry() {
  const added: string[] = [];
  const used: string[][] = [];
  const made = new Map<FontFace, string>();
  const fonts = createFontRegistry(
    { add: (face: FontFace) => added.push(made.get(face) ?? "?") },
    (family, source, { weight, style }) => {
      const face = {} as FontFace;
      made.set(face, `${family} ${weight} ${style} ${source}`);
      return face;
    },
    (families) => used.push(families),
  );
  return { fonts, added, used };
}

/** A session on an empty document with one page, and a way to run commands as the human. */
function session() {
  const opened = createSession({ document: createDocument(), sessionSuffix: "f" });
  const run = <O>(name: string, input: unknown): { output: O; patches: Patch[] } => {
    const result = opened.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return { output: result.output as O, patches: result.patches };
  };
  const pageId = run<{ pageId: string }>("createPage", { name: "P" }).output.pageId;
  return { doc: opened.document, run, pageId };
}

/** An icon with a text in `family`. */
const icon = (family: string) => `<svg><text font-family="${family}">a</text></svg>`;

describe("createFontRegistry", () => {
  test("registers the faces of the families the document uses, once, fallbacks included", () => {
    const s = session();
    s.run("insertHtml", {
      parent: s.pageId,
      html: `<div style="font-family: Arial, 'inter', sans-serif; width: 1px; height: 1px"></div>`,
    });
    const { fonts, added } = registry();
    fonts.setDocument(s.doc);
    expect(added).toEqual([]);
    fonts.setFaces(FACES);
    expect(added).toEqual([
      `Inter 400 normal url("${src(1)}")`,
      `Inter 700 italic url("${src(2)}")`,
    ]);
    fonts.setFaces(FACES);
    fonts.setDocument(s.doc);
    expect(added).toHaveLength(2);
  });

  test("a family shown in the font picker is registered too, and not reported as used", () => {
    const { fonts, added, used } = registry();
    fonts.setFaces(FACES);
    fonts.preview("lora");
    fonts.preview("Lora");
    expect(added).toEqual([`Lora 400 normal url("${src(3)}")`]);
    expect(used.flat()).toEqual([]);
  });

  test("two faces of one file, as a variable font gives, are both registered", () => {
    const s = session();
    s.run("insertHtml", {
      parent: s.pageId,
      html: `<div style="font-family: Inter; width: 1px; height: 1px"></div>`,
    });
    const { fonts, added } = registry();
    fonts.setDocument(s.doc);
    fonts.setFaces([
      { family: "Inter", weight: 400, style: "normal", src: src(1) },
      { family: "Inter", weight: 700, style: "normal", src: src(1) },
    ]);
    expect(added).toEqual([
      `Inter 400 normal url("${src(1)}")`,
      `Inter 700 normal url("${src(1)}")`,
    ]);
  });

  test("a style or a token that starts using a family registers it; text does not read again", () => {
    const s = session();
    const { fonts, added } = registry();
    fonts.setFaces(FACES);
    fonts.setDocument(s.doc);
    const inserted = s.run<{ nodeIds: string[] }>("insertHtml", {
      parent: s.pageId,
      html: "<p>a</p>",
    });
    fonts.changed(s.doc, inserted.patches);
    expect(added).toEqual([]);
    const [text = ""] = inserted.output.nodeIds;
    const styled = s.run("setStyles", {
      nodeIds: [text],
      declarations: [{ property: "font-family", value: "Lora" }],
    });
    fonts.changed(s.doc, styled.patches);
    expect(added).toEqual([`Lora 400 normal url("${src(3)}")`]);
    const token = s.run("setToken", { name: "--f", type: "fontFamily", value: "Inter" });
    fonts.changed(s.doc, token.patches);
    expect(added).toHaveLength(3);
    // A text change is no reason to read the document again: nothing new would be found anyway.
    const typed = s.run("setText", { nodeId: text, text: "b" });
    expect(typed.patches.every(({ path }) => path[2] === "text")).toBe(true);
    fonts.changed(s.doc, typed.patches);
    expect(added).toHaveLength(3);
  });

  test("a family set on a part of a text registers its faces too", () => {
    const s = session();
    const { fonts, added } = registry();
    fonts.setFaces(FACES);
    fonts.setDocument(s.doc);
    const [text = ""] = s.run<{ nodeIds: string[] }>("insertHtml", {
      parent: s.pageId,
      html: "<p>abc</p>",
    }).output.nodeIds;
    const styled = s.run("setTextStyles", {
      nodeId: text,
      start: 0,
      end: 2,
      declarations: [{ property: "font-family", value: "Lora" }],
    });
    fonts.changed(s.doc, styled.patches);
    expect(added).toEqual([`Lora 400 normal url("${src(3)}")`]);
  });

  test("a family in an icon's markup is registered and reported, when set and when changed (#7)", () => {
    const s = session();
    const [nodeId = ""] = s.run<{ nodeIds: string[] }>("insertHtml", {
      parent: s.pageId,
      html: icon("Inter"),
    }).output.nodeIds;
    const { fonts, added, used } = registry();
    fonts.setFaces(FACES);
    fonts.setDocument(s.doc);
    expect(added).toHaveLength(2);
    fonts.changed(s.doc, s.run("setSvg", { nodeId, markup: icon("Lora, serif") }).patches);
    expect(added.slice(2)).toEqual([`Lora 400 normal url("${src(3)}")`]);
    expect(used).toEqual([["Inter"], ["Lora"]]);
  });

  test("a family beside a token in a value is registered and reported, in each mode (#160)", () => {
    const s = session();
    s.run("addMode", { name: "dark" });
    s.run("setToken", { name: "--base", type: "fontFamily", value: "sans-serif" });
    const { fonts, added, used } = registry();
    fonts.setFaces(FACES);
    const html =
      `<div style="font-family: var(--base), Lora; width: 1px; height: 1px"></div>` +
      `<p style="font-family: Arial">a <span style="font-family: Inter, var(--base)">b</span></p>`;
    const { patches } = s.run("insertHtml", { parent: s.pageId, html });
    fonts.changed(s.doc, patches);
    expect(added.map((face) => face.split(" ")[0]).toSorted()).toEqual(["Inter", "Inter", "Lora"]);
    expect(used.flat().toSorted()).toEqual(["Arial", "Inter", "Lora"]);
  });

  test("reports the families the document means, on load and when they change", () => {
    const s = session();
    s.run("addMode", { name: "dark" });
    s.run("setToken", { name: "--f", type: "fontFamily", value: "Arial" });
    s.run("setToken", { name: "--f", type: "fontFamily", value: "'Space Grotesk'", mode: "dark" });
    const [text = ""] = s.run<{ nodeIds: string[] }>("insertHtml", {
      parent: s.pageId,
      html:
        `<p style="font-family: Inter, Roboto, sans-serif">a</p>` +
        `<p style="font-family: sans-serif">b</p><p style="font-family: 'Font-Awesome'">c</p>` +
        `<p style="font-family: var(--f)">Some <span style="font-family: Lora">text</span></p>`,
    }).output.nodeIds;
    const { fonts, used } = registry();
    fonts.setDocument(s.doc);
    // The meant family of each value only (no fallback, no generic), and only names a Google
    // Fonts family can have.
    expect(used.map((each) => each.toSorted())).toEqual([
      ["Arial", "Inter", "Lora", "Space Grotesk"],
    ]);
    const typed = s.run("setText", { nodeId: text, text: "b" });
    fonts.changed(s.doc, typed.patches);
    expect(used).toHaveLength(1);
    const styled = s.run("setStyles", {
      nodeIds: [text],
      declarations: [{ property: "font-family", value: "Nunito, Inter" }],
    });
    fonts.changed(s.doc, styled.patches);
    // Only what the change brings.
    expect(used[1]).toEqual(["Nunito"]);
    // A document opened again, or another one, is reported whole: a download that failed may be
    // tried again.
    fonts.setDocument(null);
    fonts.setDocument(s.doc);
    expect(used).toHaveLength(3);
  });

  test("a change reports only the families it brings: removing one asks for nothing", () => {
    const s = session();
    const [inter = "", lora = ""] = s.run<{ nodeIds: string[] }>("insertHtml", {
      parent: s.pageId,
      html: `<p style="font-family: Inter">a</p><p style="font-family: Lora">b</p>`,
    }).output.nodeIds;
    const { fonts, used } = registry();
    fonts.setDocument(s.doc);
    expect(used.map((each) => each.toSorted())).toEqual([["Inter", "Lora"]]);
    const removed = s.run("deleteNodes", { nodeIds: [lora] });
    fonts.changed(s.doc, removed.patches);
    expect(used).toHaveLength(1);
    // Brought back (an undo), it is new again.
    const restored = s.run("setStyles", {
      nodeIds: [inter],
      declarations: [{ property: "font-family", value: "Lora, Inter" }],
    });
    fonts.changed(s.doc, restored.patches);
    expect(used).toEqual([["Inter", "Lora"], ["Lora"]]);
  });

  test("no document: nothing is registered", () => {
    const { fonts, added } = registry();
    fonts.setDocument(null);
    fonts.setFaces(FACES);
    expect(added).toEqual([]);
  });
});

describe("listInstalledFonts", () => {
  test("lists each face's family and style, dropping names it could not send", async () => {
    const view = {
      queryLocalFonts: async () => [
        { family: "DejaVu Sans", style: "Bold", postscriptName: "DejaVuSans-Bold" },
        { family: "", style: "Regular" },
        { family: "A".repeat(300), style: "Regular" },
      ],
    };
    expect(await listInstalledFonts(view)).toEqual({
      ok: true,
      faces: [{ family: "DejaVu Sans", style: "Bold" }],
    });
  });

  test("a refusal, or no Local Font Access, is a result with the reason", async () => {
    const refused = {
      queryLocalFonts: async () => {
        throw new Error("SecurityError: not allowed");
      },
    };
    expect(await listInstalledFonts(refused)).toEqual({
      ok: false,
      message: "SecurityError: not allowed",
    });
    expect(await listInstalledFonts({})).toEqual({
      ok: false,
      message: "This window cannot list the installed fonts.",
    });
  });
});
