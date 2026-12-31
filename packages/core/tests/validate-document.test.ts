import { describe, expect, test } from "bun:test";
import {
  createDocument,
  type DocumentErrorReason,
  SCHEMA_VERSION,
  TAGS,
  validateDocument,
} from "../src/index.ts";

type Dict = Record<string, unknown>;
type Path = (string | number)[];

/** One page, an artboard `Frame` on it and a `Text` inside the artboard. */
function validDocument(): Dict {
  return {
    schema: SCHEMA_VERSION,
    pages: { "1-a": { name: "Page 1", sortKey: "a0" } },
    nodes: {
      "2-a": {
        type: "Frame",
        name: "Artboard",
        tag: "div",
        styles: { width: "390px", display: "flex" },
        hidden: false,
        locked: false,
      },
      "3-a": {
        type: "Text",
        name: "Title",
        tag: "h1",
        styles: {},
        hidden: true,
        locked: true,
        text: "Hello\u00a0world",
      },
    },
    relations: {
      "2-a": { parent: "1-a", sortKey: "a0", position: { x: 0, y: -40.5 } },
      "3-a": { parent: "2-a", sortKey: "a0V" },
    },
    tokens: { modes: ["default"], items: {} },
    comments: {
      "4-a": {
        node: "3-a",
        text: "Shorter title?\nIt wraps on a phone.",
        author: { kind: "human" },
        time: "2026-01-31T09:30:00.000Z",
        resolved: false,
        replies: {
          "5-a": {
            text: "Done.",
            author: { kind: "agent", id: "claude" },
            time: "2026-01-31T09:31:00.000Z",
          },
        },
      },
    },
    meta: {},
  };
}

const DELETE = Symbol("delete");

const token = (type: unknown, value: unknown) => ({ type, values: { default: value } });
const item = (name: string) => ["tokens", "items", name];
const style = (property: string) => ["nodes", "2-a", "styles", property];
const withToken = (type: string, value: string): [string[], unknown] => [
  ["tokens", "items", "--t"],
  { type, values: { default: value } },
];

/** A valid document with each `[path, value]` applied in order; `DELETE` removes the key. */
function edit(...changes: [string[], unknown][]): Dict {
  const doc = validDocument();
  for (const [path, value] of changes) {
    let parent = doc;
    for (const key of path.slice(0, -1)) parent = parent[key] as Dict;
    const last = path.at(-1) as string;
    if (value === DELETE) delete parent[last];
    else parent[last] = value;
  }
  return doc;
}

/** Expects exactly one error, at `path`, for `reason`. */
function expectError(doc: unknown, path: Path, reason: DocumentErrorReason): void {
  expect(validateDocument(doc)).toEqual({
    ok: false,
    errors: [{ path, reason, message: expect.any(String) }],
  });
}

/** Expects `doc` to be accepted and returned as is, not copied. */
function expectValid(doc: unknown): void {
  const result: unknown = validateDocument(doc);
  expect(result).toEqual({ ok: true, document: doc });
  expect((result as { document: unknown }).document).toBe(doc);
}

describe("validateDocument: valid documents", () => {
  test("accepts createDocument()", () => {
    expectValid(createDocument());
  });

  test("accepts a hand-written document", () => {
    expectValid(validDocument());
  });

  test("accepts the document after a JSON round trip", () => {
    expectValid(JSON.parse(JSON.stringify(validDocument())));
  });

  test.each(TAGS)("accepts the tag %s on both node types", (tag) => {
    // Not on both at once: the parent's tag could forbid the child's (`p` under `p`).
    expectValid(edit([["nodes", "2-a", "tag"], tag], [["nodes", "3-a", "tag"], "span"]));
    expectValid(edit([["nodes", "3-a", "tag"], tag]));
  });

  test("checks the text against the node's own tag", () => {
    expectValid(edit([["nodes", "3-a", "tag"], "span"], [["nodes", "3-a", "text"], " a b "]));
  });

  test("accepts a name with U+0080 and emoji", () => {
    expectValid(edit([["pages", "1-a", "name"], "Écran \u0080 🎨"]));
  });

  test("accepts null-prototype dictionaries", () => {
    expectValid(edit([["meta"], Object.create(null)]));
  });
});

