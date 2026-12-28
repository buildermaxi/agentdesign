import { describe, expect, test } from "bun:test";
import {
  computeCommand,
  createDocument,
  createIdGenerator,
  createSession,
  type Document,
  executeCommand,
  MAX_BATCH_ENTRIES,
  type NodeId,
  serializeDocument,
} from "../src/index.ts";
import { chance, generate, int, pickCommand } from "../src/testing.ts";
import { cloneDocument, growthRatio, seededRandom, workspace } from "./helpers.ts";

type Diagnostics = { diagnostics: { reason: string; property: string; update?: number }[] };

function setup() {
  const w = workspace();
  const page = w.page();
  const card = w.frame(page);
  const title = w.text(card, "Title");
  const body = w.text(card, "Body");
  return { w, page, card, title, body };
}

const stylesOf = (doc: Document, id: NodeId) => doc.nodes[id]?.styles;
const textOf = (doc: Document, id: NodeId) => {
  const node = doc.nodes[id];
  return node?.type === "Text" ? { text: node.text, ranges: node.ranges } : undefined;
};

describe("setStyles: updates", () => {
  test("gives each group of nodes its own declarations, in either form", () => {
    const { w, card, title, body } = setup();
    const { output } = w.ok<Diagnostics>("setStyles", {
      updates: [
        { nodeIds: [card], style: "border: 1px solid #ff0000" },
        { nodeIds: [title, body], declarations: [{ property: "font-size", value: "14px" }] },
        { nodeIds: [body], style: "color: #111111" },
      ],
    });
    expect(output).toEqual({ diagnostics: [] });
    expect(stylesOf(w.doc, card)?.["border-top-color"]).toBe("#ff0000");
    expect(stylesOf(w.doc, title)).toEqual({ "font-size": "14px" });
    expect(stylesOf(w.doc, body)).toEqual({ "font-size": "14px", color: "#111111" });
  });

  test("an invalid declaration is reported with its update's index, the rest applies", () => {
    const { w, card, title } = setup();
    const { output } = w.ok<Diagnostics>("setStyles", {
      updates: [
        { nodeIds: [card], style: "padding: 8px" },
        { nodeIds: [title], style: "float: left; color: #111111" },
        { nodeIds: [card], declarations: [{ property: "width", value: "10vw" }] },
      ],
    });
    expect(output.diagnostics).toMatchObject([
      { update: 1, property: "float", reason: "unsupported-property" },
      { update: 2, property: "width", reason: "unsupported-unit" },
    ]);
    expect(stylesOf(w.doc, title)).toEqual({ color: "#111111" });
    expect(stylesOf(w.doc, card)?.["padding-left"]).toBe("8px");
  });

  test("the single form names no update", () => {
    const { w, card } = setup();
    const { output } = w.ok<Diagnostics>("setStyles", { nodeIds: [card], style: "float: left" });
    expect(output.diagnostics[0]).not.toHaveProperty("update");
  });

  test("an update goes over what the ones before it set, and only the difference is patched", () => {
    const { w, card } = setup();
    w.ok("setStyles", { nodeIds: [card], style: "color: #111111" });
    const { patches } = w.ok("setStyles", {
      updates: [
        { nodeIds: [card], style: "color: #222222; width: 10px" },
        { nodeIds: [card], declarations: [{ property: "width", value: null }] },
        { nodeIds: [card], style: "color: #333333" },
      ],
    });
    expect(patches).toEqual([
      { op: "update", path: ["nodes", card, "styles", "color"], value: "#333333" },
    ]);
    const back = w.ok("setStyles", {
      updates: [
        { nodeIds: [card], style: "color: #444444" },
        { nodeIds: [card], style: "color: #333333" },
      ],
    });
    expect(back.patches).toEqual([]);
  });

  test("a text whose white-space goes is collapsed, even set by an update before", () => {
    const { w, card } = setup();
    const text = w.text(card, "a");
    w.ok("setStyles", { nodeIds: [text], style: "white-space: pre-wrap" });
    w.ok("setText", { nodeId: text, text: "a  b" });
    w.ok("setStyles", {
      updates: [
        { nodeIds: [text], style: "color: #111111" },
        { nodeIds: [text], declarations: [{ property: "white-space", value: null }] },
      ],
    });
    expect(textOf(w.doc, text)?.text).toBe("a b");
  });

  test("unknown nodes refuse them all, each named with its updates (#198)", () => {
    const { w, card } = setup();
    const updates = [
      { nodeIds: [card], style: "color: #111111" },
      { nodeIds: [card, "nope"], style: "color: #222222" },
      { nodeIds: ["nada", "nope", "nope"], style: "color: #222222" },
    ];
    const message = "`nope` (`updates[1]`, `updates[2]`), `nada` (`updates[2]`) are not nodes.";
    w.rejected("setStyles", { updates }, "rejected", message);
  });

  test("atomic: one refused declaration refuses every update, and names its own", () => {
    const { w, card, title } = setup();
    const updates = [
      { nodeIds: [card], style: "color: #111111" },
      { nodeIds: [title], style: "float: left" },
    ];
    w.rejected(
      "setStyles",
      { updates, atomic: true },
      "rejected",
      "Nothing was changed: `updates[1]`:",
    );
    w.ok("setStyles", { updates: updates.slice(0, 1), atomic: true });
  });

  test("malformed", () => {
    const { w, card } = setup();
    const good = { nodeIds: [card], style: "color: red" };
    const bad: [unknown, string][] = [
      [{ updates: [] }, "`updates` must not be empty."],
      [{ updates: good }, "`updates` must be an array."],
      [{ updates: [good], nodeIds: [card] }, "Unknown key `nodeIds`."],
      [{ updates: [good, { nodeIds: [card] }] }, "`updates[1]`: Give `declarations`"],
      [{ updates: [{ ...good, atomic: true }] }, "`updates[0]`: Unknown key `atomic`."],
      [{ updates: [{ ...good, nodeIds: [] }] }, "`updates[0]`: `nodeIds` must not be empty."],
      // oxlint-disable-next-line no-sparse-arrays -- a hole is what is tested
      [{ updates: [good, , good] }, "`updates[1]`: The input must be an object."],
      [
        { updates: Array.from({ length: MAX_BATCH_ENTRIES + 1 }, () => good) },
        `\`updates\` has ${MAX_BATCH_ENTRIES + 1} entries: give at most ${MAX_BATCH_ENTRIES}`,
      ],
    ];
    for (const [input, message] of bad) w.rejected("setStyles", input, "invalid-input", message);
    w.ok("setStyles", { updates: Array.from({ length: MAX_BATCH_ENTRIES }, () => good) });
  });
});

