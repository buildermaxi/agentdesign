import { afterEach, describe, expect, test } from "bun:test";
import {
  exportHtml,
  exportJsx,
  exportTailwind,
  exportRenderPage,
  type NodeId,
} from "@opendesign/core";
import {
  type CaptureFailureReason,
  type CaptureRequest,
  type CaptureResult,
  DEFAULT_CAPTURE_QUALITY,
  DEFAULT_CAPTURE_SIZE,
  MAX_CAPTURE_SIDE,
  MAX_SCREENSHOT_NODES,
  SERVER_INSTRUCTIONS,
  recoveryHint,
} from "../src/index.ts";
import {
  canonical,
  type Connection,
  connect,
  expectSchemaRefusal,
  FAKE_PNG,
  failingHost,
  fakeRenderer,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

/** What the tools ask of every capture when the agent gives no option. */
const DEFAULTS = { maxSize: DEFAULT_CAPTURE_SIZE, format: "png" } as const;

/**
 * Page "Home" > artboard "Phone" (390×844) > Card > [Title (h1), Gone (hidden p)], token
 * `--brand` used by Card, built on the session. Then a client connected with a fake renderer that
 * answers with `answer`.
 */
async function fixture(answer?: (request: CaptureRequest) => CaptureResult) {
  const { session, host } = memoryFixture();
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  run("setToken", { name: "--brand", type: "color", value: "#3366ff" });
  const { pageId } = run<{ pageId: string }>("createPage", { name: "Home" });
  const board = run<{ nodeId: string }>("createArtboard", {
    pageId,
    name: "Phone",
    width: 390,
    height: 844,
  }).nodeId;
  run("insertHtml", {
    parent: board,
    html:
      `<div data-od-name="Card" style="color: var(--brand)"><h1 data-od-name="Title">Hi</h1>` +
      `<p data-od-name="Gone" data-od-hidden="true">x</p></div>`,
  });
  const byName = (name: string): NodeId =>
    Object.keys(session.document.nodes).find(
      (id) => session.document.nodes[id]?.name === name,
    ) as NodeId;
  const { renderer, requests } = fakeRenderer(answer);
  const connection = await connect(host, { renderer });
  open.push(connection);
  return {
    session,
    run,
    requests,
    call: connection.call,
    client: connection.client,
    ids: { pageId, board, card: byName("Card"), title: byName("Title"), gone: byName("Gone") },
  };
}

describe("screenshot", () => {
  test("is listed with a renderer, after get_node; the instructions say to check work with it", async () => {
    const { client } = await fixture();
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names.slice(names.indexOf("get_node"), names.indexOf("get_node") + 3)).toEqual([
      "get_node",
      "screenshot",
      "export_html",
    ]);
    expect(SERVER_INSTRUCTIONS).toContain("Check each section before the next: screenshot it");
    expect(client.getInstructions()).toStartWith(SERVER_INSTRUCTIONS);
  });

  test("is absent without a renderer", async () => {
    const connection = await connect(memoryFixture().host);
    open.push(connection);
    const { tools } = await connection.client.listTools();
    expect(tools.map((tool) => tool.name)).not.toContain("screenshot");
    expect(tools.map((tool) => tool.name)).toContain("export_html");
  });

  test("an artboard: renders its page and returns the PNG as an image block, with its size", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const result = await f.call("screenshot", { nodeId: f.ids.board });
    expect(output(result)).toEqual({ width: 390, height: 844, scale: 1 });
    expect(result.content as unknown[]).toEqual([
      { type: "text", text: JSON.stringify({ width: 390, height: 844, scale: 1 }) },
      { type: "image", data: Buffer.from(FAKE_PNG).toString("base64"), mimeType: "image/png" },
    ]);
    const page = exportRenderPage(f.session.document, f.ids.board);
    if (!page.ok) throw new Error(page.message);
    expect(f.requests).toEqual([
      {
        html: page.html,
        assets: page.assets,
        nodeId: f.ids.board,
        scale: 1,
        ...DEFAULTS,
        background: "white",
      },
    ]);
    expect(canonical(f.session)).toBe(before);
  });

  test("a node inside an artboard: the whole artboard's page, clipped to the node", async () => {
    const f = await fixture();
    output(
      await f.call("screenshot", { nodeId: f.ids.title, scale: 2, background: "transparent" }),
    );
    const page = exportRenderPage(f.session.document, f.ids.board);
    if (!page.ok) throw new Error(page.message);
    expect(f.requests).toEqual([
      {
        html: page.html,
        assets: page.assets,
        nodeId: f.ids.title,
        scale: 2,
        ...DEFAULTS,
        background: "transparent",
      },
    ]);
  });

  test.each([0.5, 1, 1.5, 2, 3])("scale %d is passed on and returned", async (scale) => {
    const f = await fixture();
    expect(output(await f.call("screenshot", { nodeId: f.ids.card, scale }))).toEqual({
      width: 390 * scale,
      height: 844 * scale,
      scale,
    });
    expect(f.requests.map((request) => request.scale)).toEqual([scale]);
  });

  const REASONS: CaptureFailureReason[] = [
    "timeout",
    "too-large",
    "unknown-node",
    "nothing-to-capture",
    "render-failed",
  ];
  test.each(REASONS)(
    "a `%s` capture is a render error with its reason and message",
    async (reason) => {
      const message = `The capture failed: ${reason}.`;
      const f = await fixture(() => ({ ok: false, reason, message }));
      const before = canonical(f.session);
      const result = await f.call("screenshot", { nodeId: f.ids.gone });
      expect(toolError(result)).toEqual({ kind: "render", reason, message });
      // No image with an error.
      expect(result.content.map((block) => block.type)).toEqual(["text"]);
      expect(f.requests).toHaveLength(1);
      expect(canonical(f.session)).toBe(before);
    },
  );

  test("an unknown node or a page ID is a read error, and nothing is rendered", async () => {
    const f = await fixture();
    const nodeIds = ["nope", f.ids.pageId];
    const errors = await Promise.all(
      nodeIds.map(async (nodeId) => toolError(await f.call("screenshot", { nodeId }))),
    );
    expect(errors).toEqual(
      nodeIds.map((nodeId) => ({
        kind: "read",
        reason: "unknown-node",
        message:
          nodeId === "nope"
            ? `\`nope\` is not a node. ${recoveryHint(["nope"], [])}`
            : `\`${nodeId}\` is a page, not a node.`,
      })),
    );
    expect(f.requests).toEqual([]);
  });

  test("with no document open: a host error, and nothing is rendered", async () => {
    const { renderer, requests } = fakeRenderer();
    const connection = await connect(failingHost("no-document-open"), { renderer });
    open.push(connection);
    const error = toolError(await connection.call("screenshot", { nodeId: "n" }));
    expect(error).toMatchObject({ kind: "host", reason: "no-document-open" });
    expect(requests).toEqual([]);
  });

  test.each([
    ["no node", {}],
    ["a scale under the least", { scale: 0.49 }],
    ["a scale past the most", { scale: 3.01 }],
    ["a scale as text", { scale: "2" }],
    ["another background", { background: "red" }],
    ["an unknown argument", { fit: true }],
    ["a `maxSize` under the least", { maxSize: 63 }],
    ["a `maxSize` past the most", { maxSize: MAX_CAPTURE_SIDE + 1 }],
    ["a fractional `maxSize`", { maxSize: 100.5 }],
    ["a region with no size", { region: { x: 0, y: 0 } }],
    ["a region with no width", { region: { x: 0, y: 0, width: 0, height: 10 } }],
    ["a region with a negative height", { region: { x: 0, y: 0, width: 10, height: -1 } }],
    ["a region with an unknown key", { region: { x: 0, y: 0, width: 1, height: 1, unit: "px" } }],
    ["another format", { format: "avif" }],
    ["a quality with no format", { quality: 50 }],
    ["a quality of a png", { format: "png", quality: 50 }],
    ["a quality past 100", { format: "jpeg", quality: 101 }],
    ["a transparent jpeg", { format: "jpeg", background: "transparent" }],
  ])("refuses %s before rendering", async (description, extra) => {
    const f = await fixture();
    const args = description === "no node" ? extra : { nodeId: f.ids.board, ...extra };
    expectSchemaRefusal(await f.call("screenshot", args));
    expect(f.requests).toEqual([]);
  });
});