describe("validateDocument: document", () => {
  test.each(["schema", "pages", "nodes", "relations", "tokens", "meta"])(
    "reports a missing %s",
    (key) => {
      expectError(edit([[key], DELETE]), [key], "missing-key");
    },
  );

  test("reports an unknown key", () => {
    expectError(edit([["extra"], 1]), ["extra"], "unknown-key");
  });

  test.each([0, SCHEMA_VERSION + 1, "1", null])("rejects schema %p", (schema) => {
    expectError(edit([["schema"], schema]), ["schema"], "unsupported-schema");
  });

  test.each(["pages", "nodes", "relations", "tokens", "meta"])(
    "rejects %s when it is not a plain object",
    (key) => {
      for (const bad of [
        [],
        null,
        "x",
        new Map(),
        new Set(),
        new Date(0),
        new URL("https://x.y"),
      ]) {
        expectError(edit([[key], bad]), [key], "wrong-type");
      }
    },
  );
});

describe("validateDocument: IDs", () => {
  test.each(["1", "-a", "1-", "1-A", "1_a", "1-a-b", "1 -a", "1-é", "__proto__"])(
    "rejects the page ID %p",
    (id) => {
      const doc = edit([
        ["pages"],
        JSON.parse(JSON.stringify({ [id]: { name: "P", sortKey: "a0" } })),
      ]);
      expectError(doc, ["pages", id], "invalid-id");
    },
  );

  test("rejects an invalid node ID", () => {
    const doc = edit([
      ["nodes", "X1"],
      { type: "Frame", name: "F", tag: "div", styles: {}, hidden: false, locked: false },
    ]);
    expectError(doc, ["nodes", "X1"], "invalid-id");
  });

  test("rejects an invalid relation ID", () => {
    expectError(
      edit([["relations", "bad"], { parent: "1-a", sortKey: "a1" }]),
      ["relations", "bad"],
      "invalid-id",
    );
  });

  test("rejects an invalid parent ID", () => {
    expectError(
      edit([["relations", "2-a", "parent"], "page 1"]),
      ["relations", "2-a", "parent"],
      "invalid-id",
    );
  });

  test("rejects an ID that is both a page and a node", () => {
    expectError(
      edit([["pages", "2-a"], { name: "Page 2", sortKey: "a1" }]),
      ["nodes", "2-a"],
      "id-conflict",
    );
  });

  test("reports an ID conflict before the node's own errors", () => {
    const doc = edit(
      [["pages", "2-a"], { name: "Page 2", sortKey: "a1" }],
      [["nodes", "2-a", "name"], ""],
    );
    const result = validateDocument(doc);
    expect(result.ok ? [] : result.errors.map((e) => e.reason)).toEqual([
      "id-conflict",
      "invalid-name",
    ]);
  });
});

describe("validateDocument: pages", () => {
  test.each([
    ["", "empty"],
    ["a\u0000b", "U+0000"],
    ["a\nb", "LF"],
    ["a\u001fb", "U+001F"],
    ["a\u007fb", "U+007F"],
    [3, "a number"],
  ])("rejects the name %p (%s)", (name) => {
    expectError(edit([["pages", "1-a", "name"], name]), ["pages", "1-a", "name"], "invalid-name");
  });

  test.each(["", "a", "a00", "A" + "0".repeat(26), "!0", 1])("rejects the sort key %p", (key) => {
    expectError(
      edit([["pages", "1-a", "sortKey"], key]),
      ["pages", "1-a", "sortKey"],
      "invalid-sort-key",
    );
  });

  test("reports missing and unknown keys", () => {
    expect(validateDocument(edit([["pages", "1-a"], { name: "Page", extra: true }]))).toEqual({
      ok: false,
      errors: [
        { path: ["pages", "1-a", "sortKey"], reason: "missing-key", message: expect.any(String) },
        { path: ["pages", "1-a", "extra"], reason: "unknown-key", message: expect.any(String) },
      ],
    });
  });

  test("rejects a page that is not a plain object", () => {
    expectError(
      edit([
        ["pages", "1-a"],
        ["Page", "a0"],
      ]),
      ["pages", "1-a"],
      "wrong-type",
    );
  });
});

