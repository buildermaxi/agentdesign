import { afterEach, describe, expect, test } from "bun:test";
import { exportRenderPage, type NodeId } from "@opendesign/core";
import {
  type AccessibilityNode,
  type AccessibilityResult,
  type CaptureRequest,
  type CaptureResult,
  createMemoryAssetStore,
  DEFAULT_BREAKPOINTS,
  LINT_PROPERTIES,
  MAX_BREAKPOINT_WIDTH,
  MAX_BREAKPOINTS,
  MAX_LINT_FINDINGS,
  type MeasuredElement,
  type MeasureRequest,
  type MeasureResult,
} from "../src/index.ts";
import {
  canonical,
  type Connection,
  connect,
  expectSchemaRefusal,
  encodePng,
  FAKE_PNG,
  failingHost,
  fakeRenderer,
  memoryFixture,
  output,
  recordingHost,
  type ToolResult,
  toolError,
} from "./helpers.ts";

// `lint`, `render_breakpoints` and `get_accessibility_tree` (#62) over the MCP, with a fake render
// window: what each asks of it, and what each makes of its answers.

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

const HASH = "cd".repeat(32);

/** What Chrome computes for a node that sets nothing, for each lint property. */
const PLAIN: Record<string, string> = {
  display: "block",
  "overflow-x": "visible",
  "overflow-y": "visible",
  opacity: "1",
  visibility: "visible",
  color: "rgb(0, 0, 0)",
  "background-color": "rgba(0, 0, 0, 0)",
  "background-image": "none",
  "background-clip": "border-box",
  "font-size": "16px",
  "font-weight": "400",
  "text-overflow": "clip",
  position: "static",
  transform: "none",
  filter: "none",
  "backdrop-filter": "none",
  "mix-blend-mode": "normal",
  "box-shadow": "none",
};

function element(
  [x, y, width, height]: [number, number, number, number],
  properties: readonly string[],
  scroll: [number, number] = [width, height],
): MeasuredElement {
  return {
    box: { x, y, width, height },
    scrollWidth: scroll[0],
    scrollHeight: scroll[1],
    clientWidth: width,
    clientHeight: height,
    clientLeft: 0,
    clientTop: 0,
    offsetLeft: 0,
    offsetTop: 0,
    offsetWidth: width,
    offsetHeight: height,
    styles: Object.fromEntries(properties.map((property) => [property, PLAIN[property] ?? ""])),
  };
}

type Options = {
  measure?: (request: MeasureRequest) => MeasureResult;
  capture?: (request: CaptureRequest) => CaptureResult;
  /** Answers with the fixture's node IDs at hand. */
  accessibility?: (ids: Record<string, NodeId>) => AccessibilityResult;
  /** Default true. */
  withAssets?: boolean;
  images?: number;
  /** Each image its own missing asset, instead of the same one. */
  distinctImages?: boolean;
};

/**
 * Page "Home" > artboard "Phone" (390×844) > [Title (h1, 500 px of text: it overflows a narrower
 * artboard), Gone (hidden p), Photo (an image the library does not hold)]. The fake render window
 * lays the artboard out at the width its page gives it, and its content 900 px tall below 500 px.
 * Its captures are `capture`'s.
 */
