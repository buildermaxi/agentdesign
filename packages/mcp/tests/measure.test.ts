import { afterEach, describe, expect, test } from "bun:test";
import { exportRenderPage, isMvpProperty, type NodeId } from "@opendesign/core";
import {
  type CaptureFailureReason,
  INHERITED_TEXT_PROPERTIES,
  RARE_TEXT_PROPERTIES,
  MAX_MEASURE_NODES,
  OFFSET_PROPERTIES,
  type MeasuredElement,
  type MeasureRequest,
  type MeasureResult,
  recoveryHint,
} from "../src/index.ts";
import {
  canonical,
  type Connection,
  connect,
  expectSchemaRefusal,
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

/** A measured element at `x`, `y` of the page, `width` × `height`, with each asked property. */
function element(
  [x, y, width, height]: [number, number, number, number],
  properties: readonly string[],
  { scroll = [width, height] }: { scroll?: [number, number] } = {},
): MeasuredElement {
  return {
    box: { x, y, width, height },
    scrollWidth: scroll[0],
    scrollHeight: scroll[1],
    clientWidth: Math.round(width),
    clientHeight: Math.round(height),
    clientLeft: 0,
    clientTop: 0,
    offsetLeft: 0,
    offsetTop: 0,
    offsetWidth: Math.round(width),
    offsetHeight: Math.round(height),
    styles: Object.fromEntries(properties.map((property) => [property, `computed ${property}`])),
  };
}

/**
 * Page "Home" > artboard "Phone" (390×844, at 80, 80 of its page) > [Title (h1, color set), Gone
 * (hidden p), Long (p, overflows)]; page "Other" > artboard "Desk" > Box. Then a client connected
 * with a fake renderer: each node's box from `BOXES`, `null` for Gone, or `measure` instead.
 */
async function fixture(measure?: (request: MeasureRequest) => MeasureResult) {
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
  run("insertHtml", {
    parent: board,
    html:
      `<h1 data-od-name="Title" style="color: #112233; margin-top: 0px">Hi</h1>` +
      `<p data-od-name="Gone" data-od-hidden="true">x</p>` +
      `<p data-od-name="Long" style="width: 50px">A long line</p>`,
  });
  const other = run<{ pageId: string }>("createPage", { name: "Other" }).pageId;
  const desk = run<{ nodeId: string }>("createArtboard", {
    pageId: other,
    name: "Desk",
    width: 1440,
    height: 900,
  }).nodeId;
  run("insertHtml", { parent: desk, html: `<div data-od-name="Box" style="width: 10px"></div>` });
  const byName = (name: string): NodeId =>
    Object.keys(session.document.nodes).find(
      (id) => session.document.nodes[id]?.name === name,
    ) as NodeId;
  const ids = {
    home,
    other,
    board,
    desk,
    title: byName("Title"),
    gone: byName("Gone"),
    long: byName("Long"),
    box: byName("Box"),
  };
  const boxes: Record<string, [number, number, number, number]> = {
    [board]: [80, 80, 390, 844],
    [ids.title]: [80, 80, 390, 37.5],
    [ids.long]: [80, 117.5, 50, 18.25],
    [desk]: [80, 80, 1440, 900],
    [ids.box]: [80, 80, 10, 0],
  };
  const { renderer, requests, measures } = fakeRenderer(undefined, (request) => {
    if (measure !== undefined) return measure(request);
    return {
      ok: true,
      elements: request.nodeIds.map((id) => {
        const box = boxes[id];
        if (box === undefined) return null;
        return element(box, request.properties, id === ids.long ? { scroll: [120, 18] } : {});
      }),
    };
  });
  const connection = await connect(host, { renderer });
  open.push(connection);
  return { session, requests, measures, call: connection.call, ids };
}

/** What the fake renderer computes for each property. */
const styles = (properties: readonly string[]) =>
  Object.fromEntries(properties.map((property) => [property, `computed ${property}`]));

const page = (f: Awaited<ReturnType<typeof fixture>>, nodeId: string) => {
  const exported = exportRenderPage(f.session.document, nodeId);
  if (!exported.ok) throw new Error(exported.message);
  return { html: exported.html, assets: exported.assets };
};

describe("get_computed_styles", () => {
  test("the default list holds the inherited text properties a design commonly sets", () => {
    // A node shows these without setting them: `white-space: nowrap` from a parent wraps nothing.
    const listed: readonly string[] = INHERITED_TEXT_PROPERTIES;
    expect([...listed].toSorted()).toEqual(
      [
        "color",
        "font-family",
        "font-size",
        "font-weight",
        "font-style",
        "font-variant-numeric",
        "line-height",
        "letter-spacing",
        "text-align",
        "text-transform",
        "text-shadow",
        "white-space",
        "overflow-wrap",
        "word-break",
      ].toSorted(),
    );
    for (const property of [...INHERITED_TEXT_PROPERTIES, ...RARE_TEXT_PROPERTIES]) {
      expect(isMvpProperty(property)).toBe(true);
    }
  });

  test("boxes relative to the artboard, overflow, and by default the set and inherited text properties", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const { nodes } = output<{ nodes: unknown[] }>(
      await f.call("get_computed_styles", { nodeIds: [f.ids.title, f.ids.long, f.ids.board] }),
    );
    const text = INHERITED_TEXT_PROPERTIES;
    expect(nodes).toEqual([
      {
        id: f.ids.title,
        box: { x: 0, y: 0, width: 390, height: 37.5 },
        offsetBox: { x: 0, y: 0, width: 390, height: 37.5 },
        containingBlock: f.ids.board,
        overflows: false,
        // The supported list's order: `margin-top` comes before the text properties.
        styles: styles(["margin-top", ...text]),
      },
      {
        id: f.ids.long,
        box: { x: 0, y: 37.5, width: 50, height: 18.25 },
        offsetBox: { x: 0, y: 37.5, width: 50, height: 18.25 },
        containingBlock: f.ids.board,
        overflows: true,
        styles: styles(["width", ...text]),
      },
      {
        id: f.ids.board,
        // No `offsetBox` and no `containingBlock`: an artboard is in no node.
        box: { x: 0, y: 0, width: 390, height: 844 },
        overflows: false,
        // A new artboard's own styles (#122) come first and among the text ones.
        styles: styles([
          "display",
          "flex-direction",
          "position",
          "width",
          "height",
          "background-color",
          "box-sizing",
          "color",
          ...text.filter((p) => p !== "color"),
        ]),
      },
    ]);
    // One render of the artboard: the artboard first, then each node once; the union of the
    // properties and of those `offsetBox` is read from, in the supported list's order.
    expect(f.measures).toEqual([
      {
        ...page(f, f.ids.board),
        nodeIds: [f.ids.board, f.ids.title, f.ids.long],
        properties: [
          "display",
          "flex-direction",
          "position",
          "width",
          "height",
          "margin-top",
          "margin-left",
          "background-color",
          "color",
          "border-top-width",
          "border-left-width",
          "font-family",
          "font-size",
          "font-weight",
          "font-style",
          "line-height",
          "letter-spacing",
          "text-align",
          "box-sizing",
          "white-space",
          "text-transform",
          "overflow-wrap",
          "word-break",
          "font-variant-numeric",
          "text-shadow",
          "transform",
          "filter",
          "backdrop-filter",
          "translate",
          "rotate",
          "scale",
        ],
      },
    ]);
    expect(f.requests).toEqual([]);
    expect(canonical(f.session)).toBe(before);
  });

  test("a rarer text property is read by default where the node or an ancestor sets it (#126)", async () => {
    const f = await fixture();
    f.session.execute(
      "setStyles",
      { nodeIds: [f.ids.board], style: "word-spacing: 4px; text-wrap: balance; translate: 1px" },
      { author: { kind: "human" }, time: 0 },
    );
    const { nodes } = output<{ nodes: { styles: Record<string, string> }[] }>(
      await f.call("get_computed_styles", { nodeIds: [f.ids.title, f.ids.box] }),
    );
    const rare = nodes.map(({ styles: read }) =>
      ["word-spacing", "text-wrap-style", "text-indent", "translate"].filter((p) => p in read),
    );
    expect(rare).toEqual([["word-spacing", "text-wrap-style"], []]);
  });

  test("`offsetBox` counts from the nearest positioned ancestor, measured in the same render", async () => {
    const f = await fixture((request) => ({
      ok: true,
      elements: request.nodeIds.map((id) => {
        const name = f.session.document.nodes[id]?.name ?? "";
        const boxes: Record<string, [number, number, number, number]> = {
          Phone: [80, 80, 390, 844],
          Card: [100, 180, 200, 100],
          Row: [110, 190, 100, 20],
          Pin: [112.5, 195, 10, 10],
        };
        const measured = element(boxes[name] ?? [0, 0, 1, 1], request.properties);
        const position = name === "Row" ? "static" : "relative";
        const none = { transform: "none", translate: "none", rotate: "none", scale: "none" };
        const filters = { filter: "none", "backdrop-filter": "none" };
        Object.assign(measured.styles, { position, ...none, ...filters });
        return measured;
      }),
    }));
    const run = f.session.execute(
      "insertHtml",
      {
        parent: f.ids.board,
        html:
          `<div data-od-name="Card" style="position: relative"><div data-od-name="Row">` +
          `<div data-od-name="Pin" style="position: absolute"></div></div></div>`,
      },
      { author: { kind: "human" }, time: 0 },
    );
    expect(run.ok).toBe(true);
    const idOf = (name: string) =>
      Object.keys(f.session.document.nodes).find(
        (id) => f.session.document.nodes[id]?.name === name,
      ) as string;
    const { nodes } = output<{ nodes: object[] }>(
      await f.call("get_computed_styles", { nodeIds: [idOf("Pin")], properties: ["width"] }),
    );
    // Only what was asked is answered; the rest was read for `offsetBox`.
    expect(nodes).toEqual([
      {
        id: idOf("Pin"),
        box: { x: 32.5, y: 115, width: 10, height: 10 },
        offsetBox: { x: 12.5, y: 15, width: 10, height: 10 },
        containingBlock: idOf("Card"),
        overflows: false,
        styles: { width: "computed width" },
      },
    ]);
    expect(f.measures.map((request) => request.nodeIds)).toEqual([
      [f.ids.board, idOf("Pin"), idOf("Row"), idOf("Card")],
    ]);
  });

  test("`properties` are read for every node, in the supported list's order", async () => {
    const f = await fixture();
    const { nodes } = output<{ nodes: { styles: object }[] }>(
      await f.call("get_computed_styles", {
        nodeIds: [f.ids.title, f.ids.long],
        properties: ["font-size", "width", "width"],
      }),
    );
    expect(nodes.map((node) => node.styles)).toEqual([
      { width: "computed width", "font-size": "computed font-size" },
      { width: "computed width", "font-size": "computed font-size" },
    ]);
    const [request] = f.measures;
    expect([...(request?.properties ?? [])].toSorted()).toEqual(
      ["width", "font-size", ...OFFSET_PROPERTIES].toSorted(),
    );
  });

  test("a node on another page is measured in its own artboard's page; each artboard is rendered once", async () => {
    const f = await fixture();
    const { nodes } = output<{ nodes: { id: string; box?: object }[] }>(
      await f.call("get_computed_styles", {
        nodeIds: [f.ids.box, f.ids.title, f.ids.box],
        properties: ["width"],
      }),
    );
    expect(nodes.map((node) => [node.id, node.box])).toEqual([
      [f.ids.box, { x: 0, y: 0, width: 10, height: 0 }],
      [f.ids.title, { x: 0, y: 0, width: 390, height: 37.5 }],
      [f.ids.box, { x: 0, y: 0, width: 10, height: 0 }],
    ]);
    expect(f.measures.map((request) => [request.html, request.nodeIds])).toEqual([
      [page(f, f.ids.desk).html, [f.ids.desk, f.ids.box]],
      [page(f, f.ids.board).html, [f.ids.board, f.ids.title]],
    ]);
  });

  test("with `mode`, each artboard is rendered with the tokens of that mode", async () => {
    const f = await fixture();
    const as = { author: { kind: "human" as const }, time: 0 };
    f.session.execute("setToken", { name: "--w", type: "dimension", value: "10px" }, as);
    f.session.execute("addMode", { name: "wide" }, as);
    f.session.execute(
      "setToken",
      { name: "--w", type: "dimension", value: "90px", mode: "wide" },
      as,
    );
    output(await f.call("get_computed_styles", { nodeIds: [f.ids.title], mode: "wide" }));
    const wide = exportRenderPage(f.session.document, f.ids.board, { mode: "wide" });
    if (!wide.ok) throw new Error(wide.message);
    expect(f.measures.map((request) => request.html)).toEqual([wide.html]);
    expect(wide.html).toContain("--w: 90px");
    expect(
      toolError(await f.call("get_computed_styles", { nodeIds: [f.ids.title], mode: "dim" })),
    ).toMatchObject({ kind: "read", reason: "unknown-mode" });
    expect(f.measures).toHaveLength(1);
  });

  test("an unknown node, a page and a hidden node are answered for themselves; the others are measured", async () => {
    const f = await fixture();
    const { nodes } = output<{ nodes: unknown[] }>(
      await f.call("get_computed_styles", {
        nodeIds: ["nope", f.ids.home, f.ids.gone, f.ids.title],
        properties: ["width"],
      }),
    );
    expect(nodes).toEqual([
      {
        id: "nope",
        error: {
          reason: "unknown-node",
          message: `\`nope\` is not a node. ${recoveryHint(["nope"], [])}`,
        },
      },
      {
        id: f.ids.home,
        error: { reason: "unknown-node", message: `\`${f.ids.home}\` is a page, not a node.` },
      },
      {
        id: f.ids.gone,
        error: {
          reason: "not-rendered",
          message: `\`${f.ids.gone}\` has no box: it or one of its ancestors is hidden.`,
        },
      },
      {
        id: f.ids.title,
        box: { x: 0, y: 0, width: 390, height: 37.5 },
        offsetBox: { x: 0, y: 0, width: 390, height: 37.5 },
        containingBlock: f.ids.board,
        overflows: false,
        styles: { width: "computed width" },
      },
    ]);
    expect(f.measures.map((request) => request.nodeIds)).toEqual([
      [f.ids.board, f.ids.gone, f.ids.title],
    ]);
  });

  test("an artboard with no box leaves every node of it not rendered", async () => {
    const f = await fixture((request) => ({
      ok: true,
      elements: request.nodeIds.map((_, index) =>
        index === 0 ? null : element([0, 0, 1, 1], request.properties),
      ),
    }));
    const { nodes } = output<{ nodes: { error?: { reason: string } }[] }>(
      await f.call("get_computed_styles", { nodeIds: [f.ids.board, f.ids.title] }),
    );
    expect(nodes.map((node) => node.error?.reason)).toEqual(["not-rendered", "not-rendered"]);
  });

  test("unsupported property names are refused by name, before anything is read or rendered", async () => {
    const f = await fixture();
    const error = toolError(
      await f.call("get_computed_styles", {
        nodeIds: [f.ids.title],
        properties: ["width", "padding", "cursor", "padding", "Width"],
      }),
    );
    expect(error).toMatchObject({ kind: "read", reason: "unsupported-property" });
    expect(error.message).toContain("`padding`, `cursor`, `Width`");
    expect(error.message.match(/`padding`/g)).toHaveLength(2);
    expect(f.measures).toEqual([]);
    // Refused by name even where no document is open.
    const { renderer, measures } = fakeRenderer();
    const connection = await connect(failingHost("no-document-open"), { renderer });
    open.push(connection);
    const refused = toolError(
      await connection.call("get_computed_styles", { nodeIds: ["n"], properties: ["gap"] }),
    );
    expect(refused).toMatchObject({ kind: "read", reason: "unsupported-property" });
    expect(measures).toEqual([]);
  });

  const REASONS: CaptureFailureReason[] = ["timeout", "render-failed"];
  test.each(REASONS)("a `%s` render fails the call as a render error", async (reason) => {
    const message = `The render failed: ${reason}.`;
    const f = await fixture(() => ({ ok: false, reason, message }));
    const error = toolError(
      await f.call("get_computed_styles", { nodeIds: [f.ids.title, f.ids.box] }),
    );
    expect(error).toEqual({ kind: "render", reason, message });
    // The first failure ends the call: the second artboard is not rendered.
    expect(f.measures).toHaveLength(1);
  });

  test.each(["no-document-open", "renderer-unavailable"] as const)(
    "a host in state `%s`: a host error, nothing rendered",
    async (reason) => {
      const { renderer, measures } = fakeRenderer();
      const connection = await connect(failingHost(reason), { renderer });
      open.push(connection);
      const error = toolError(await connection.call("get_computed_styles", { nodeIds: ["n"] }));
      expect(error).toMatchObject({ kind: "host", reason });
      expect(measures).toEqual([]);
    },
  );

  test("is listed with a renderer only", async () => {
    const plain = await connect(memoryFixture().host);
    open.push(plain);
    const names = (await plain.client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("get_computed_styles");
    const f = await fixture();
    expect(output(await f.call("get_computed_styles", { nodeIds: [f.ids.title] }))).toBeDefined();
  });

  test.each([
    ["no node", {}],
    ["an empty list", { nodeIds: [] }],
    ["too many nodes", { nodeIds: Array.from({ length: MAX_MEASURE_NODES + 1 }, () => "n") }],
    ["properties as text", { nodeIds: ["n"], properties: "width" }],
    ["an unknown argument", { nodeIds: ["n"], script: "1" }],
  ])("refuses %s before rendering", async (_, args) => {
    const f = await fixture();
    expectSchemaRefusal(await f.call("get_computed_styles", args));
    expect(f.measures).toEqual([]);
  });
});