describe("setNodeProps: updates", () => {
  test("gives each node its own name and flags", () => {
    const { w, card, title, body } = setup();
    const { patches } = w.ok("setNodeProps", {
      updates: [
        { nodeId: card, name: "Card" },
        { nodeId: title, name: "Title", locked: true },
        { nodeId: body, hidden: true },
        { nodeId: card, name: "Hero" },
      ],
    });
    expect(w.doc.nodes[card]?.name).toBe("Hero");
    expect(w.doc.nodes[title]).toMatchObject({ name: "Title", locked: true, hidden: false });
    expect(w.doc.nodes[body]).toMatchObject({ hidden: true });
    expect(w.doc.nodes[body]?.name).toBeUndefined();
    expect(patches).toHaveLength(4);
  });

  test("refused whole", () => {
    const { w, card } = setup();
    const good = { nodeId: card, name: "Card" };
    w.rejected(
      "setNodeProps",
      { updates: [good, { nodeId: "nope", name: "X" }] },
      "rejected",
      "`nope` (`updates[1]`) is not a node.",
    );
    for (const [entry, message] of [
      [{ nodeId: card }, "`updates[1]`: Give at least one"],
      [{ nodeId: card, name: "" }, "`updates[1]`: `name` must be"],
      [{ nodeIds: [card], name: "X" }, "`updates[1]`: Unknown key `nodeIds`."],
      [{ name: "X" }, "`updates[1]`: `nodeId` is missing."],
    ] as const) {
      w.rejected("setNodeProps", { updates: [good, entry] }, "invalid-input", message);
    }
  });
});