describe("validateDocument: nodes", () => {
  test("rejects a node that is not a plain object", () => {
    expectError(edit([["nodes", "2-a"], null]), ["nodes", "2-a"], "wrong-type");
  });

  test.each(["image", "svg", "frame", 1, null])("rejects the type %p", (type) => {
    expectError(
      edit([["nodes", "2-a", "type"], type]),
      ["nodes", "2-a", "type"],
      "invalid-node-type",
    );
  });

  test("reports only the type when a node of unknown type has text", () => {
    expectError(
      edit([["nodes", "3-a", "type"], "Icon"]),
      ["nodes", "3-a", "type"],
      "invalid-node-type",
    );
  });

  test("accepts a node with no name: none was given (#170)", () => {
    expectValid(edit([["nodes", "2-a", "name"], DELETE]));
  });

  test.each(["type", "tag", "styles", "hidden", "locked"])("reports a missing %s", (key) => {
    expectError(edit([["nodes", "2-a", key], DELETE]), ["nodes", "2-a", key], "missing-key");
  });

  test("requires text on a Text node", () => {
    expectError(edit([["nodes", "3-a", "text"], DELETE]), ["nodes", "3-a", "text"], "missing-key");
  });

  test("forbids text on a Frame node", () => {
    expectError(edit([["nodes", "2-a", "text"], "Hi"]), ["nodes", "2-a", "text"], "unknown-key");
  });

  test("rejects an HTML attribute as an unknown key", () => {
    expectError(
      edit([["nodes", "2-a", "href"], "https://example.com"]),
      ["nodes", "2-a", "href"],
      "unknown-key",
    );
  });

  test("rejects an invalid node name", () => {
    expectError(edit([["nodes", "2-a", "name"], "a\tb"]), ["nodes", "2-a", "name"], "invalid-name");
  });

  test.each(["img", "svg", "input", "DIV", "", 1])("rejects the tag %p", (tag) => {
    expectError(edit([["nodes", "2-a", "tag"], tag]), ["nodes", "2-a", "tag"], "invalid-tag");
  });

  test("rejects styles that are not a plain object", () => {
    expectError(
      edit([["nodes", "2-a", "styles"], ["width: 1px"]]),
      ["nodes", "2-a", "styles"],
      "wrong-type",
    );
  });

  test.each([[1], [null], [true], [["1px"]], [{}]])("rejects the style value %p", (value) => {
    expectError(
      edit([["nodes", "2-a", "styles", "width"], value]),
      ["nodes", "2-a", "styles", "width"],
      "wrong-type",
    );
  });

  test.each(["__proto__", "constructor", "prototype"])("rejects the style key %p", (key) => {
    const doc = edit([["nodes", "2-a", "styles"], JSON.parse(`{ "${key}": "x" }`)]);
    expectError(doc, ["nodes", "2-a", "styles", key], "forbidden-key");
  });

  test.each(["hidden", "locked"])("rejects a %s that is not a boolean", (key) => {
    expectError(edit([["nodes", "2-a", key], "false"]), ["nodes", "2-a", key], "wrong-type");
  });

  test("rejects a text that is not a string", () => {
    expectError(edit([["nodes", "3-a", "text"], 1]), ["nodes", "3-a", "text"], "wrong-type");
  });

  test.each([
    [" Hello", "h1"],
    ["Hello ", "button"],
    ["a  b", "span"],
    ["a \nb", "label"],
    ["a\r\nb", "label"],
    ["a\u0000b", "p"],
  ])("rejects the unnormalized text %p in %s", (text, tag) => {
    expectError(
      edit([["nodes", "3-a", "tag"], tag], [["nodes", "3-a", "text"], text]),
      ["nodes", "3-a", "text"],
      "text-not-normalized",
    );
  });
});