async function fixture(options: Options = {}) {
  const { session, host } = memoryFixture();
  const run = <O>(name: string, input: unknown): O => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as O;
  };
  const home = run<{ pageId: string }>("createPage", { name: "Home" }).pageId;
  const board = run<{ nodeId: string }>("createArtboard", {
    pageId: home,
    name: "Phone",
    width: 390,
    height: 844,
  }).nodeId;
  const photos = Array.from(
    { length: options.images ?? 1 },
    (_, i) =>
      `<img data-od-name="Photo" src="asset://${options.distinctImages === true ? i.toString(16).padStart(64, "0") : HASH}" ` +
      `style="width: 10px; height: 10px">`,
  ).join("");
  run("insertHtml", {
    parent: board,
    html:
      `<h1 data-od-name="Title">Hello</h1>` +
      `<p data-od-name="Gone" data-od-hidden="true">x</p>` +
      photos,
  });
  const byName = (name: string): NodeId =>
    Object.keys(session.document.nodes).find(
      (id) => session.document.nodes[id]?.name === name,
    ) as NodeId;
  const ids = { home, board, title: byName("Title"), gone: byName("Gone"), photo: byName("Photo") };
  const measure = (request: MeasureRequest): MeasureResult => {
    const width = Number(/width: (\d+)px/.exec(request.html)?.[1]);
    return {
      ok: true,
      elements: request.nodeIds.map((id) => {
        if (id === board) {
          // Its content holds it 360 px wide at least.
          return element([80, 80, Math.max(width, 360), 844], request.properties, [
            width,
            width < 500 ? 900 : 844,
          ]);
        }
        if (id === ids.title) {
          return element([80, 80, width, 40], request.properties, [Math.max(width, 500), 40]);
        }
        if (session.document.nodes[id]?.type === "Image") {
          return element([80, 200, 10, 10], request.properties);
        }
        return null;
      }),
    };
  };
  const { renderer, requests, measures, trees } = fakeRenderer(
    options.capture ?? capture,
    options.measure ?? measure,
    options.accessibility === undefined
      ? undefined
      : () => options.accessibility?.(ids) as AccessibilityResult,
  );
  const { host: recorded, authors } = recordingHost(host);
  const { store } = createMemoryAssetStore();
  const connection = await connect(recorded, {
    renderer,
    ...(options.withAssets === false ? {} : { assets: store }),
  });
  open.push(connection);
  return { session, requests, measures, trees, authors, call: connection.call, ids };
}

/**
 * The fixture's captures: `FAKE_PNG`, but for the two contrast captures (`isContrastPage`): white,
 * with the title's 40 px band black when its text shows (black on white).
 */
function capture(request: CaptureRequest): CaptureResult {
  const width = Number(/width: (\d+)px/.exec(request.html)?.[1]);
  if (!isContrastPage(request.html)) {
    return { ok: true, bytes: FAKE_PNG, type: "image/png", width, height: 844, scale: 1 };
  }
  const data = new Uint8Array(width * 844 * 4).fill(255);
  if (request.html.includes("background-color: rgba(0, 0, 0, 1)")) {
    for (let i = 0; i < width * 40; i++) data.set([0, 0, 0], i * 4);
  }
  const bytes = encodePng({ width, height: 844, data });
  return { ok: true, bytes, type: "image/png", width, height: 844, scale: 1 };
}

/** A page of `render_breakpoints` at 768 px. */
const at768 = (html: string) => html.includes("width: 768px");

/** A page of the contrast rule, its texts taken away. */
const isContrastPage = (html: string) => html.includes("text-shadow: none");

type Finding = {
  rule: string;
  severity: string;
  nodeIds: string[];
  message: string;
  data: Record<string, unknown>;
};
const brief = (findings: Finding[]) =>
  findings.map(({ rule, nodeIds }) => `${rule} ${nodeIds.join(" ")}`);

const pageOf = (f: Awaited<ReturnType<typeof fixture>>, nodeId: string) => {
  const exported = exportRenderPage(f.session.document, nodeId);
  if (!exported.ok) throw new Error(exported.message);
  return { html: exported.html, assets: exported.assets };
};