/** A capture whose PNG is the node's ID and whose width follows its page, so the order shows. */
function sized(request: CaptureRequest): CaptureResult {
  return {
    ok: true,
    bytes: new TextEncoder().encode(request.nodeId),
    type: "image/png",
    width: (100 + (request.html.length % 7)) * request.scale,
    height: 50 * request.scale,
    scale: request.scale,
  };
}

describe("screenshot of several nodes", () => {
  test("an artboard and its variants: one image per node, in order, after the sizes", async () => {
    const f = await fixture(sized);
    const { nodeIds: variants } = f.run<{ nodeIds: string[] }>("createVariants", {
      artboardId: f.ids.board,
      count: 3,
    });
    const before = canonical(f.session);
    const nodeIds = [f.ids.board, ...variants];
    const result = await f.call("screenshot", { nodeIds, scale: 2 });
    expect(f.requests).toEqual(
      nodeIds.map((nodeId) => {
        const page = exportRenderPage(f.session.document, nodeId);
        if (!page.ok) throw new Error(page.message);
        return {
          html: page.html,
          assets: page.assets,
          nodeId,
          scale: 2,
          ...DEFAULTS,
          background: "white",
        };
      }),
    );
    const screenshots = f.requests.map((request) => {
      const answer = sized(request);
      if (!answer.ok) throw new Error(answer.message);
      return { nodeId: request.nodeId, width: answer.width, height: answer.height, scale: 2 };
    });
    expect(output(result)).toEqual({ screenshots });
    expect(result.content as unknown[]).toEqual([
      { type: "text", text: JSON.stringify({ screenshots }) },
      ...nodeIds.map((nodeId) => ({
        type: "image",
        data: Buffer.from(nodeId).toString("base64"),
        mimeType: "image/png",
      })),
    ]);
    expect(canonical(f.session)).toBe(before);
  });

  test("a node listed twice is captured twice; `background` and `mode` apply to each", async () => {
    const f = await fixture();
    f.run("addMode", { name: "dark" });
    const nodeIds = [f.ids.title, f.ids.card, f.ids.title];
    const { screenshots } = output<{ screenshots: { nodeId: string }[] }>(
      await f.call("screenshot", { nodeIds, background: "transparent", mode: "dark" }),
    );
    expect(screenshots.map((each) => each.nodeId)).toEqual(nodeIds);
    expect(f.requests.map(({ nodeId, background }) => ({ nodeId, background }))).toEqual(
      nodeIds.map((nodeId) => ({ nodeId, background: "transparent" })),
    );
    for (const request of f.requests) {
      const page = exportRenderPage(f.session.document, request.nodeId, { mode: "dark" });
      expect(page.ok && page.html).toBe(request.html);
    }
  });

  test("an unknown node anywhere in the list is a read error, and nothing is rendered", async () => {
    const f = await fixture();
    const error = toolError(
      await f.call("screenshot", { nodeIds: [f.ids.board, "nope", f.ids.card, "nada"] }),
    );
    expect(error).toEqual({
      kind: "read",
      reason: "unknown-node",
      message: `\`nope\`, \`nada\` are not nodes. ${recoveryHint(["nope", "nada"], [])}`,
    });
    expect(f.requests).toEqual([]);
  });

  test("a capture that fails stops the call: a render error, with no image", async () => {
    const f = await fixture((request) =>
      request.nodeId === f.ids.gone
        ? { ok: false, reason: "nothing-to-capture", message: "Nothing." }
        : { ok: true, bytes: FAKE_PNG, type: "image/png", width: 1, height: 1, scale: 1 },
    );
    const result = await f.call("screenshot", { nodeIds: [f.ids.board, f.ids.gone, f.ids.card] });
    // The message names the node that failed: one of several.
    expect(toolError(result)).toEqual({
      kind: "render",
      reason: "nothing-to-capture",
      message: `\`${f.ids.gone}\`: Nothing.`,
    });
    expect(result.content.map((block) => block.type)).toEqual(["text"]);
    expect(f.requests.map((request) => request.nodeId)).toEqual([f.ids.board, f.ids.gone]);
  });

  test.each([
    ["both `nodeId` and `nodeIds`", (board: string) => ({ nodeId: board, nodeIds: [board] })],
    ["an empty `nodeIds`", () => ({ nodeIds: [] })],
    [
      "more nodes than the most",
      (board: string) => ({
        nodeIds: Array.from({ length: MAX_SCREENSHOT_NODES + 1 }, () => board),
      }),
    ],
    ["`nodeIds` not a list", (board: string) => ({ nodeIds: board })],
  ])("refuses %s before rendering", async (_, args) => {
    const f = await fixture();
    expectSchemaRefusal(await f.call("screenshot", args(f.ids.board)));
    expect(f.requests).toEqual([]);
  });

  test(`takes up to ${MAX_SCREENSHOT_NODES} nodes`, async () => {
    const f = await fixture();
    const nodeIds = Array.from({ length: MAX_SCREENSHOT_NODES }, () => f.ids.board);
    const result = await f.call("screenshot", { nodeIds });
    expect(output<{ screenshots: unknown[] }>(result).screenshots).toHaveLength(nodeIds.length);
    expect(result.content.filter((block) => block.type === "image")).toHaveLength(nodeIds.length);
  });
});