describe("validateDocument: relations", () => {
  test.each([[1], [null], [["1-a"]]])("rejects the parent %p", (parent) => {
    expectError(
      edit([["relations", "2-a", "parent"], parent]),
      ["relations", "2-a", "parent"],
      "wrong-type",
    );
  });

  test("rejects an invalid sort key", () => {
    expectError(
      edit([["relations", "3-a", "sortKey"], "a0V0"]),
      ["relations", "3-a", "sortKey"],
      "invalid-sort-key",
    );
  });

  test("reports missing and unknown keys", () => {
    expectError(
      edit([["relations", "2-a", "parent"], DELETE]),
      ["relations", "2-a", "parent"],
      "missing-key",
    );
    expectError(
      edit([["relations", "2-a", "index"], 0]),
      ["relations", "2-a", "index"],
      "unknown-key",
    );
  });

  test("rejects a relation that is not a plain object", () => {
    expectError(edit([["relations", "2-a"], "1-a"]), ["relations", "2-a"], "wrong-type");
  });

  test.each([[Number.NaN], [Number.POSITIVE_INFINITY], ["1"], [null], [1_000_001], [-1_000_001]])(
    "rejects the artboard coordinate %p",
    (x) => {
      expectError(
        edit([["relations", "2-a", "position", "x"], x]),
        ["relations", "2-a", "position", "x"],
        "invalid-position",
      );
    },
  );

  test("rejects a position that is not `{ x, y }`", () => {
    expectError(
      edit([
        ["relations", "2-a", "position"],
        [0, 0],
      ]),
      ["relations", "2-a", "position"],
      "wrong-type",
    );
    expectError(
      edit([["relations", "2-a", "position", "y"], DELETE]),
      ["relations", "2-a", "position", "y"],
      "missing-key",
    );
    expectError(
      edit([["relations", "2-a", "position", "z"], 0]),
      ["relations", "2-a", "position", "z"],
      "unknown-key",
    );
  });

  test("an artboard has a position, and no other node has one", () => {
    expectError(
      edit([["relations", "2-a", "position"], DELETE]),
      ["relations", "2-a"],
      "missing-position",
    );
    expectError(
      edit([["relations", "3-a", "position"], { x: 0, y: 0 }]),
      ["relations", "3-a", "position"],
      "unexpected-position",
    );
  });
});

/** A document whose tokens point each to the one before, `length` deep, the first holding `end`. */
function chain(end: string, length = 3000): Dict {
  const changes: [string[], unknown][] = [[item("--t0"), token("color", end)]];
  for (let i = 1; i < length; i++) {
    changes.push([item(`--t${i}`), token("color", `var(--t${i - 1})`)]);
  }
  return edit(...changes);
}

/** How many times checking `doc` reads the values of its tokens: each step along an alias does. */
function readsOf(doc: Dict): number {
  let reads = 0;
  const tokens = doc.tokens as { items: Record<string, Dict> };
  // On the values, not on the list of tokens: the check copies the list, and walks its copy.
  const items = Object.fromEntries(
    Object.entries(tokens.items).map(([name, each]) => {
      const values = new Proxy(each.values as Dict, {
        get(target, mode, self) {
          reads += 1;
          return Reflect.get(target, mode, self) as unknown;
        },
      });
      return [name, { ...each, values }];
    }),
  );
  validateDocument({ ...doc, tokens: { ...tokens, items } });
  return reads;
}

const both = (light: string, dark: string) => ({ light, dark });

