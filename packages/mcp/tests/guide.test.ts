import {
  createDocument,
  EXCLUDED_PROPERTIES,
  EXPLAINED_FUNCTIONS,
  EXPLAINED_KEYWORDS,
  HISTORY_LIMIT,
  importHtml,
  MAX_CHECKPOINTS,
  SHORTHANDS,
  TOKEN_SHORTHANDS,
} from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import {
  buildGuide,
  type Connection as Served,
  createMemoryAssetStore,
  FULL_CONNECTION,
  GUIDE_SECTIONS,
  GUIDE_TOPIC_NAMES,
  GUIDE_TOPICS,
  guideTopics,
  type GuideTopic,
  LINT_RULES,
  PROMPTS,
  SERVER_INSTRUCTIONS,
  TOOLS,
} from "../src/index.ts";
import { PROFILES } from "../src/testing.ts";
import {
  connect,
  type Connection,
  encodePng,
  everyService,
  expectSchemaRefusal,
  failingHost,
  memoryFixture,
  output,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

async function connectTo(...args: Parameters<typeof connect>): Promise<Connection> {
  const connection = await connect(...args);
  open.push(connection);
  return connection;
}

describe("the server's instructions", () => {
  test("stay short: the essentials only, details are the guide's and the tools' (#176)", () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(2_200);
  });

  test("name the guide and its topics, and the way to work", () => {
    for (const topic of ["css", "review", "lint", "import"]) {
      expect(SERVER_INSTRUCTIONS).toContain(`\`${topic}\``);
    }
    for (const text of ["get_guide", "get_tree", "insert_html", "diagnostics", "screenshot"]) {
      expect(SERVER_INSTRUCTIONS).toContain(text);
    }
    expect(SERVER_INSTRUCTIONS).toContain("lint");
  });
});