/**
 * A capture as the render window answers one: the region clipped to the node's 1440×6000 box, and
 * the scale applied, under the one asked when the image would pass `maxSize`.
 */
function fitted(request: CaptureRequest): CaptureResult {
  const region = request.region ?? { x: 0, y: 0, width: 1440, height: 6000 };
  const { maxSize = Number.POSITIVE_INFINITY, format = "png" } = request;
  const scale = Math.min(request.scale, maxSize / Math.max(region.width, region.height));
  return {
    ok: true,
    bytes: FAKE_PNG,
    type: `image/${format}`,
    width: Math.round(region.width * scale),
    height: Math.round(region.height * scale),
    scale,
    ...(request.region === undefined ? {} : { region }),
  };
}

describe("the size, the region and the format of a capture", () => {
  const REGION = { x: 0, y: 4000, width: 1440, height: 800 };
  const options = { region: REGION, scale: 1.25, maxSize: 1800, format: "webp", quality: 60 };
  const sizes = { width: 1800, height: 1000, scale: 1.25, region: REGION };

  test("the output gives the scale applied, not the one asked", async () => {
    const f = await fixture(fitted);
    expect(output(await f.call("screenshot", { nodeId: f.ids.board, scale: 2 }))).toEqual({
      width: 480,
      height: 2000,
      scale: 2000 / 6000,
    });
    expect(f.requests[0]).toMatchObject({ scale: 2, maxSize: 2000 });
  });

  test("screenshot passes every option on, and says the region captured", async () => {
    const f = await fixture(fitted);
    const result = await f.call("screenshot", { nodeId: f.ids.board, ...options });
    expect(output(result)).toEqual(sizes);
    expect(f.requests).toMatchObject([{ nodeId: f.ids.board, ...options }]);
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/webp" });
  });

  test("with `nodeIds`, the options apply to each node", async () => {
    const f = await fixture(fitted);
    const { board, card } = f.ids;
    const result = await f.call("screenshot", { nodeIds: [board, card], ...options });
    expect(output(result)).toEqual({
      screenshots: [
        { nodeId: board, ...sizes },
        { nodeId: card, ...sizes },
      ],
    });
    expect(f.requests).toMatchObject([
      { nodeId: board, ...options },
      { nodeId: card, ...options },
    ]);
  });

  test("render_modes takes the same options", async () => {
    const f = await darkFixture(fitted);
    const result = await f.call("render_modes", { artboardId: f.ids.board, ...options });
    expect(output(result)).toEqual({
      modes: [
        { mode: "default", ...sizes },
        { mode: "dark", ...sizes },
      ],
    });
    expect(f.requests).toMatchObject([options, options]);
    expect(result.content.slice(1)).toMatchObject([
      { type: "image", mimeType: "image/webp" },
      { type: "image", mimeType: "image/webp" },
    ]);
    expectSchemaRefusal(await f.call("render_modes", { artboardId: f.ids.board, quality: 50 }));
  });

  test.each(["jpeg", "webp"])("a %s with no quality asks for the default one", async (format) => {
    const f = await fixture(fitted);
    const result = await f.call("screenshot", { nodeId: f.ids.board, format });
    expect(f.requests).toMatchObject([{ format, quality: DEFAULT_CAPTURE_QUALITY }]);
    expect(result.content[1]).toMatchObject({ mimeType: `image/${format}` });
  });

  test("a region outside the node is a render error with its reason", async () => {
    const message = "The region is outside the node.";
    const f = await fixture(() => ({ ok: false, reason: "region-outside", message }));
    const region = { x: 5000, y: 0, width: 10, height: 10 };
    expect(toolError(await f.call("screenshot", { nodeId: f.ids.board, region }))).toEqual({
      kind: "render",
      reason: "region-outside",
      message,
    });
  });

  test("the guide says when to use `region`", async () => {
    const f = await fixture();
    const { guide } = output<{ guide: string }>(await f.call("get_guide", {}));
    expect(guide).toMatch(
      /pass `region` .* to read one section at full size whenever `scale` came/,
    );
  });
});

