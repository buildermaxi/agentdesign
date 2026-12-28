import { expect, test } from "bun:test";
import {
  ARTBOARD_SLOT_STYLE,
  canvasSlotStyle,
  type Document,
  exportRenderPage,
  getChildren,
  getPages,
  SCENE_ROOT_STYLE,
} from "@opendesign/core";
import {
  generate,
  MIXED_CONTENT_FIXTURES,
  pickCommand,
  seededRandom,
} from "@opendesign/core/testing";
import { Window } from "happy-dom";
import { createScene } from "../src/scene.ts";
import { editor, HUMAN, page, sceneRoot } from "./helpers.ts";

const SEQUENCES = 200;
const STEPS = 75;

/** A DOM subtree as text: each node's namespace, name, sorted attributes and text, indented. */
function describe(node: Node, depth = 0): string {
  const indent = "  ".repeat(depth);
  if (node.nodeType === node.TEXT_NODE) return `${indent}#text ${JSON.stringify(node.textContent)}`;
  const element = node as Element;
  const attributes = element
    .getAttributeNames()
    .toSorted()
    .map((name) => `${name}=${JSON.stringify(element.getAttribute(name))}`)
    .join(" ");
  const lines = [`${indent}<${element.namespaceURI} ${element.localName} ${attributes}>`];
  for (const child of element.childNodes) lines.push(describe(child, depth + 1));
  return lines.join("\n");
}

/** The custom properties set on an element's style, sorted. */
function tokensOf(element: HTMLElement): string[] {
  return Array.from({ length: element.style.length }, (_, i) => element.style.item(i))
    .filter((name) => name.startsWith("--"))
    .toSorted()
    .map((name) => `${name}: ${element.style.getPropertyValue(name)}`);
}

/**
 * For every artboard of `doc`: the scene's element for it and the render page's, parsed by an HTML
 * parser, are the same subtree; the wrappers carry the same tokens and the scene's styles.
 */
function expectRenderPagesMatchScene(doc: Document, where: string): number {
  const { container } = page();
  const scene = createScene(container, doc);
  const parser = new new Window().DOMParser();
  let compared = 0;
  try {
    for (const pageId of getPages(doc)) {
      scene.showPage(pageId);
      const root = sceneRoot(container);
      for (const board of getChildren(doc, pageId)) {
        const rendered = exportRenderPage(doc, board);
        if (!rendered.ok) throw new Error(`${where}: ${rendered.message}`);
        const parsed = parser.parseFromString(rendered.html, "text/html");
        const body = parsed.body as unknown as HTMLElement;
        expect(body.getAttribute("style")).toBe("margin: 0");
        expect(body.children.length).toBe(1);
        const renderRoot = body.children[0] as HTMLElement;
        expect(renderRoot.children.length).toBe(1);
        const slot = renderRoot.children[0] as HTMLElement;
        expect(slot.getAttribute("style")).toBe(ARTBOARD_SLOT_STYLE);
        expect(renderRoot.getAttribute("style")?.startsWith(SCENE_ROOT_STYLE)).toBe(true);
        expect(tokensOf(renderRoot)).toEqual(tokensOf(root));

        const inScene = container.querySelector(`[data-od-id="${board}"]`);
        if (inScene === null) throw new Error(`${where}: ${board} is not in the scene`);
        expect(inScene.parentElement?.getAttribute("style")).toBe(
          canvasSlotStyle(doc.relations[board]!.position!),
        );
        expect(inScene.parentElement?.parentElement).toBe(root);
        expect(slot.childNodes.length).toBe(1);
        const actual = describe(slot.childNodes[0] as unknown as Node);
        const expected = describe(inScene);
        if (actual !== expected) {
          throw new Error(
            `${where}, artboard ${board}:\n--- scene\n${expected}\n--- render page\n${actual}`,
          );
        }
        compared++;
      }
    }
  } finally {
    scene.destroy();
  }
  return compared;
}

test("the scene's DOM of each mixed-content fixture's artboard equals its render page's", () => {
  const { doc, execute } = editor();
  execute("setToken", { name: "--brand", type: "color", value: "#3366ff" });
  const pageId = execute("createPage", { name: "Fixtures" }).output.pageId as string;
  for (const [name, html] of Object.entries(MIXED_CONTENT_FIXTURES)) {
    const board = execute("createArtboard", { pageId, name, width: 400, height: 200 }).output
      .nodeId as string;
    execute("insertHtml", { parent: board, html });
  }
  const compared = expectRenderPagesMatchScene(doc, "fixtures");
  expect(compared).toBe(Object.keys(MIXED_CONTENT_FIXTURES).length);
});

test(`${SEQUENCES} random documents: each artboard's scene DOM equals its render page's`, () => {
  let compared = 0;
  let hidden = 0;
  let svgs = 0;
  let images = 0;
  for (let seed = 1; seed <= SEQUENCES; seed++) {
    const rng = seededRandom(seed);
    const { session } = editor();
    let time = 0;
    for (let step = 0; step < STEPS; step++) {
      const name = pickCommand(rng);
      session.execute(name, generate(name, session.document, rng), {
        author: HUMAN,
        time: (time += 1000),
      });
    }
    const doc = session.document;
    compared += expectRenderPagesMatchScene(doc, `seed ${seed}`);
    for (const node of Object.values(doc.nodes)) {
      if (node.hidden) hidden++;
      if (node.type === "Svg") svgs++;
      if (node.type === "Image") images++;
    }
  }
  // The documents hold every kind of node the equivalence must cover.
  expect(compared).toBeGreaterThan(500);
  expect(hidden).toBeGreaterThan(50);
  expect(svgs).toBeGreaterThan(50);
  expect(images).toBeGreaterThan(50);
});