describe("setText: updates", () => {
  test("gives each text its own, as `text` or `html`, the ranges carried as alone", () => {
    const { w, title, body } = setup();
    w.ok("setText", { nodeId: title, html: "Hello <b>world</b>" });
    const { output } = w.ok<Diagnostics>("setText", {
      updates: [
        { nodeId: title, text: "Hullo world" },
        { nodeId: body, html: 'Now <b>bold</b><i onclick="x()">!</i>' },
        { nodeId: title, text: "Hullo world!" },
      ],
    });
    expect(textOf(w.doc, title)).toMatchObject({ text: "Hullo world!", ranges: [{ start: 6 }] });
    expect(textOf(w.doc, body)?.text).toBe("Now bold!");
    expect(output.diagnostics).toMatchObject([{ update: 1, reason: "unsupported-attribute" }]);
  });

  test("with `text` only there is nothing to say: no diagnostics, as alone", () => {
    const { w, title, body } = setup();
    const updates = [title, body].map((nodeId) => ({ nodeId, text: "x" }));
    expect(w.ok("setText", { updates }).output).toEqual({});
  });

  test("refused whole: an unknown node, a Frame, a block, a malformed entry", () => {
    const { w, card, title } = setup();
    const good = { nodeId: title, text: "x" };
    for (const [entry, reason, message] of [
      [{ nodeId: "nope", text: "x" }, "rejected", "`nope` (`updates[1]`) is not a node."],
      [{ nodeId: card, text: "x" }, "rejected", `\`updates[1]\`: \`${card}\` is a Frame`],
      [{ nodeId: title, html: "<div>x</div>" }, "rejected", "`updates[1]`: "],
      [{ nodeId: title }, "invalid-input", "`updates[1]`: `text` must be a string"],
      [{ nodeId: title, text: "x", html: "x" }, "invalid-input", "`updates[1]`: Give either"],
    ] as const) {
      w.rejected("setText", { updates: [good, entry] }, reason, message);
    }
  });
});

const color = (name: string, value: string, mode?: string) => ({
  name,
  type: "color",
  value,
  ...(mode === undefined ? {} : { mode }),
});
const colors = (count: number, value: string) =>
  Array.from({ length: count }, (_, i) => color(`--t${i}`, value));
const dimension = (name: string, value: string) => ({ name, type: "dimension", value });