describe("validateDocument: tokens and meta", () => {
  test.each([
    [[]],
    [["default", "default"]],
    ["default"],
    [[1]],
    [[""]],
    [[" dark"]],
    [["__proto__"]],
    [["a\nb"]],
    [["x".repeat(65)]],
    [{ 0: "default", length: 1 }],
  ])("rejects the modes %p", (modes) => {
    expectError(edit([["tokens", "modes"], modes]), ["tokens", "modes"], "invalid-modes");
  });

  test("accepts several modes, any of them first, each token with a value in each", () => {
    expectValid(edit([["tokens", "modes"], ["light"]]));
    expectValid(
      edit(
        [
          ["tokens", "modes"],
          ["Dark", "light", "Brand B"],
        ],
        [item("--c"), { type: "color", values: { Dark: "#000", light: "#fff", "Brand B": "red" } }],
      ),
    );
  });

  test("rejects a token without a value in a mode, or with one in no mode: no fallback", () => {
    const path = [...item("--c"), "values"];
    expectError(
      edit(
        [
          ["tokens", "modes"],
          ["default", "dark"],
        ],
        [item("--c"), token("color", "red")],
      ),
      [...path, "dark"],
      "missing-key",
    );
  });

  test("accepts aliases of tokens of the same type, in any mode, in any written form", () => {
    expectValid(
      edit(
        [
          ["tokens", "modes"],
          ["light", "dark"],
        ],
        [item("--white"), { type: "color", values: { light: "#fff", dark: "#fff" } }],
        [item("--black"), { type: "color", values: { light: "#000", dark: "#000" } }],
        [
          item("--bg"),
          { type: "color", values: { light: "var(--white)", dark: "VAR( --black )" } },
        ],
        [item("--surface"), { type: "color", values: { light: "var(--bg)", dark: "var(--bg)" } }],
        [["nodes", "2-a", "styles", "background-color"], "var(--surface)"],
      ),
    );
  });

  test("rejects an alias of no token, of another type, or in a loop, naming the mode", () => {
    const modes: [string[], unknown] = [
      ["tokens", "modes"],
      ["light", "dark"],
    ];
    const color = (light: string, dark: string) => ({ type: "color", values: both(light, dark) });
    expectError(
      edit(modes, [item("--a"), color("red", "var(--nope)")]),
      [...item("--a"), "values", "dark"],
      "unknown-token",
    );
    expectError(
      edit(
        modes,
        [item("--a"), color("red", "var(--space)")],
        [item("--space"), { type: "dimension", values: both("1px", "2px") }],
      ),
      [...item("--a"), "values", "dark"],
      "token-mismatch",
    );
    expectError(
      edit(modes, [item("--a"), color("red", "var(--a)")]),
      [...item("--a"), "values", "dark"],
      "token-mismatch",
    );
    const loop = edit(
      modes,
      [item("--a"), color("red", "var(--b)")],
      [item("--b"), color("blue", "var(--c)")],
      [item("--c"), color("green", "var(--a)")],
      [item("--d"), color("green", "var(--a)")],
    );
    const result = validateDocument(loop);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // Each token of the loop, in the mode where it loops; not `--d`, which only leads into it.
    expect(result.errors.map(({ path, reason }) => [path.join("/"), reason])).toEqual([
      ["tokens/items/--a/values/dark", "alias-cycle"],
      ["tokens/items/--b/values/dark", "alias-cycle"],
      ["tokens/items/--c/values/dark", "alias-cycle"],
    ]);
    expect(result.errors[0]?.message).toBe(
      "In mode `dark`, aliases go round in a loop: `--a` → `--b` → `--c` → `--a`.",
    );
  });

  test("a long chain of aliases is checked in time that grows with its length, not faster", () => {
    // Ending on a value, then on a missing token: every token broken, only the first reported.
    expect(validateDocument(chain("#fff")).ok).toBe(true);
    const broken = validateDocument(chain("var(--nope)"));
    expect(broken.ok ? [] : broken.errors.map(({ path }) => path.join("/"))).toEqual([
      "tokens/items/--t0/values/default",
    ]);
    // Counted, not timed: past the processor's cache each token costs more, which a busy machine took for growth.
    for (const end of ["#fff", "var(--nope)"]) {
      expect(readsOf(chain(end, 800)) / readsOf(chain(end, 100))).toBeCloseTo(8, 0);
    }
  });

  test("a style through a broken alias is not reported again: the alias is", () => {
    const result = validateDocument(
      edit(
        [item("--a"), token("color", "var(--nope)")],
        [item("--b"), token("color", "var(--a)")],
        [["nodes", "2-a", "styles", "color"], "var(--b)"],
      ),
    );
    expect(result.ok ? [] : result.errors.map(({ path }) => path.join("/"))).toEqual([
      "tokens/items/--a/values/default",
    ]);
  });

  test("rejects a style valid in one mode and not in another, naming the mode", () => {
    const doc = edit(
      [
        ["tokens", "modes"],
        ["compact", "wide"],
      ],
      [item("--w"), { type: "dimension", values: { compact: "1px", wide: "50%" } }],
      [["nodes", "2-a", "styles", "border-top-width"], "var(--w)"],
    );
    const result = validateDocument(doc);
    expect(result).toMatchObject({
      ok: false,
      errors: [
        {
          path: ["nodes", "2-a", "styles", "border-top-width"],
          reason: "token-mismatch",
          message: expect.stringContaining("in mode `wide`"),
        },
      ],
    });
  });

  test("accepts a token of each type", () => {
    expectValid(
      edit(
        [item("--color-primary"), token("color", "#3366FF")],
        [item("--space_2"), token("dimension", "8px")],
        [item("--Ratio"), token("number", "1.5")],
        [item("--font"), token("fontFamily", "Inter, sans-serif")],
        [item("--weight"), token("fontWeight", "bold")],
        [item("--shadow"), token("shadow", "0 1px 2px #000")],
      ),
    );
  });

  test.each(["primary", "-x", "--", "--a b", "--é", "--a.b"])(
    "rejects the token name %p",
    (name) => {
      expectError(edit([item(name), token("color", "red")]), item(name), "invalid-token-name");
    },
  );

  test("rejects a values key that is no mode, and a missing mode", () => {
    const path = [...item("--c"), "values"];
    expectError(
      edit([item("--c"), { type: "color", values: { default: "red", dark: "#000" } }]),
      [...path, "dark"],
      "unknown-key",
    );
    expectError(
      edit([item("--c"), { type: "color", values: {} }]),
      [...path, "default"],
      "missing-key",
    );
    expectError(edit([item("--c"), { type: "color", values: [] }]), path, "wrong-type");
  });

  test("rejects a token with a missing, unknown or invalid key", () => {
    expectError(edit([item("--c"), { type: "color" }]), [...item("--c"), "values"], "missing-key");
    expectError(
      edit([item("--c"), { ...token("color", "red"), value: "red" }]),
      [...item("--c"), "value"],
      "unknown-key",
    );
    expectError(
      edit([item("--c"), token("colour", "red")]),
      [...item("--c"), "type"],
      "invalid-token-type",
    );
    expectError(
      edit([item("--c"), token("color", 1)]),
      [...item("--c"), "values", "default"],
      "wrong-type",
    );
    expectError(edit([item("--c"), "red"]), item("--c"), "wrong-type");
  });

  test.each([
    ["color", "10px"],
    ["dimension", "1pt"],
    ["number", "1px"],
    ["fontFamily", "10px"],
    ["fontWeight", "heavy"],
    ["shadow", "red"],
  ])("rejects an invalid %s literal", (type, value) => {
    expectError(
      edit([item("--t"), token(type, value)]),
      [...item("--t"), "values", "default"],
      "invalid-token-value",
    );
  });

  test("rejects a `var()` that is not the whole value", () => {
    expectError(
      edit([item("--a"), token("color", "red")], [item("--b"), token("color", "var(--a, red)")]),
      [...item("--b"), "values", "default"],
      "invalid-token-value",
    );
  });

  test("rejects items that are not a plain object", () => {
    expectError(edit([["tokens", "items"], []]), ["tokens", "items"], "wrong-type");
  });

  test("reports missing and unknown keys in tokens", () => {
    expectError(edit([["tokens", "items"], DELETE]), ["tokens", "items"], "missing-key");
    expectError(edit([["tokens", "modes"], DELETE]), ["tokens", "modes"], "missing-key");
    expectError(edit([["tokens", "aliases"], {}]), ["tokens", "aliases"], "unknown-key");
  });

  test("accepts notes in meta as `setNotes` stores them, and no others", () => {
    expectValid(edit([["meta", "notes"], "Calm.\n\tNo gradients. \n"]));
    expectValid(edit([["meta", "notes"], "x".repeat(8_000)]));
    const refused = [
      "",
      " \n",
      "a\r\nb",
      "a\u0000",
      "a\u007f",
      "a\u0085",
      "x".repeat(8_001),
      1,
      null,
    ];
    for (const notes of refused) {
      expectError(edit([["meta", "notes"], notes]), ["meta", "notes"], "invalid-notes");
    }
  });

  test("rejects any other key in meta", () => {
    expectError(edit([["meta", "author"], "me"]), ["meta", "author"], "unknown-key");
  });
});