describe("get_guide's topics", () => {
  test.each(GUIDE_TOPIC_NAMES)("`%s` answers its own text, without a document", async (topic) => {
    const { call } = await connectTo(failingHost("no-document-open"), everyService());
    const { guide } = output<{ guide: string }>(await call("get_guide", { topic }));
    expect(guide).toBe(buildGuide(topic));
    const own: Record<GuideTopic, string> = {
      workflow: "## How to work",
      css: GUIDE_SECTIONS.properties,
      review: "## The loop",
      lint: "## Findings",
      import: "## What insert_html does",
      code: "## The result",
      access: "# Your access now",
    };
    for (const [name, heading] of Object.entries(own)) {
      expect({ name, held: guide.includes(`${heading}\n`) }).toEqual({
        name,
        held: name === topic,
      });
    }
  });

  test("with none: the workflow, and what the other topics hold", async () => {
    const { call } = await connectTo(memoryFixture().host, everyService());
    const { guide } = output<{ guide: string }>(await call("get_guide"));
    const workflow = buildGuide("workflow");
    expect(guide).toContain(workflow.slice(workflow.indexOf("## How to work")));
    const start = guide.indexOf(`${GUIDE_SECTIONS.topics}\n`);
    const topics = guide.slice(start, guide.indexOf("\n\n", start));
    for (const topic of ["css", "review", "lint", "import", "code", "access"] as const) {
      expect(topics).toContain(`- \`${topic}\`: ${GUIDE_TOPICS[topic]}`);
      expect(guide).not.toContain(buildGuide(topic));
    }
  });

  test("the shorthands `css` says take no `var()` are those that take none (#119)", () => {
    const text = /No `var\(\)` in these shorthands.*/.exec(buildGuide("css"))?.[0] ?? "";
    const named = [...text.matchAll(/`([a-z-]+)`/g)].map(([, name]) => name);
    expect(named).toEqual(SHORTHANDS.filter((name) => !TOKEN_SHORTHANDS.has(name)));
  });

  test("what the guide no longer says is left out on purpose, each refusal does (#120)", () => {
    const { tokens } = createDocument();
    const said = (style: string) =>
      importHtml(`<div style="${style}">A</div>`, tokens)
        .diagnostics.map(({ message }) => message)
        .join(" ");
    const reasons = [
      ...Object.entries(EXCLUDED_PROPERTIES).map(([name, why]) => [
        `${name.replace("-*", "-any")}: 1px`,
        why,
      ]),
      ...Object.entries(EXPLAINED_KEYWORDS).flatMap(([name, keywords]) =>
        Object.entries(keywords).map(([keyword, why]) => [`${name}: ${keyword}`, why]),
      ),
      ...Object.entries(EXPLAINED_FUNCTIONS).map(([name, why]) => [
        `background-image: ${name}(0)`,
        why,
      ]),
    ] as [style: string, why: string][];
    expect(reasons.length).toBeGreaterThan(40);
    for (const [style, why] of reasons) {
      const message = said(style);
      expect({ style, message, told: message.includes(why) }).toMatchObject({ style, told: true });
    }
  });

  test("`workflow` says how long a checkpoint lasts, and what an artboard of insert_html lacks", () => {
    const workflow = buildGuide("workflow");
    expect(workflow).toContain(
      `among the last ${HISTORY_LIMIT}, fewer than ${MAX_CHECKPOINTS} newer`,
    );
    expect(workflow).toContain("give it a `width` and a background");
  });

  test("an unknown topic is refused, listing the topics", async () => {
    const { call } = await connectTo(memoryFixture().host);
    const refused = await call("get_guide", { topic: "colors" });
    expectSchemaRefusal(refused);
    for (const topic of GUIDE_TOPIC_NAMES) expect(refused.content[0]?.text).toContain(topic);
    expectSchemaRefusal(await call("get_guide", { topic: null }));
    expectSchemaRefusal(await call("get_guide", { topics: ["css"] }));
  });

  test("names only tools that exist", () => {
    const names = new Set(TOOLS.map((tool) => tool.name));
    const verbs = new Set([...names].map((name) => name.split("_")[0]));
    const text = [
      SERVER_INSTRUCTIONS,
      buildGuide(),
      ...GUIDE_TOPIC_NAMES.map((topic) => buildGuide(topic)),
    ].join(" ");
    const named = [...text.matchAll(/(?<![\w-])[a-z]+(?:_[a-z]+)+(?![\w-])/g)]
      .map(([name]) => name)
      .filter((name) => verbs.has(name.split("_")[0] as string));
    expect(named.length).toBeGreaterThan(20);
    for (const name of named) expect(names).toContain(name);
  });

  test("`review` is written for lint: it covers what the rules leave out", () => {
    const review = buildGuide("review");
    for (const tool of ["screenshot", "lint", "render_breakpoints", "render_modes"]) {
      expect(review).toContain(tool);
    }
    expect(review).toContain("height: fit-content");
    expect(LINT_RULES).toEqual(expect.arrayContaining(["contrast", "alignment", "tap-target"]));
    for (const words of ["icons, borders and control states", "beyond siblings", "a `button`"]) {
      expect(review).toContain(words);
    }
  });
});

const PIXEL = `data:image/png;base64,${Buffer.from(
  encodePng({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) }),
).toString("base64")}`;

const ELEMENT = /^<([a-z][\w-]*)\b[^]*(?:<\/\1>|\/>)$|^<img\s[^>]+>$/;
const DECLARATION = /^-?[a-z][a-z-]*: \S/;
/** What looks like a snippet and is none: a tool's argument or output, and what `import` warns against. */
const NOT_TAUGHT = new Set(['attribute: "style"', 'attribute: "src"', "<div />"]);

