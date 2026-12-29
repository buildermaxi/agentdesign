import { describe, expect, test } from "bun:test";
import {
  ARTBOARD_FALLBACK_WIDTH_PX,
  MAX_COORDINATE,
  ARTBOARD_GAP_PX,
  canonicalJson,
  createDocument,
  type JsonObject,
  type JsonValue,
  type Migrations,
  openDocument,
  runMigrations,
  SCHEMA_VERSION,
  serializeDocument,
} from "../src/index.ts";
import { SVG_ICONS } from "../src/testing.ts";
import { workspace } from "./helpers.ts";

describe("canonicalJson", () => {
  test("gives the same string whatever the key insertion order, at every level", () => {
    const a: JsonValue = { b: 1, a: { y: [1, 2], x: null }, "10": true, "9": "s" };
    const b: JsonValue = { "9": "s", a: { x: null, y: [1, 2] }, "10": true, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  test("sorts keys in code unit order, integer-like keys included", () => {
    const text = canonicalJson({ b: 0, "10": 0, a: 0, "9": 0, B: 0, é: 0 });
    const order = [...text.matchAll(/"([^"]+)":/g)].map((match) => match[1]);
    expect(order).toEqual(["10", "9", "B", "a", "b", "é"]);
  });

  test("keeps array order, indents by 2 spaces and ends with a newline", () => {
    expect(canonicalJson({ list: [3, 1, { z: 1, a: [] }], e: {} })).toBe(
      '{\n  "e": {},\n  "list": [\n    3,\n    1,\n    {\n      "a": [],\n      "z": 1\n    }\n  ]\n}\n',
    );
    expect(canonicalJson("x")).toBe('"x"\n');
  });

  test("round trips through JSON.parse", () => {
    const value: JsonValue = { s: 'q"\\\n ', n: -1.5e-7, t: true, f: false, z: null, a: [[], {}] };
    expect(JSON.parse(canonicalJson(value))).toEqual(value);
  });
});

/**
 * A non-trivial document: two pages, nested frames, inline and block text, an image, hidden and
 * locked flags.
 */
function sampleDocument() {
  const w = workspace();
  const home = w.page("Home");
  w.page("Settings");
  const board = w.frame(home, "section");
  const header = w.frame(board, "header");
  w.text(header, "  Hello \n world ", "h1");
  const button = w.frame(board, "button");
  w.text(button, " Send ", "span");
  w.image(board);
  w.svg(button, SVG_ICONS.gradient, 0);
  w.ok("setNodeProps", { nodeIds: [header], hidden: true, locked: true });
  return w.doc;
}

describe("serializeDocument and openDocument", () => {
  test("a document survives serialize → open → serialize unchanged", () => {
    const doc = sampleDocument();
    const text = serializeDocument(doc);
    const opened = openDocument(text);
    expect(opened).toMatchObject({ ok: true, migratedFrom: null });
    if (opened.ok) expect(serializeDocument(opened.document)).toBe(text);
  });

  test("returns `migratedFrom: null` for a file at the current version", () => {
    expect(openDocument(serializeDocument(createDocument()))).toEqual({
      ok: true,
      document: createDocument(),
      migratedFrom: null,
    });
  });

  test("rejects text that is not JSON", () => {
    expect(openDocument("{ nope")).toMatchObject({ ok: false, reason: "unreadable-json" });
  });

  test.each(["[]", "null", "3", '"x"', "{}", '{ "schema": "1" }', '{ "schema": 0 }'])(
    "rejects %s as not an .opendesign file",
    (text) => {
      expect(openDocument(text)).toMatchObject({ ok: false, reason: "not-opendesign" });
    },
  );

  test("rejects a file from a newer build", () => {
    const text = JSON.stringify({ ...createDocument(), schema: SCHEMA_VERSION + 1 });
    expect(openDocument(text)).toMatchObject({ ok: false, reason: "too-new" });
  });

  test("rejects a file with no migration for one of its steps", () => {
    const text = JSON.stringify({ ...createDocument(), schema: 1 });
    expect(openDocument(text, { migrations: {}, schemaVersion: 2 })).toMatchObject({
      ok: false,
      reason: "migration-missing",
    });
  });

  test("rejects a file whose migration throws", () => {
    const migrations: Migrations = {
      1: () => {
        throw new Error("boom");
      },
    };
    const text = JSON.stringify({ ...createDocument(), schema: 1 });
    const result = openDocument(text, { migrations, schemaVersion: 2 });
    expect(result).toMatchObject({ ok: false, reason: "migration-failed" });
    if (!result.ok) expect(result.message).toContain("boom");
  });

  test("validates the migrated file", () => {
    // This build's documents are schema 14, so a document migrated to 15 is not valid here.
    const text = JSON.stringify({ ...createDocument(), schema: 1 });
    const result = openDocument(text, {
      migrations: {
        1: (file) => file,
        2: (file) => file,
        3: (file) => file,
        4: (file) => file,
        5: (file) => file,
        6: (file) => file,
        7: (file) => file,
        8: (file) => file,
        9: (file) => file,
        10: (file) => file,
        11: (file) => file,
        12: (file) => file,
        13: (file) => file,
        14: (file) => file,
      },
      schemaVersion: 15,
    });
    expect(result).toMatchObject({
      ok: false,
      reason: "invalid-document",
      errors: [{ path: ["schema"], reason: "unsupported-schema" }],
    });
  });

  test("this build's migrations take a schema 1 to 13 file to 14: artboards in a row, no comment, no notes, nothing else changed", () => {
    // A schema 1 file holds no image, a schema 2 file no Svg, a schema 3 file no second-wave style,
    // no file before 5 an artboard position, and no file before 6 a comment.
    const w = workspace();
    w.text(w.frame(w.page()), "Hello");
    const doc = w.doc;
    expect(SCHEMA_VERSION).toBe(14);
    const older = (schema: number) => {
      const file = JSON.parse(serializeDocument(doc)) as {
        schema: number;
        relations: Record<string, { position?: unknown }>;
        comments?: unknown;
      };
      file.schema = schema;
      if (schema < 6) delete file.comments;
      if (schema < 5)
        for (const relation of Object.values(file.relations)) delete relation.position;
      return JSON.stringify(file);
    };
    expect(openDocument(older(1))).toEqual({ ok: true, document: doc, migratedFrom: 1 });
    w.image(w.frame(w.page()));
    expect(openDocument(older(2))).toEqual({ ok: true, document: doc, migratedFrom: 2 });
    expect(openDocument(older(3))).toEqual({ ok: true, document: doc, migratedFrom: 3 });
    expect(openDocument(older(4))).toEqual({ ok: true, document: doc, migratedFrom: 4 });
    expect(openDocument(older(5))).toEqual({ ok: true, document: doc, migratedFrom: 5 });
    expect(openDocument(older(6))).toEqual({ ok: true, document: doc, migratedFrom: 6 });
    w.svg(w.frame(w.page()), SVG_ICONS.gradient);
    expect(openDocument(older(7))).toEqual({ ok: true, document: doc, migratedFrom: 7 });
    expect(openDocument(older(8))).toEqual({ ok: true, document: doc, migratedFrom: 8 });
    expect(openDocument(older(9))).toEqual({ ok: true, document: doc, migratedFrom: 9 });
    expect(openDocument(older(10))).toEqual({ ok: true, document: doc, migratedFrom: 10 });
    expect(openDocument(older(11))).toEqual({ ok: true, document: doc, migratedFrom: 11 });
    expect(openDocument(older(12))).toEqual({ ok: true, document: doc, migratedFrom: 12 });
    expect(openDocument(older(13))).toEqual({ ok: true, document: doc, migratedFrom: 13 });
    expect(doc.meta).toEqual({});
  });

  test("7 → 8 writes each token of an Svg's markup as its value in the first mode", () => {
    const w = workspace();
    const icon = w.svg(w.frame(w.page()), SVG_ICONS.fill);
    const plain = w.svg(w.frame(w.page()), SVG_ICONS.gradient);
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    w.ok("addMode", { name: "dark" });
    w.ok("setToken", { name: "--brand", type: "color", value: "#000", mode: "dark" });
    w.ok("setToken", { name: "--accent", type: "color", value: "var(--brand)" });
    w.ok("setToken", { name: "--w", type: "dimension", value: "2px" });
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      nodes: Record<string, { markup?: string }>;
    };
    file.schema = 7;
    // What schema 7's sanitizer kept: a `var()` in any CSS attribute, the root's included.
    (file.nodes[icon] as { markup: string }).markup =
      `<svg fill="var(--accent)" viewBox="0 0 8 8">` +
      `<path d="M0 0" stroke="VAR( --brand )" stroke-width="calc(var(--w) * 2)"></path>` +
      `<rect fill="var(--gone)" stroke="var(--gone, red)" stop-color="var(--brand, red)" width="4"></rect>` +
      `<title>var(--brand)</title><linearGradient id="var(--brand)"></linearGradient></svg>`;
    const opened = openDocument(JSON.stringify(file));
    if (!opened.ok) throw new Error(opened.message);
    expect(opened.migratedFrom).toBe(7);
    // An unknown token with no fallback drops its attribute, which then inherits as the `var()` did.
    (w.doc.nodes[icon] as { markup: string }).markup =
      `<svg fill="#3366ff" viewBox="0 0 8 8">` +
      `<path d="M0 0" stroke="#3366ff" stroke-width="calc(2px * 2)"></path>` +
      `<rect stop-color="#3366ff" stroke="red" width="4"></rect>` +
      `<title>var(--brand)</title><linearGradient id="var(--brand)"></linearGradient></svg>`;
    expect(opened.document).toEqual(w.doc);
    expect((opened.document.nodes[plain] as { markup: string }).markup).toBe(
      (w.doc.nodes[plain] as { markup: string }).markup,
    );
  });

  test("7 → 8 resolves a token whatever its fallback holds, and leaves a local `url()` alone", () => {
    const w = workspace();
    const icon = w.svg(w.frame(w.page()), SVG_ICONS.fill);
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      nodes: Record<string, { markup?: string }>;
    };
    file.schema = 7;
    (file.nodes[icon] as { markup: string }).markup =
      `<svg><linearGradient id="var(--brand)"></linearGradient>` +
      `<path fill="url(&quot;#var(--brand)&quot;)" ` +
      `stroke="var(--brand, color-mix(in srgb, rgb(255 0 0), white))"></path>` +
      `<rect fill="var(--gone, color-mix(in srgb, var(--brand), white))" ` +
      `stroke="url('#var(--brand)') var(--brand)"></rect></svg>`;
    const opened = openDocument(JSON.stringify(file));
    if (!opened.ok) throw new Error(opened.message);
    expect((opened.document.nodes[icon] as { markup: string }).markup).toBe(
      `<svg><linearGradient id="var(--brand)"></linearGradient>` +
        `<path fill="url(&quot;#var(--brand)&quot;)" stroke="#3366ff"></path>` +
        `<rect fill="color-mix(in srgb, #3366ff, white)" ` +
        `stroke="url('#var(--brand)') #3366ff"></rect></svg>`,
    );
  });

  test("7 → 8 keeps a local `url()` in a fallback, and survives deep nesting", () => {
    const w = workspace();
    const icon = w.svg(w.frame(w.page()), SVG_ICONS.fill);
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      nodes: Record<string, { markup?: string }>;
    };
    file.schema = 7;
    const deep = "var(--a,".repeat(12000) + "red" + ")".repeat(12000);
    (file.nodes[icon] as { markup: string }).markup =
      `<svg><linearGradient id="g"></linearGradient>` +
      `<path fill="var(--gone, url(#g))" stroke="var(--brand, url('#g'))"></path>` +
      `<rect fill="var(--gone, url(&quot;#a(&quot;))" stroke="${deep}"></rect></svg>`;
    const opened = openDocument(JSON.stringify(file));
    if (!opened.ok) throw new Error(opened.message);
    // Past a depth no one writes, the `var()` stays as written and the sanitizer drops it.
    expect((opened.document.nodes[icon] as { markup: string }).markup).toBe(
      `<svg><linearGradient id="g"></linearGradient>` +
        `<path fill="url(#g)" stroke="#3366ff"></path>` +
        `<rect fill="url(&quot;#a(&quot;)"></rect></svg>`,
    );
  });

  test("7 → 8 leaves markup schema 7 would refuse for validation to report", () => {
    const w = workspace();
    const icon = w.svg(w.frame(w.page()), SVG_ICONS.fill);
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      nodes: Record<string, { markup?: string }>;
    };
    file.schema = 7;
    for (const markup of [
      `<svg><script>x()</script><path fill="var(--brand)"></path></svg>`,
      `<svg><path fill="var(--brand)"></path></svg><div></div>`,
      `<svg><path fill="var(--brand)" onclick="x()"></path></svg>`,
    ]) {
      (file.nodes[icon] as { markup: string }).markup = markup;
      expect(openDocument(JSON.stringify(file)), markup).toMatchObject({
        ok: false,
        reason: "invalid-document",
        errors: [{ path: ["nodes", icon, "markup"], reason: "invalid-svg-markup" }],
      });
    }
  });

  test("5 → 6 adds an empty `comments` and changes nothing else", () => {
    const w = workspace();
    w.text(w.frame(w.page()), "Hello");
    const file = JSON.parse(serializeDocument(w.doc)) as Record<string, unknown>;
    delete file.comments;
    file.schema = 5;
    const opened = openDocument(JSON.stringify(file));
    expect(opened).toEqual({ ok: true, document: w.doc, migratedFrom: 5 });
    if (opened.ok) expect(opened.document.comments).toEqual({});
  });

  test("a document with comments, replies, resolved and detached, round-trips unchanged", () => {
    const w = workspace();
    const page = w.page();
    const board = w.frame(page);
    const title = w.text(board, "Hello");
    const kept = w.ok<{ commentId: string }>("addComment", { nodeId: title, text: "Bigger?" });
    w.ok("replyToComment", { commentId: kept.output.commentId, text: "Line one\nLine two" });
    const done = w.ok<{ commentId: string }>("addComment", { nodeId: board, text: "Padding" });
    w.ok("resolveComment", { commentId: done.output.commentId });
    // Its node goes: the comment stays, detached.
    w.ok("addComment", { nodeId: title, text: "Detached soon" });
    w.ok("deleteNodes", { nodeIds: [title] });
    const text = serializeDocument(w.doc);
    const opened = openDocument(text);
    expect(opened).toEqual({ ok: true, document: w.doc, migratedFrom: null });
    if (opened.ok) expect(serializeDocument(opened.document)).toBe(text);
    expect(Object.keys(w.doc.comments)).toHaveLength(3);
  });

  test("4 → 5 places each page's artboards in a row, in page order, from the origin", () => {
    const w = workspace();
    const first = w.page();
    const second = w.page();
    const boards = [
      w.frame(first),
      w.frame(first),
      w.frame(first),
      w.frame(first),
      w.frame(second),
    ];
    const styles = (id: string) => (w.doc.nodes[id] as { styles: Record<string, string> }).styles;
    w.doc.tokens.items["--w"] = { type: "dimension", values: { default: "50px" } };
    styles(boards[0] as string).width = "100px";
    // Not a length placement can read: it counts the fallback width.
    styles(boards[1] as string).width = "50%";
    styles(boards[2] as string).width = "var(--w)";
    styles(boards[3] as string).width = "2em";
    styles(boards[3] as string)["font-size"] = "10px";
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      relations: Record<string, { position?: unknown }>;
    };
    file.schema = 4;
    for (const relation of Object.values(file.relations)) delete relation.position;
    const opened = openDocument(JSON.stringify(file));
    if (!opened.ok) throw new Error(opened.message);
    const position = (id: string) => opened.document.relations[id]?.position;
    expect(boards.map(position)).toEqual([
      { x: 0, y: 0 },
      { x: 100 + ARTBOARD_GAP_PX, y: 0 },
      { x: 100 + 2 * ARTBOARD_GAP_PX + ARTBOARD_FALLBACK_WIDTH_PX, y: 0 },
      { x: 150 + 3 * ARTBOARD_GAP_PX + ARTBOARD_FALLBACK_WIDTH_PX, y: 0 },
      { x: 0, y: 0 },
    ]);
  });

  test("4 → 5 keeps every position within the coordinate limit, however wide the row", () => {
    const w = workspace();
    const page = w.page();
    const boards = [w.frame(page), w.frame(page), w.frame(page)];
    for (const id of boards) {
      (w.doc.nodes[id] as { styles: Record<string, string> }).styles.width = "1000000px";
    }
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      relations: Record<string, { position?: unknown }>;
    };
    file.schema = 4;
    for (const relation of Object.values(file.relations)) delete relation.position;
    const opened = openDocument(JSON.stringify(file));
    if (!opened.ok) throw new Error(opened.message);
    expect(boards.map((id) => opened.document.relations[id]?.position)).toEqual([
      { x: 0, y: 0 },
      { x: MAX_COORDINATE, y: 0 },
      { x: MAX_COORDINATE, y: 0 },
    ]);
  });

  test("3 → 4 drops a lone `+` or `-` that schema 3 accepted and Chrome ignores", () => {
    const w = workspace();
    const keep = w.frame(w.page());
    const strip = w.frame(w.page());
    const styles = (id: string) => (w.doc.nodes[id] as { styles: Record<string, string> }).styles;
    const file = JSON.parse(serializeDocument(w.doc)) as {
      schema: number;
      tokens: { items: Record<string, unknown> };
      nodes: Record<string, { styles: Record<string, string> }>;
    };
    file.schema = 3;
    file.tokens.items["--ok"] = { type: "color", values: { default: "red" } };
    file.tokens.items["--bad"] = { type: "color", values: { default: "rgb(- 0 0/50%)" } };
    (file.nodes[keep] as { styles: object }).styles = {
      width: "10px",
      color: "var(--ok)",
      "background-color": "rgb(0 0 0)",
    };
    (file.nodes[strip] as { styles: object }).styles = {
      width: "10px",
      opacity: "+",
      "line-height": " - ",
      color: "var(--bad)",
      "background-color": "rgb(- 0 0/50%)",
    };
    styles(keep).width = "10px";
    styles(keep).color = "var(--ok)";
    styles(keep)["background-color"] = "rgb(0 0 0)";
    styles(strip).width = "10px";
    w.doc.tokens.items["--ok"] = { type: "color", values: { default: "red" } };
    expect(openDocument(JSON.stringify(file))).toEqual({
      ok: true,
      document: w.doc,
      migratedFrom: 3,
    });
  });

  test("a build of schema 3 refuses a file with second-wave styles as too new", () => {
    const w = workspace();
    const frame = w.frame(w.page());
    (w.doc.nodes[frame] as { styles: object }).styles = { display: "grid", "z-index": "1" };
    const text = serializeDocument(w.doc);
    expect(
      openDocument(text, { migrations: { 1: (f) => f, 2: (f) => f }, schemaVersion: 3 }),
    ).toMatchObject({
      ok: false,
      reason: "too-new",
    });
  });

  test("a schema 2 build refuses a file with an Svg as too new, not as invalid", () => {
    const text = serializeDocument(sampleDocument());
    expect(
      openDocument(text, { schemaVersion: 2, migrations: { 1: (file) => file } }),
    ).toMatchObject({
      ok: false,
      reason: "too-new",
    });
  });

  test("a schema 1 build refuses a file with an image as too new, not as invalid", () => {
    const doc = sampleDocument();
    const text = serializeDocument(doc);
    expect(openDocument(text, { schemaVersion: 1, migrations: {} })).toMatchObject({
      ok: false,
      reason: "too-new",
    });
  });

  test("rejects an invalid document with the validation errors", () => {
    const text = JSON.stringify({ ...createDocument(), pages: { "1-a": { name: "" } } });
    const result = openDocument(text);
    expect(result).toMatchObject({ ok: false, reason: "invalid-document" });
    if (!result.ok) expect(result.errors?.length).toBeGreaterThan(0);
  });

  test("never throws, even on hostile text", () => {
    const deep = "[".repeat(200_000) + "]".repeat(200_000);
    for (const text of [deep, "", "\u0000", '{"schema":1,"__proto__":{}}', undefined as never]) {
      expect(() => openDocument(text)).not.toThrow();
      expect(openDocument(text).ok).toBe(false);
    }
  });
});