describe("validateDocument: node styles", () => {
  test("accepts valid literals and token references", () => {
    expectValid(
      edit(
        [style("color"), "RED"],
        [style("font-family"), "Inter, 'Helvetica Neue'"],
        [style("background-color"), "var(--t)"],
        withToken("color", "#000"),
      ),
    );
  });

  test.each([
    ["cursor", "pointer", "unsupported-property"],
    ["padding", "8px", "unsupported-property"],
    ["--x", "1", "unsupported-property"],
    ["width", "10px 2px", "invalid-value"],
    ["display", "contents", "unsupported-value"],
    ["width", "1pt", "unsupported-unit"],
    ["color", "lab(50% 0 0)", "unsupported-function"],
    ["color", "var(--missing)", "unknown-token"],
    ["color", "var(--t, red)", "var-fallback-not-supported"],
    ["border-top-color", "solid var(--t)", "unknown-token"],
  ])("rejects %s: %s (%s)", (property, value, reason) => {
    expectError(edit([style(property), value]), style(property), reason as DocumentErrorReason);
  });

  test("accepts a token inside a value, and names it when what it leaves is not valid", () => {
    const doc = edit([style("width"), "calc(var(--t) * 2)"], withToken("dimension", "8px"));
    expect(validateDocument(doc).ok).toBe(true);
    expectError(
      edit([style("width"), "calc(var(--t) * 2)"], withToken("color", "red")),
      style("width"),
      "token-mismatch",
    );
  });

  test("rejects a reference to a token the property does not accept", () => {
    expectError(
      edit([style("width"), "var(--t)"], withToken("color", "red")),
      style("width"),
      "token-mismatch",
    );
  });

  test("reports an invalid token once, not every style that refers to it", () => {
    expectError(
      edit([style("color"), "var(--t)"], withToken("color", "10px")),
      ["tokens", "items", "--t", "values", "default"],
      "invalid-token-value",
    );
  });

  test("rejects a style or token value left open", () => {
    for (const value of ["rgb(0,0,0", "red /* x", "var(--t"]) {
      expectError(
        edit([style("color"), value], withToken("color", "red")),
        style("color"),
        "invalid-value",
      );
    }
    expectError(
      edit(withToken("color", "rgb(0,0,0")),
      ["tokens", "items", "--t", "values", "default"],
      "invalid-token-value",
    );
  });

  test("does not require the canonical form", () => {
    expectValid(edit([style("width"), "10PX"], [style("color"), "#FFF"]));
  });
});