describe("lint", () => {
  test("measures the artboard once, every node with the lint properties, and lists the findings", async () => {
    const f = await fixture();
    const result = output<{ findings: Finding[]; total: number }>(
      await f.call("lint", { nodeId: f.ids.board }),
    );
    expect(f.measures).toEqual([
      {
        ...pageOf(f, f.ids.board),
        nodeIds: [f.ids.board, f.ids.title, f.ids.gone, f.ids.photo],
        properties: [...LINT_PROPERTIES],
      },
    ]);
    // The page may load the image the artboard shows.
    expect(f.measures[0]?.assets).toEqual([HASH]);
    expect(f.requests.map(({ assets }) => assets)).toEqual([[HASH], [HASH]]);
    // At 390 px, the artboard's content is 900 px tall, but the artboard is never reported.
    expect(brief(result.findings)).toEqual([
      `overflow ${f.ids.title}`,
      `missing-image ${f.ids.photo}`,
    ]);
    expect(result.findings[0]).toMatchObject({
      severity: "warning",
      data: { overflowX: 110, overflowY: 0, clippedBy: null },
    });
    expect(result.total).toBe(2);
    expect(result).not.toHaveProperty("cut");
    // Contrast: the artboard captured twice, texts taken away, at scale 1 on white; the title,
    // black on white, passes.
    expect(
      f.requests.map(({ html, nodeId, scale, background }): unknown[] => [
        isContrastPage(html),
        nodeId,
        scale,
        background,
      ]),
    ).toEqual([
      [true, f.ids.board, 1, "white"],
      [true, f.ids.board, 1, "white"],
    ]);
    // Read only: no command ran.
    expect(f.authors).toEqual([]);
  });

  test("`rules` picks rules; a node inside the artboard limits the findings to its subtree", async () => {
    const f = await fixture();
    const images = output<{ findings: Finding[] }>(
      await f.call("lint", { nodeId: f.ids.board, rules: ["missing-image"] }),
    );
    expect(brief(images.findings)).toEqual([`missing-image ${f.ids.photo}`]);
    // Without contrast, nothing is captured.
    expect(f.requests).toEqual([]);
    const title = output<{ findings: Finding[] }>(await f.call("lint", { nodeId: f.ids.title }));
    expect(brief(title.findings)).toEqual([`overflow ${f.ids.title}`]);
    // The whole artboard is still rendered: the rules read what is around a node.
    expect(f.measures.map((request) => request.nodeIds[0])).toEqual([f.ids.board, f.ids.board]);
  });

  test("findings alike but for their node are one, listing every node (#129)", async () => {
    const f = await fixture({ images: 34 });
    const result = output<{ findings: Finding[]; total: number }>(
      await f.call("lint", { nodeId: f.ids.board, rules: ["missing-image"] }),
    );
    expect(result.total).toBe(1);
    const [finding] = result.findings;
    expect(finding?.nodeIds).toHaveLength(34);
    expect(finding?.nodeIds[0]).toBe(f.ids.photo);
    expect(finding?.message).toEndWith("The same on 33 other nodes: `nodeIds`.");
    expect(finding?.data).toEqual({ src: `asset://${HASH}` });
  });

  test(`at most ${MAX_LINT_FINDINGS} findings, with the total and \`cut\``, async () => {
    const f = await fixture({ images: MAX_LINT_FINDINGS + 5, distinctImages: true });
    const result = output<{ findings: Finding[]; total: number; cut?: boolean }>(
      await f.call("lint", { nodeId: f.ids.board, rules: ["missing-image"] }),
    );
    expect(result.findings).toHaveLength(MAX_LINT_FINDINGS);
    expect([result.total, result.cut]).toEqual([MAX_LINT_FINDINGS + 5, true]);
  });

  test("a host that knows no fonts says that `missing-font` was not checked (#264)", async () => {
    const f = await fixture({});
    const { board } = f.ids;
    const said = async (tool: string, args: Record<string, unknown>) =>
      output<{ notChecked?: string[] }>(await f.call(tool, args)).notChecked;
    expect(await said("lint", { nodeId: board })).toEqual(["missing-font"]);
    expect(await said("lint", { nodeId: board, rules: ["overflow"] })).toBeUndefined();
    const sizes = { artboardId: board, screenshot: false };
    expect(await said("render_breakpoints", sizes)).toEqual(["missing-font"]);
    expect(await said("render_breakpoints", { ...sizes, lint: false })).toBeUndefined();
  });

  test("`minSeverity` leaves out the lesser findings and counts them by severity (#207)", async () => {
    // Its contrast cannot be decided: an `info`, beside the overflow (`warning`) and the two
    // missing images (`error`, one finding each).
    const f = await fixture({
      images: 2,
      distinctImages: true,
      capture: () => ({ ok: false, reason: "too-large", message: "Too large." }),
    });
    const lint = async (more: Record<string, unknown>) =>
      output<{
        findings: Finding[];
        total: number;
        filtered?: Record<string, number>;
        notChecked?: string[];
      }>(await f.call("lint", { nodeId: f.ids.board, ...more }));
    const all = await lint({});
    expect(all.findings.map(({ severity }) => severity)).toEqual([
      "warning",
      "info",
      "error",
      "error",
    ]);
    expect(all.total).toBe(4);
    expect(all).not.toHaveProperty("filtered");
    expect(await lint({ minSeverity: "info" })).toEqual(all);

    // This host has no fonts service.
    const notChecked = ["missing-font"];
    const errors = await lint({ minSeverity: "error" });
    expect(errors).toEqual({
      findings: all.findings.filter(({ severity }) => severity === "error"),
      total: 2,
      filtered: { warning: 1, info: 1 },
      notChecked,
    });
    const warnings = await lint({ minSeverity: "warning" });
    expect(warnings).toEqual({
      findings: all.findings.filter(({ severity }) => severity !== "info"),
      total: 3,
      filtered: { info: 1 },
      notChecked,
    });
    // Nothing left out is said too, and only the rules that ran are counted.
    expect(await lint({ minSeverity: "error", rules: ["missing-image"] })).toEqual({
      findings: errors.findings,
      total: 2,
      filtered: { warning: 0, info: 0 },
    });
    expectSchemaRefusal(await f.call("lint", { nodeId: f.ids.board, minSeverity: "errors" }));
  });

  test("`filtered` counts findings as they are listed: alike ones once, past the most returned", async () => {
    const alike = await fixture({ images: 34 });
    const result = output<{ total: number; filtered: Record<string, number> }>(
      await alike.call("lint", { nodeId: alike.ids.board, minSeverity: "error" }),
    );
    expect([result.total, result.filtered]).toEqual([1, { warning: 1, info: 0 }]);
    const many = await fixture({ images: MAX_LINT_FINDINGS + 5, distinctImages: true });
    const cut = output<{ findings: Finding[]; total: number; cut?: boolean; filtered: unknown }>(
      await many.call("lint", { nodeId: many.ids.board, minSeverity: "error" }),
    );
    expect(cut.findings).toHaveLength(MAX_LINT_FINDINGS);
    expect([cut.total, cut.cut, cut.filtered]).toEqual([
      MAX_LINT_FINDINGS + 5,
      true,
      { warning: 1, info: 0 },
    ]);
  });

  test("a hidden node: not-rendered; an unknown node or a page: unknown-node, nothing rendered", async () => {
    const f = await fixture();
    expect(toolError(await f.call("lint", { nodeId: f.ids.gone }))).toMatchObject({
      kind: "read",
      reason: "not-rendered",
    });
    const unknown = await Promise.all(
      ["nope", f.ids.home].map(async (nodeId) => toolError(await f.call("lint", { nodeId }))),
    );
    for (const error of unknown) {
      expect(error).toMatchObject({ kind: "read", reason: "unknown-node" });
    }
    expect(f.measures).toHaveLength(1);
  });

  test("contrast: an artboard too large to capture cannot be decided; another failure fails the call", async () => {
    const tooLarge = await fixture({
      capture: () => ({ ok: false, reason: "too-large", message: "Too many pixels." }),
    });
    const result = output<{ findings: Finding[] }>(
      await tooLarge.call("lint", { nodeId: tooLarge.ids.title, rules: ["contrast"] }),
    );
    expect(result.findings.map(({ severity, data }) => [severity, data.undecided])).toEqual([
      ["info", "not-captured"],
    ]);
    const slow = await fixture({
      capture: () => ({ ok: false, reason: "timeout", message: "Too slow." }),
    });
    expect(toolError(await slow.call("lint", { nodeId: slow.ids.board }))).toEqual({
      kind: "render",
      reason: "timeout",
      message: "Too slow.",
    });
  });

  test("a failed render fails the call with its reason", async () => {
    const f = await fixture({
      measure: () => ({ ok: false, reason: "timeout", message: "Too slow." }),
    });
    expect(toolError(await f.call("lint", { nodeId: f.ids.board }))).toEqual({
      kind: "render",
      reason: "timeout",
      message: "Too slow.",
    });
  });

  test.each([
    ["no node", {}],
    ["an unknown rule", { nodeId: "n", rules: ["spelling"] }],
    ["no rule", { nodeId: "n", rules: [] }],
    ["an unknown argument", { nodeId: "n", fix: true }],
  ])("refuses %s before rendering", async (_, args) => {
    const f = await fixture();
    expectSchemaRefusal(await f.call("lint", args));
    expect(f.measures).toEqual([]);
  });

  test.each(["no-document-open", "renderer-unavailable"] as const)(
    "a host in state `%s`: a host error, nothing rendered",
    async (reason) => {
      const { renderer, measures } = fakeRenderer();
      const connection = await connect(failingHost(reason), {
        renderer,
        assets: createMemoryAssetStore().store,
      });
      open.push(connection);
      const errors = await Promise.all(
        [
          ["lint", { nodeId: "n" }],
          ["render_breakpoints", { artboardId: "n" }],
        ].map(async ([tool, args]) =>
          toolError(await connection.call(tool as string, args as Record<string, unknown>)),
        ),
      );
      for (const error of errors) expect(error).toMatchObject({ kind: "host", reason });
      expect(measures).toEqual([]);
    },
  );
});