/** Fake migrations 1 → 2 → 3 that record their calls. */
const fake = (calls: number[]): Migrations => ({
  1: (file) => {
    calls.push(1);
    return { ...file, one: true };
  },
  2: (file) => {
    calls.push(2);
    return { ...file, two: file.one === true && file.schema === 2, schema: "ignored" };
  },
});
describe("runMigrations", () => {
  test("chains 1 → 2 → 3 in order and sets `schema` after each step", () => {
    const calls: number[] = [];
    const input: JsonObject = { schema: 1, data: { kept: [1] } };
    const before = JSON.stringify(input);
    const result = runMigrations(input, fake(calls), 3);
    expect(calls).toEqual([1, 2]);
    expect(result).toEqual({
      ok: true,
      file: { schema: 3, data: { kept: [1] }, one: true, two: true },
      migratedFrom: 1,
    });
    expect(JSON.stringify(input)).toBe(before);
  });

  test("starts from the file's own version", () => {
    const calls: number[] = [];
    expect(runMigrations({ schema: 2 }, fake(calls), 3)).toMatchObject({
      ok: true,
      file: { schema: 3 },
      migratedFrom: 2,
    });
    expect(calls).toEqual([2]);
  });

  test("leaves a file at the target version as is", () => {
    const input: JsonObject = { schema: 3 };
    expect(runMigrations(input, fake([]), 3)).toEqual({
      ok: true,
      file: input,
      migratedFrom: null,
    });
  });

  test("leaves the input unmodified even if a migration mutates its argument", () => {
    const input: JsonObject = { schema: 1, list: [1] };
    const migrations: Migrations = {
      1: (file) => {
        (file.list as number[]).push(2);
        file.schema = 99;
        return file;
      },
    };
    expect(runMigrations(input, migrations, 2)).toMatchObject({ ok: true, file: { schema: 2 } });
    expect(input).toEqual({ schema: 1, list: [1] });
  });

  test("fails cleanly when a step is missing", () => {
    const calls: number[] = [];
    const migrations = fake(calls);
    const result = runMigrations({ schema: 1 }, { 1: migrations[1] as never }, 3);
    expect(result).toMatchObject({ ok: false, reason: "migration-missing" });
    if (!result.ok) expect(result.message).toContain("2 to 3");
  });

  test("fails cleanly when a step throws or returns something else than an object", () => {
    const throwing: Migrations = {
      1: () => {
        throw new TypeError("bad");
      },
    };
    expect(runMigrations({ schema: 1 }, throwing, 2)).toMatchObject({
      ok: false,
      reason: "migration-failed",
    });
    for (const returned of [null, [], 3, "x"] as JsonValue[]) {
      expect(runMigrations({ schema: 1 }, { 1: () => returned }, 2)).toMatchObject({
        ok: false,
        reason: "migration-failed",
      });
    }
  });

  test("fails cleanly when a step returns a non-plain object or one that cannot be read", () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("trap");
        },
      },
    );
    for (const returned of [new Date(0), new Map([["schema", 2]]), hostile]) {
      const migrations: Migrations = { 1: () => returned as never };
      expect(() => runMigrations({ schema: 1 }, migrations, 2)).not.toThrow();
      expect(runMigrations({ schema: 1 }, migrations, 2)).toMatchObject({
        ok: false,
        reason: "migration-failed",
      });
    }
  });

  test("rejects a file that is too new or has no valid schema", () => {
    expect(runMigrations({ schema: 4 }, {}, 3)).toMatchObject({ ok: false, reason: "too-new" });
    expect(runMigrations({}, {}, 3)).toMatchObject({ ok: false, reason: "not-opendesign" });
  });
});