/** The fixture with a second mode, `dark`, where `--brand` is `#000`. */
async function darkFixture(answer?: (request: CaptureRequest) => CaptureResult) {
  const f = await fixture(answer);
  f.run("addMode", { name: "dark" });
  f.run("setToken", { name: "--brand", type: "color", value: "#000", mode: "dark" });
  return f;
}

describe("token modes in the render window", () => {
  test("screenshot with `mode` renders the page in that mode; without, in the first", async () => {
    const f = await darkFixture();
    output(await f.call("screenshot", { nodeId: f.ids.title, mode: "dark" }));
    output(await f.call("screenshot", { nodeId: f.ids.title }));
    const page = (mode?: string) => {
      const exported = exportRenderPage(f.session.document, f.ids.title, mode ? { mode } : {});
      if (!exported.ok) throw new Error(exported.message);
      return exported.html;
    };
    expect(f.requests.map((request) => request.html)).toEqual([page("dark"), page()]);
    expect(page("dark")).toContain("--brand: #000");
    expect(page()).toContain("--brand: #3366ff");
  });

  test("an unknown mode is a read error naming the modes, and nothing is rendered", async () => {
    const f = await darkFixture();
    expect(toolError(await f.call("screenshot", { nodeId: f.ids.board, mode: "dim" }))).toEqual({
      kind: "read",
      reason: "unknown-mode",
      message: "There is no mode `dim`: the modes are `default`, `dark`.",
    });
    expect(f.requests).toEqual([]);
    expectSchemaRefusal(await f.call("screenshot", { nodeId: f.ids.board, mode: 1 }));
  });

  test("export_html resolves the tokens of `mode`", async () => {
    const f = await darkFixture();
    const html = async (args: Record<string, unknown>) =>
      output<{ html: string }>(await f.call("export_html", { nodeId: f.ids.card, ...args })).html;
    expect(await html({ tokens: "resolved", mode: "dark" })).toContain("color: #000");
    expect(await html({ tokens: "resolved" })).toContain("color: #3366ff");
    expect(await html({ mode: "dark" })).toContain("color: var(--brand)");
    expect(
      toolError(await f.call("export_html", { nodeId: f.ids.card, mode: "dim" })),
    ).toMatchObject({ kind: "read", reason: "unknown-mode" });
  });

  test("render_modes captures the artboard once per mode, in order, one PNG each", async () => {
    const f = await darkFixture();
    f.run("addMode", { name: "brand" });
    const before = canonical(f.session);
    const result = await f.call("render_modes", { artboardId: f.ids.board, scale: 2 });
    expect(output(result)).toEqual({
      modes: [
        { mode: "default", width: 780, height: 1688, scale: 2 },
        { mode: "dark", width: 780, height: 1688, scale: 2 },
        { mode: "brand", width: 780, height: 1688, scale: 2 },
      ],
    });
    expect(result.content.map((block) => block.type)).toEqual(["text", "image", "image", "image"]);
    expect(f.requests).toEqual(
      ["default", "dark", "brand"].map((mode) => {
        const page = exportRenderPage(f.session.document, f.ids.board, { mode });
        if (!page.ok) throw new Error(page.message);
        const { maxSize, format } = DEFAULTS;
        const { html, assets } = page;
        return {
          html,
          assets,
          nodeId: f.ids.board,
          scale: 2,
          maxSize,
          format,
          background: "white",
        };
      }),
    );
    expect(canonical(f.session)).toBe(before);
  });

  test("render_modes: not an artboard, an unknown node, a failed capture", async () => {
    const f = await darkFixture();
    expect(toolError(await f.call("render_modes", { artboardId: f.ids.card }))).toMatchObject({
      kind: "read",
      reason: "not-an-artboard",
    });
    expect(toolError(await f.call("render_modes", { artboardId: "nope" }))).toMatchObject({
      kind: "read",
      reason: "unknown-node",
    });
    expect(f.requests).toEqual([]);
    const failing = await darkFixture(() => ({ ok: false, reason: "timeout", message: "Slow." }));
    expect(
      toolError(await failing.call("render_modes", { artboardId: failing.ids.board })),
    ).toEqual({ kind: "render", reason: "timeout", message: "In mode `default`: Slow." });
    expect(failing.requests).toHaveLength(1);
    expectSchemaRefusal(await f.call("render_modes", { artboardId: f.ids.board, scale: 4 }));
  });
});