describe("lint in a token mode", () => {
  test("measures and captures the artboard with the tokens of `mode`", async () => {
    const f = await fixture();
    const as = { author: { kind: "human" as const }, time: 0 };
    f.session.execute("setToken", { name: "--ink", type: "color", value: "#000" }, as);
    f.session.execute("addMode", { name: "dark" }, as);
    f.session.execute(
      "setToken",
      { name: "--ink", type: "color", value: "#fff", mode: "dark" },
      as,
    );
    output(await f.call("lint", { nodeId: f.ids.board, mode: "dark" }));
    const dark = exportRenderPage(f.session.document, f.ids.board, { mode: "dark" });
    if (!dark.ok) throw new Error(dark.message);
    expect(f.measures.map((request) => request.html)).toEqual([dark.html]);
    expect(f.requests).toHaveLength(2);
    for (const request of f.requests) expect(request.html).toContain("--ink: #fff");
  });

  test("an unknown mode is a read error, nothing rendered", async () => {
    const f = await fixture();
    expect(toolError(await f.call("lint", { nodeId: f.ids.board, mode: "dark" }))).toEqual({
      kind: "read",
      reason: "unknown-mode",
      message: "There is no mode `dark`: the modes are `default`.",
    });
    expect(f.measures).toEqual([]);
    expect(f.requests).toEqual([]);
  });
});