describe("validateDocument: hostile input", () => {
  test.each(
    [null, undefined, 0, 42, NaN, "", "{}", true, [], [validDocument()], () => {}].map((input) => [
      input,
    ]),
  )("rejects %p without throwing", (input) => {
    expectError(input, [], "wrong-type");
  });

  test("rejects an own __proto__ key from JSON.parse", () => {
    const parsed: unknown = JSON.parse('{"__proto__":{}}');
    expect(validateDocument(parsed)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        { path: ["__proto__"], reason: "unknown-key", message: expect.any(String) },
      ]),
    });
    expectError({ ...validDocument(), ...(parsed as Dict) }, ["__proto__"], "unknown-key");
  });

  test("reports every error of a deeply wrong object, in document order", () => {
    const result = validateDocument({
      schema: "1",
      pages: { "1-a": null, X: { name: "", sortKey: "" } },
      nodes: {
        "2-a": {
          type: "Text",
          name: 1,
          tag: "img",
          styles: { a: 1 },
          hidden: 0,
          locked: null,
          text: [],
        },
      },
      relations: [],
      tokens: { modes: "default", items: null },
      comments: {
        "4-a": {
          node: "Title",
          text: " padded ",
          author: { kind: "robot" },
          time: "yesterday",
          resolved: "no",
          replies: {
            "5-a": { text: "", author: { kind: "agent" }, time: "2026-02-30T00:00:00.000Z" },
          },
        },
      },
      meta: { a: 1 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => [e.path.join("."), e.reason])).toEqual([
        ["schema", "unsupported-schema"],
        ["pages.1-a", "wrong-type"],
        ["pages.X", "invalid-id"],
        ["pages.X.name", "invalid-name"],
        ["pages.X.sortKey", "invalid-sort-key"],
        ["nodes.2-a.name", "invalid-name"],
        ["nodes.2-a.tag", "invalid-tag"],
        ["nodes.2-a.styles.a", "wrong-type"],
        ["nodes.2-a.hidden", "wrong-type"],
        ["nodes.2-a.locked", "wrong-type"],
        ["nodes.2-a.text", "wrong-type"],
        ["relations", "wrong-type"],
        ["tokens.modes", "invalid-modes"],
        ["tokens.items", "wrong-type"],
        ["comments.4-a.node", "invalid-id"],
        ["comments.4-a.text", "invalid-comment-text"],
        ["comments.4-a.time", "invalid-time"],
        ["comments.4-a.author", "invalid-author"],
        ["comments.4-a.resolved", "wrong-type"],
        ["comments.4-a.replies.5-a.text", "invalid-comment-text"],
        ["comments.4-a.replies.5-a.time", "invalid-time"],
        ["comments.4-a.replies.5-a.author", "invalid-author"],
        ["meta.a", "unknown-key"],
      ]);
    }
  });

  test("reports a throwing getter or proxy instead of throwing", () => {
    const withGetter = validDocument();
    Object.defineProperty(withGetter.nodes, "4-a", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expectError(withGetter, [], "unreadable");

    const proxy = new Proxy(validDocument(), {
      getPrototypeOf() {
        throw new Error("boom");
      },
    });
    expectError(proxy, [], "unreadable");
  });

  test("rejects an object reachable by two paths, as JSON cannot express it", () => {
    const shared = { width: "1px" };
    const doc = edit([["nodes", "2-a", "styles"], shared], [["nodes", "3-a", "styles"], shared]);
    expectError(doc, ["nodes", "3-a", "styles"], "shared-object");

    const empty = {};
    const doc2 = edit([["tokens", "items"], empty], [["meta"], empty]);
    expectError(doc2, ["meta"], "shared-object");

    const page = { name: "Page", sortKey: "a0" };
    const doc3 = edit([["pages"], { "1-a": page, "4-a": page }]);
    expectError(doc3, ["pages", "4-a"], "shared-object");
  });

  test("handles a long text", () => {
    expectValid(edit([["nodes", "3-a", "text"], "a ".repeat(500_000) + "a"]));
  });
});