describe("export_html", () => {
  test("returns the round-trip export of the node, tokens as var() by default", async () => {
    const f = await fixture();
    const nodeIds = [f.ids.board, f.ids.card, f.ids.gone];
    const results = await Promise.all(
      nodeIds.map(async (nodeId) => output(await f.call("export_html", { nodeId }))),
    );
    expect(results).toEqual(
      nodeIds.map((nodeId) => {
        const expected = exportHtml(f.session.document, nodeId);
        if (!expected.ok) throw new Error(expected.message);
        return { html: expected.html };
      }),
    );
    const { html } = output<{ html: string }>(await f.call("export_html", { nodeId: f.ids.card }));
    expect(html).toContain("color: var(--brand)");
    expect(html).toContain(`data-od-hidden="true"`);
  });

  test("with `tokens: resolved`, each token's value", async () => {
    const f = await fixture();
    const { html } = output<{ html: string }>(
      await f.call("export_html", { nodeId: f.ids.card, tokens: "resolved" }),
    );
    const expected = exportHtml(f.session.document, f.ids.card, { tokens: "resolved" });
    expect(expected).toEqual({ ok: true, html });
    expect(html).toContain("color: #3366ff");
  });

  test("an unknown node or a page ID is a read error", async () => {
    const f = await fixture();
    const nodeIds = ["nope", f.ids.pageId];
    const errors = await Promise.all(
      nodeIds.map(async (nodeId) => toolError(await f.call("export_html", { nodeId }))),
    );
    expect(errors).toEqual(
      nodeIds.map((nodeId) => ({
        kind: "read",
        reason: "unknown-node",
        message:
          nodeId === "nope"
            ? `\`nope\` is not a node. ${recoveryHint(["nope"], [])}`
            : `\`${nodeId}\` is a page, not a node.`,
      })),
    );
  });

  test("refuses another token mode and a missing node", async () => {
    const f = await fixture();
    expectSchemaRefusal(await f.call("export_html", { nodeId: f.ids.card, tokens: "dark" }));
    expectSchemaRefusal(await f.call("export_html", {}));
  });
});