/** Every HTML snippet and CSS declaration of `guide`: its `html` blocks and its code spans. */
function snippets(guide: string): string[] {
  const blocks = [...guide.matchAll(/```html\n([^]*?)\n```/g)].map((match) => match[1] as string);
  const prose = guide.replaceAll(/```[^]*?```/g, "");
  const spans = [...prose.matchAll(/`([^`\n]+)`/g)].map((match) => match[1] as string);
  return [...blocks, ...spans.filter((span) => ELEMENT.test(span) || DECLARATION.test(span))];
}

/** A document with what the snippets refer to, and `insert`, the real tool. */
async function workshop() {
  const { call } = await connectTo(memoryFixture().host, {
    assets: createMemoryAssetStore().store,
  });
  const { pageId } = output<{ pageId: string }>(await call("create_page", { name: "P" }));
  const { nodeId: board } = output<{ nodeId: string }>(
    await call("create_artboard", { pageId, name: "B", width: 390, height: 844 }),
  );
  const { src } = output<{ src: string }>(await call("add_image", { source: PIXEL }));
  const colors = ["--name", "--brand", "--line", "--accent", "--surface", "--token"];
  const tokens = [
    ...colors.map((name) => ({ name, type: "color", value: "#111827" })),
    { name: "--s", type: "dimension", value: "8px" },
    { name: "--body", type: "fontFamily", value: "Inter" },
  ];
  for (const token of tokens) {
    // oxlint-disable-next-line no-await-in-loop -- one command after the other
    output(await call("set_token", token));
  }
  // What `node="ID"` stands for: a key, or an item whose texts have names (#198).
  const [key = "", stat = ""] = output<{ nodeIds: string[] }>(
    await call("insert_html", {
      parent: board,
      html:
        "<button>1</button>" +
        '<div><p data-od-name="Value">0%</p><p data-od-name="Label">none</p></div>',
    }),
  ).nodeIds;
  return async (snippet: string) => {
    const html = (snippet.startsWith("<") ? snippet : `<div style="${snippet}">Text</div>`)
      .replaceAll('node="ID"', `node="${snippet.includes("<od-text") ? stat : key}"`)
      .replaceAll(/src="(?:asset:\/\/)?…"/g, `src="${src}"`)
      .replaceAll(": …", ": 10px");
    const { nodeIds, diagnostics } = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
      await call("insert_html", { parent: board, html }),
    );
    return { inserted: nodeIds.length > 0, diagnostics };
  };
}

/** The styles and elements `connection`'s guide shows. */
function taughtTo(connection?: Served): Set<string> {
  return new Set(
    [...guideTopics(connection ?? FULL_CONNECTION).keys()]
      .flatMap((topic) => snippets(buildGuide(topic, connection)))
      .filter((snippet) => !NOT_TAUGHT.has(snippet)),
  );
}

describe("the guide's snippets", () => {
  test("each one imports with no diagnostic: the guide teaches nothing the import refuses", async () => {
    const insert = await workshop();
    const taught = taughtTo();
    // What a host that adds no image is taught besides.
    for (const snippet of taughtTo(PROFILES.folder.connection)) taught.add(snippet);
    expect(taught.size).toBeGreaterThan(10);
    for (const snippet of taught) {
      // oxlint-disable-next-line no-await-in-loop -- one command after the other
      expect({ snippet, ...(await insert(snippet)) }).toEqual({
        snippet,
        inserted: true,
        diagnostics: [],
      });
    }
  }, 60_000);

  test("`import` has the tokens read before any is set: set_token on a taken name repaints what uses it", async () => {
    const { call } = await connectTo(memoryFixture().host);
    const { pageId } = output<{ pageId: string }>(await call("create_page", { name: "P" }));
    output(await call("set_token", { name: "--brand", type: "color", value: "#0000ff" }));
    const { nodeId } = output<{ nodeId: string }>(
      await call("create_artboard", {
        pageId,
        name: "Existing",
        width: 390,
        height: 844,
        style: "background-color: var(--brand)",
      }),
    );
    output(await call("set_token", { name: "--brand", type: "color", value: "#ff0000" }));
    const { html } = output<{ html: string }>(
      await call("export_html", { nodeId, tokens: "resolved" }),
    );
    expect(html).toContain("background-color: #ff0000");

    const step = buildGuide("import")
      .split("\n")
      .find((line) => line.startsWith("1. "));
    expect(step).toMatch(/get_tokens.*set_token/);
    expect(step).toContain("another name");
  });

  test("`import` tells apart what a diagnostic left out, changed, and dropped", () => {
    const guide = buildGuide("import");
    const { tokens } = createDocument();
    const kinds = [
      // The node is there without the declaration.
      ["Refused", '<div style="width: 100vw">A</div>', { text: "A", styles: {} }],
      // Applied, otherwise than written.
      ["Changed", '<div style="width: var(--w, 18px)">A</div>', { styles: { width: "18px" } }],
      ["Changed", "<form>A</form>", { tag: "div", text: "A" }],
      // No node to style.
      ["Dropped", "<input>", undefined],
    ] as const;
    for (const [kind, html, kept] of kinds) {
      const { nodes, diagnostics } = importHtml(html, tokens);
      expect(diagnostics).toHaveLength(1);
      if (kept === undefined) expect(nodes).toEqual([]);
      else expect(nodes).toMatchObject([kept]);
      const line = guide.split("\n").find((text) => text.includes(`**${kind}**`));
      expect(line).toContain(`\`${diagnostics[0]?.reason}\``);
    }
  });

  test("`import` tells a background that could not be added, its node kept, from a dropped `<img>`", async () => {
    const { call } = await connectTo(memoryFixture().host, {
      assets: createMemoryAssetStore().store,
    });
    const { pageId } = output<{ pageId: string }>(await call("create_page", { name: "P" }));
    const { nodeId: parent } = output<{ nodeId: string }>(
      await call("create_artboard", { pageId, name: "B", width: 390, height: 844 }),
    );
    const guide = buildGuide("import").split("\n");
    for (const [kind, attribute, html, inserted] of [
      ["Refused", "style", '<div style="background-image: url(./hero.png)">Sale</div>', 1],
      ["Dropped", "src", '<img src="./hero.png">', 0],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one command after the other
      const result = await call("insert_html", { parent, html });
      const { nodeIds, diagnostics } = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
        result,
      );
      expect(nodeIds).toHaveLength(inserted);
      expect(diagnostics).toMatchObject([{ reason: "image-not-added", attribute }]);
      const line = guide.find((text) => text.includes(`**${kind}**`));
      expect(line).toContain(`\`image-not-added\` with \`attribute: "${attribute}"\``);
    }
  });

  test("the pitfalls `import` says no diagnostic warns of have none", () => {
    const { tokens } = createDocument();
    expect(importHtml('<p>{"Hello"}</p>', tokens)).toMatchObject({
      nodes: [{ text: '{"Hello"}' }],
      diagnostics: [],
    });
    expect(importHtml("<div /><p>After</p>", tokens)).toMatchObject({
      nodes: [{ tag: "div", children: [{ tag: "p", text: "After" }] }],
      diagnostics: [],
    });
  });
});

describe("prompts", () => {
  test.each(["modern", "legacy"] as const)(
    "a %s client lists them, and gets the guide's own text as a request",
    async (era) => {
      const { client } = await connectTo(memoryFixture().host, { era, ...everyService() });
      const { prompts } = await client.listPrompts();
      expect(prompts.map(({ name, title, description }) => ({ name, title, description }))).toEqual(
        PROMPTS.map(({ name, title, description }) => ({ name, title, description })),
      );
      for (const [name, topic] of [
        ["design-review", "review"],
        ["port-a-screen", "import"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- two calls
        const { messages } = await client.getPrompt({ name });
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ role: "user", content: { type: "text" } });
        const { text } = (messages[0] as { content: { text: string } }).content;
        expect(text).toEndWith(buildGuide(topic));
        expect(text.length).toBeGreaterThan(buildGuide(topic).length);
      }
      await expect(client.getPrompt({ name: "no-such-prompt" })).rejects.toThrow("no-such-prompt");
    },
  );
});