describe("setTokens", () => {
  test("creates a palette, aliases to a token further down included, with its modes", () => {
    const { w } = setup();
    w.ok("addMode", { name: "dark" });
    const { output } = w.ok("setTokens", {
      tokens: [
        color("--surface", "var(--white)"),
        color("--white", "#FFF"),
        color("--surface", "#111111", "dark"),
        { name: "--gap", type: "dimension", value: "8px" },
      ],
    });
    expect(output).toEqual({});
    const { items } = w.doc.tokens;
    expect(Object.keys(items)).toEqual(["--surface", "--white", "--gap"]);
    expect(items["--surface"]?.values).toEqual({ default: "var(--white)", dark: "#111111" });
    expect(items["--white"]?.values).toEqual({ default: "#fff", dark: "#fff" });
  });

  test("changes only the values that differ", () => {
    const { w } = setup();
    w.ok("setTokens", { tokens: [color("--a", "red"), color("--b", "blue")] });
    const { patches } = w.ok("setTokens", {
      tokens: [color("--a", "red"), color("--b", "green"), color("--b", "lime")],
    });
    expect(patches).toEqual([
      { op: "update", path: ["tokens", "items", "--b", "values", "default"], value: "lime" },
    ]);
  });

  test("a swap of aliases is judged as it ends, not step by step", () => {
    const { w } = setup();
    w.ok("setTokens", { tokens: [color("--a", "var(--b)"), color("--b", "red")] });
    w.ok("setTokens", { tokens: [color("--b", "var(--a)"), color("--a", "blue")] });
    expect(w.doc.tokens.items["--b"]?.values).toEqual({ default: "var(--a)" });
  });

  test("all or nothing, naming the first bad entry", () => {
    const { w, card } = setup();
    w.ok("setToken", { name: "--space", type: "dimension", value: "8px" });
    w.ok("setStyles", { nodeIds: [card], style: "padding-left: var(--space)" });
    const good = color("--ok", "red");
    for (const [tokens, reason, message] of [
      [[good, color("bad", "red")], "invalid-input", "`tokens[1]`: `name` must be a token name"],
      [[good, color("--x", "8px")], "invalid-input", "`tokens[1]`: `8px`"],
      [[], "invalid-input", "`tokens` must not be empty."],
      [[good, color("--x", "var(--no)")], "rejected", "`tokens[1]`: `--x` points to `--no`"],
      [[good, color("--space", "red")], "rejected", "`tokens[1]`: `--space` is a dimension token"],
      [
        [good, { ...good, type: "number", value: "1" }],
        "rejected",
        "`tokens[1]`: `--ok` is a color",
      ],
      [[good, color("--x", "red", "dark")], "rejected", "`tokens[1]`: There is no mode `dark`"],
      [[color("--x", "var(--y)"), color("--y", "var(--x)")], "rejected", "`tokens[0]`: In mode"],
      [
        [good, dimension("--space", "-4px")],
        "rejected",
        "`tokens[1]`: `--space: -4px` is not valid for",
      ],
    ] as const) {
      w.rejected("setTokens", { tokens }, reason, message);
    }
  });

  test("a style of several tokens blames the entry that breaks it", () => {
    const { w, card } = setup();
    w.ok("setTokens", { tokens: [dimension("--a", "1px"), dimension("--b", "2px")] });
    w.ok("addMode", { name: "dark" });
    w.ok("setStyles", { nodeIds: [card], style: "border-radius: var(--a) var(--b)" });
    w.ok("setStyles", { nodeIds: [card], style: "box-shadow: 0 0 var(--a) var(--b) #000000" });
    w.rejected(
      "setTokens",
      {
        tokens: [
          dimension("--b", "3px"),
          dimension("--a", "4px"),
          { ...dimension("--a", "-1px"), mode: "dark" },
        ],
      },
      "rejected",
      "`tokens[2]`: `--a: -1px` in mode `dark` is not valid",
    );
    // Written over by a later entry, which is the one to blame.
    w.rejected(
      "setTokens",
      { tokens: [dimension("--a", "-2px"), dimension("--a", "-1px")] },
      "rejected",
      "`tokens[1]`: `--a: -1px`",
    );
  });

  test("a mode written over by a later entry is that entry's alone", () => {
    const { w, card } = setup();
    w.ok("addMode", { name: "dark" });
    w.rejected(
      "setTokens",
      { tokens: [color("--ink", "#000000"), color("--ink", "var(--missing)", "dark")] },
      "rejected",
      "`tokens[1]`: `--ink` points to `--missing`",
    );
    // The alias of an entry written over counts for nothing, whatever else the call changes.
    w.ok("setToken", color("--a", "red"));
    const over = [color("--a", "var(--missing)"), color("--a", "red")];
    w.ok("setTokens", { tokens: over });
    w.ok("setTokens", { tokens: [...over, color("--b", "red")] });
    expect(w.doc.tokens.items["--a"]?.values).toEqual({ default: "red", dark: "red" });
    // Nor does its value for the styles, in the mode it lost.
    w.ok("setToken", dimension("--space", "8px"));
    w.ok("setStyles", { nodeIds: [card], style: "padding-left: var(--space)" });
    w.rejected(
      "setTokens",
      {
        tokens: [
          dimension("--space", "-4px"),
          dimension("--space", "4px"),
          dimension("--new", "-4px"),
          { ...dimension("--space", "-4px"), mode: "dark" },
        ],
      },
      "rejected",
      "`tokens[3]`: `--space: -4px` in mode `dark`",
    );
  });

  test("an alias that cannot be is blamed on its entry, not on one that leads to it", () => {
    const { w } = setup();
    w.rejected(
      "setTokens",
      { tokens: [color("--a", "var(--b)"), color("--b", "var(--missing)")] },
      "rejected",
      "`tokens[1]`: `--b` points to `--missing`",
    );
    // A loop, on an entry in it.
    w.rejected(
      "setTokens",
      { tokens: [color("--a", "var(--b)"), color("--b", "var(--c)"), color("--c", "var(--b)")] },
      "rejected",
      "`tokens[1]`: In mode `default`, aliases go round in a loop: `--b` → `--c` → `--b`",
    );
  });

  test("many tokens over the many styles that use them: the document is read once", () => {
    const documents = new Map<number, Document>();
    const context = { ids: createIdGenerator("g") };
    for (const size of [25, 200]) {
      const doc = createDocument();
      executeCommand(doc, "setTokens", { tokens: colors(size, "#000000") }, context);
      for (let i = 0; i < size * 200; i++) {
        const styles = { color: `var(--t${i % size})` };
        const base = { name: "Text", tag: "p", hidden: false, locked: false } as const;
        doc.nodes[`${i}-n`] = { type: "Text", ...base, styles, text: "x" };
      }
      documents.set(size, doc);
    }
    const run = (size: number) => {
      const doc = documents.get(size) as Document;
      const set = computeCommand(doc, "setTokens", { tokens: colors(size, "#ffffff") }, context);
      expect(set.ok).toBe(true);
    };
    // 8 times the tokens and the styles: read once per token, the styles would take 64 times more.
    expect(growthRatio(run, 25, 200)).toBeLessThan(24);
  }, 60_000);
});