describe("get_jsx and get_tailwind", () => {
  const tools = [
    ["get_jsx", exportJsx, `color: "var(--brand)"`, `color: "#3366ff"`],
    ["get_tailwind", exportTailwind, "text-[color:var(--brand)]", "text-[#3366ff]"],
  ] as const;

  test.each(tools)(
    "%s returns the code, its tokens and its hidden nodes",
    async (name, write, kept, value) => {
      const f = await fixture();
      const before = canonical(f.session);
      const call = async (args: Record<string, unknown> = {}) =>
        output<{ code: string; css?: string }>(await f.call(name, { nodeId: f.ids.card, ...args }));
      const plain = await call();
      expect({ ok: true, ...plain }).toEqual(write(f.session.document, f.ids.card) as never);
      expect(plain).toMatchObject({ assets: [], hidden: [f.ids.gone] });
      expect(plain.code).toContain(kept);
      expect(plain.css).toContain("--brand: #3366ff;");

      const resolved = await call({ tokens: "resolved" });
      expect(resolved.code).toContain(value);
      expect(resolved.css).toBeUndefined();
      expect(canonical(f.session)).toBe(before);
    },
  );

  test.each(tools)("%s gives the tokens of `mode`", async (name) => {
    const f = await darkFixture();
    const { css } = output<{ css: string }>(
      await f.call(name, { nodeId: f.ids.card, mode: "dark" }),
    );
    expect(css).toContain("--brand: #000;");
  });

  test.each(tools)("%s refuses what export_html refuses, in the same words", async (name) => {
    const f = await darkFixture();
    const refused = [
      { nodeId: "nope" },
      { nodeId: f.ids.pageId },
      { nodeId: f.ids.card, mode: "dim" },
    ];
    const errors = (tool: string) =>
      Promise.all(refused.map(async (args) => toolError(await f.call(tool, args))));
    expect(await errors(name)).toEqual(await errors("export_html"));
    expectSchemaRefusal(await f.call(name, { nodeId: f.ids.card, tokens: "dark" }));
    expectSchemaRefusal(await f.call(name, {}));
  });
});