describe("render_breakpoints", () => {
  test("renders the artboard at 390, 768 and 1440 by default, without changing the document", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const result = await f.call("render_breakpoints", { artboardId: f.ids.board });
    const { breakpoints } = output<{ breakpoints: Record<string, unknown>[] }>(result);
    expect(
      breakpoints.map(({ width, height, contentHeight }) => [width, height, contentHeight]),
    ).toEqual([
      [390, 844, 900],
      [768, 844, 844],
      [1440, 844, 844],
    ]);
    expect(breakpoints.map((each) => brief(each.findings as Finding[]))).toEqual([
      [`overflow ${f.ids.title}`, `missing-image ${f.ids.photo}`],
      [`missing-image ${f.ids.photo}`],
      [`missing-image ${f.ids.photo}`],
    ]);
    // Each width rendered once to measure, twice for contrast, and once to capture, from the
    // same page.
    const widths = f.measures.map((request) => /width: (\d+)px/.exec(request.html)?.[1]);
    expect(widths).toEqual(DEFAULT_BREAKPOINTS.map(String));
    const captured: unknown[][] = f.requests.map(({ html, nodeId, scale, background }) => [
      isContrastPage(html) ? "contrast" : html,
      /width: (\d+)px/.exec(html)?.[1],
      nodeId,
      scale,
      background,
    ]);
    expect(captured).toEqual(
      f.measures.flatMap(({ html }): unknown[][] => {
        const width = /width: (\d+)px/.exec(html)?.[1];
        return ["contrast", "contrast", html].map((page) => [page, width, f.ids.board, 1, "white"]);
      }),
    );
    // One PNG per width, after the text, in order.
    const images = (result.content as { type: string; data?: string }[]).slice(1);
    expect(images.map(({ type, data }) => [type, data])).toEqual(
      DEFAULT_BREAKPOINTS.map(() => ["image", Buffer.from(FAKE_PNG).toString("base64")]),
    );
    // The document and its history are as they were: no command ran.
    expect(canonical(f.session)).toBe(before);
    expect(f.authors).toEqual([]);
  });

  test("the widths asked, with neither screenshots nor lint: the heights only", async () => {
    const f = await fixture();
    const result = await f.call("render_breakpoints", {
      artboardId: f.ids.board,
      widths: [320, 2000],
      screenshot: false,
      lint: false,
    });
    expect(output(result)).toEqual({
      breakpoints: [
        { width: 320, renderedWidth: 360, height: 844, contentHeight: 900 },
        { width: 2000, renderedWidth: 2000, height: 844, contentHeight: 844 },
      ],
    });
    expect(result.content).toHaveLength(1);
    expect(f.requests).toEqual([]);
  });

  test("the capture options apply to each width's image, never to the contrast captures", async () => {
    const region = { x: 0, y: 100, width: 300, height: 200 };
    const options = { region, scale: 2, maxSize: 500, format: "jpeg", quality: 70 } as const;
    const f = await fixture({
      capture: (request) =>
        isContrastPage(request.html)
          ? capture(request)
          : {
              ok: true,
              bytes: FAKE_PNG,
              type: "image/jpeg",
              width: 500,
              height: 333,
              scale: 500 / 300,
              region,
            },
    });
    const result = await f.call("render_breakpoints", {
      artboardId: f.ids.board,
      widths: [390, 768],
      ...options,
    });
    const { breakpoints } = output<{ breakpoints: Record<string, unknown>[] }>(result);
    const screenshot = { width: 500, height: 333, scale: 500 / 300, region };
    expect(breakpoints).toMatchObject([
      { width: 390, screenshot },
      { width: 768, screenshot },
    ]);
    expect(result.content.slice(1)).toMatchObject([
      { type: "image", mimeType: "image/jpeg" },
      { type: "image", mimeType: "image/jpeg" },
    ]);
    const asked = f.requests.map(
      ({ html: _html, assets: _assets, nodeId: _nodeId, ...rest }) => rest,
    );
    const contrast = { scale: 1, background: "white" } as const;
    const shot = { ...options, background: "white" } as const;
    expect(asked).toEqual([contrast, contrast, shot, contrast, contrast, shot]);
  });

  test("a node that is not an artboard, an unknown node, a hidden artboard", async () => {
    const f = await fixture();
    expect(
      toolError(await f.call("render_breakpoints", { artboardId: f.ids.title })),
    ).toMatchObject({ kind: "read", reason: "not-an-artboard" });
    expect(toolError(await f.call("render_breakpoints", { artboardId: "nope" }))).toMatchObject({
      kind: "read",
      reason: "unknown-node",
    });
    expect(f.measures).toEqual([]);
    const hidden = await fixture({
      measure: (request) => ({ ok: true, elements: request.nodeIds.map(() => null) }),
    });
    expect(
      toolError(await hidden.call("render_breakpoints", { artboardId: hidden.ids.board })),
    ).toMatchObject({ kind: "read", reason: "not-rendered" });
  });

  test("a failed capture fails the call with its reason, and says at which width", async () => {
    const f = await fixture({
      capture: () => ({ ok: false, reason: "too-large", message: "Too many pixels." }),
    });
    expect(toolError(await f.call("render_breakpoints", { artboardId: f.ids.board }))).toEqual({
      kind: "render",
      reason: "too-large",
      message: "At 390 px wide: Too many pixels.",
    });
  });

  test("a render that fails at a later width says which, whatever it was for", async () => {
    const slow = { ok: false, reason: "timeout", message: "Slow." } as const;
    const error = { kind: "render", reason: "timeout", message: "At 768 px wide: Slow." } as const;
    const contrast = await fixture({
      capture: (request) =>
        isContrastPage(request.html) && at768(request.html) ? slow : capture(request),
    });
    const measure = await fixture({
      measure: (request) =>
        at768(request.html)
          ? slow
          : {
              ok: true,
              elements: request.nodeIds.map(() => element([0, 0, 390, 844], request.properties)),
            },
    });
    for (const f of [contrast, measure]) {
      // oxlint-disable-next-line no-await-in-loop -- one fixture at a time
      const result = await f.call("render_breakpoints", { artboardId: f.ids.board });
      expect(toolError(result)).toEqual(error);
    }
  });

  test.each([
    ["no artboard", {}],
    ["no width", { artboardId: "n", widths: [] }],
    ["a width of 0", { artboardId: "n", widths: [0] }],
    ["a fractional width", { artboardId: "n", widths: [390.5] }],
    ["a quality with no format", { artboardId: "n", quality: 50 }],
    ["too wide", { artboardId: "n", widths: [MAX_BREAKPOINT_WIDTH + 1] }],
    [
      "too many widths",
      { artboardId: "n", widths: Array.from({ length: MAX_BREAKPOINTS + 1 }, () => 400) },
    ],
  ])("refuses %s before rendering", async (_, args) => {
    const f = await fixture();
    expectSchemaRefusal(await f.call("render_breakpoints", args));
    expect(f.measures).toEqual([]);
  });
});