describe("a batch", () => {
  test("is one history entry, undone at once", () => {
    const author = { kind: "agent", id: "a" } as const;
    const session = createSession({ document: createDocument(), sessionSuffix: "s" });
    let time = 0;
    const run = (name: string, input: unknown) => {
      const result = session.execute(name, input, { author, time: (time += 1000) });
      if (!result.ok) throw new Error(result.message);
      return result.output as { pageId: string; nodeIds: string[] };
    };
    const { pageId } = run("createPage", { name: "P" });
    const { nodeIds } = run("insertHtml", { parent: pageId, html: "<p>a</p><p>b</p><p>c</p>" });
    const start = serializeDocument(session.document);
    const batches: [string, unknown][] = [
      ["setStyles", { updates: nodeIds.map((id, i) => ({ nodeIds: [id], style: `top: ${i}px` })) }],
      ["setNodeProps", { updates: nodeIds.map((nodeId, i) => ({ nodeId, name: `N${i}` })) }],
      ["setText", { updates: nodeIds.map((nodeId, i) => ({ nodeId, text: `t${i}` })) }],
      [
        "setTokens",
        { tokens: [1, 2, 3].map((i) => ({ name: `--t${i}`, type: "number", value: `${i}` })) },
      ],
    ];
    for (const [name, input] of batches) {
      run(name, input);
      expect(serializeDocument(session.document)).not.toBe(start);
      expect(session.undo().ok).toBe(true);
      expect(serializeDocument(session.document)).toBe(start);
    }
  });

  test("property: leaves the document as its entries do, one call each", () => {
    const FORMS = { setStyles: "updates", setText: "updates", setNodeProps: "updates" } as const;
    const compared = { setStyles: 0, setText: 0, setNodeProps: 0, setTokens: 0 };
    const refused = { ...compared };
    const human = { author: { kind: "human" } as const, time: 0 };
    for (let seed = 1; seed <= 150; seed++) {
      const rng = seededRandom(seed);
      const ids = createIdGenerator("r");
      const doc = createDocument();
      const run = (target: Document, name: string, input: unknown) =>
        executeCommand(target, name, input, { ids, ...human });
      for (let step = 0; step < 60; step++) {
        const name = pickCommand(rng);
        run(doc, name, generate(name, doc, rng));
        if (!chance(rng, 0.5)) continue;
        const batch = (["setStyles", "setText", "setNodeProps", "setTokens"] as const)[
          int(rng, 3)
        ]!;
        const field = batch === "setTokens" ? "tokens" : FORMS[batch];
        const input = generate(batch, doc, rng) as Record<string, unknown>;
        const entries = input[field];
        if (!Array.isArray(entries) || entries.length < 2) continue;
        const together = cloneDocument(doc);
        const result = run(together, batch, { [field]: entries });
        const apart = cloneDocument(doc);
        const single = batch === "setTokens" ? "setToken" : batch;
        const results = entries.map((entry: { nodeId?: string }) => {
          const { nodeId, ...rest } = entry;
          return run(
            apart,
            single,
            batch === "setNodeProps" ? { nodeIds: [nodeId], ...rest } : entry,
          );
        });
        const context = `seed ${seed}, step ${step}: ${batch} ${JSON.stringify(entries)}`;
        if (results.every((each) => each.ok)) {
          expect(result.ok, context).toBe(true);
          expect(serializeDocument(together), context).toBe(serializeDocument(apart));
          const said = (output: unknown) =>
            ((output as Partial<Diagnostics>).diagnostics ?? []) as object[];
          const alone = results.flatMap((each, update) =>
            each.ok
              ? said(each.output).map((diagnostic) => Object.assign({}, diagnostic, { update }))
              : [],
          );
          if (result.ok) expect<unknown>(said(result.output), context).toEqual(alone);
          compared[batch]++;
        } else if (batch !== "setTokens") {
          // Tokens are judged as they end: what fails step by step may hold together.
          expect(result.ok, context).toBe(false);
          refused[batch]++;
        }
        if (!result.ok) {
          expect(serializeDocument(together), context).toBe(serializeDocument(doc));
        }
      }
    }
    for (const count of Object.values(compared)) expect(count).toBeGreaterThan(15);
    expect(refused.setStyles).toBeGreaterThan(5);
  }, 60_000);
});