describe("lint and render_breakpoints need the render window and the library", () => {
  test("neither is listed without both", async () => {
    await fixture({ withAssets: false });
    const listed = (await (open.at(-1) as Connection).client.listTools()).tools.map(
      (tool) => tool.name,
    );
    expect(listed).not.toContain("lint");
    expect(listed).not.toContain("render_breakpoints");
    // The accessibility tree needs no library.
    expect(listed).toContain("get_accessibility_tree");
    // What only says which images there are is enough for them, and adds none.
    const { renderer } = fakeRenderer();
    const images = { has: async () => true };
    const looking = await connect(memoryFixture().host, { renderer, images });
    open.push(looking);
    const served = (await looking.client.listTools()).tools.map((tool) => tool.name);
    expect(served).toEqual(expect.arrayContaining(["lint", "render_breakpoints"]));
    expect(served).not.toContain("add_image");
    const plain = await connect(memoryFixture().host, { assets: createMemoryAssetStore().store });
    open.push(plain);
    const tools = (await plain.client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["lint", "render_breakpoints", "get_accessibility_tree"]) {
      expect(tools).not.toContain(name);
    }
  });
});

/** A tree as the render window reads it: `[id, role, name, nodeId, children, options]`. */
function tree(
  rows: [
    string,
    string,
    string,
    string | null,
    string[],
    { ignored?: boolean; inside?: boolean }?,
  ][],
): AccessibilityNode[] {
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

describe("get_accessibility_tree", () => {
  test("asks the render window for the node's page and returns the tree cut to roles and names", async () => {
    const f = await fixture({
      accessibility: (ids) => ({
        ok: true,
        rendered: true,
        nodes: tree([
          ["1", "RootWebArea", "", null, ["2"], { inside: false }],
          ["2", "none", "", ids.board ?? "", ["3"], { ignored: true }],
          ["3", "heading", "Hello", ids.title ?? "", ["4"]],
          ["4", "StaticText", "Hello", ids.title ?? "", []],
        ]),
      }),
    });
    const result = output<{ tree: unknown }>(
      await f.call("get_accessibility_tree", { nodeId: f.ids.board }),
    );
    expect(f.trees).toEqual([{ ...pageOf(f, f.ids.board), nodeId: f.ids.board }]);
    expect(result.tree).toEqual({
      role: "none",
      name: "",
      nodeId: f.ids.board,
      children: [{ role: "heading", name: "Hello", nodeId: f.ids.title }],
    });
  });

  test("a hidden node: not-rendered; an unknown node: unknown-node, nothing asked", async () => {
    const f = await fixture({ accessibility: () => ({ ok: true, rendered: false, nodes: [] }) });
    expect(toolError(await f.call("get_accessibility_tree", { nodeId: f.ids.gone }))).toMatchObject(
      {
        kind: "read",
        reason: "not-rendered",
      },
    );
    expect(toolError(await f.call("get_accessibility_tree", { nodeId: "nope" }))).toMatchObject({
      kind: "read",
      reason: "unknown-node",
    });
    expect(f.trees).toHaveLength(1);
  });

  test("a failed render fails the call with its reason", async () => {
    const f = await fixture({
      accessibility: () => ({ ok: false, reason: "render-failed", message: "Gone." }),
    });
    expect(toolError(await f.call("get_accessibility_tree", { nodeId: f.ids.board }))).toEqual({
      kind: "render",
      reason: "render-failed",
      message: "Gone.",
    });
  });

  test("a host failure: a host error, nothing asked", async () => {
    const { renderer, trees } = fakeRenderer();
    const connection = await connect(failingHost("no-document-open"), { renderer });
    open.push(connection);
    const result: ToolResult = await connection.call("get_accessibility_tree", { nodeId: "n" });
    expect(toolError(result)).toMatchObject({ kind: "host", reason: "no-document-open" });
    expect(trees).toEqual([]);
  });
});
