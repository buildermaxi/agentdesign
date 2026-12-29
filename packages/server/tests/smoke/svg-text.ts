// The text of an Svg is drawn as Chrome draws the SVG it was imported from (#7), with the real
// browser. Part of `bun run smoke:serve`.

import {
  createDocument,
  createIdGenerator,
  executeCommand,
  exportRenderPage,
  sanitizeSvgMarkup,
} from "@opendesign/core";
import { seededRandom } from "@opendesign/core/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Browser, chromium, type Page } from "playwright-core";

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await chromium.launch({ chromiumSandbox: true });
  page = await browser.newPage();
});
afterAll(() => browser.close());

/** Of each svg of the page: what a text shows, each character's place, and the area it covers. */
const DRAWN = `() => {
  const rounded = ({ x, y, width, height }) =>
    [x, y, width, height].map((each) => Math.round(each * 100) / 100);
  return [...document.querySelectorAll("svg")].map((svg) => ({
    box: rounded(svg.getBBox()),
    texts: [...svg.querySelectorAll("text")].map((text) =>
      Array.from({ length: text.getNumberOfChars() }, (_, i) => rounded(text.getExtentOfChar(i))),
    ),
  }));
}`;

type Drawn = { box: number[]; texts: number[][][] };

/** Chrome lays out in 64ths of a pixel: a text cut in two by a comment is a few of them away. */
const SAME_PX = 0.2;

/** How far apart the numbers of two drawings are at most, in px; infinite when one has another shape. */
function apart(one: Drawn, other: Drawn): number {
  const shape = ({ texts }: Drawn) => texts.map((text) => text.length).join();
  if (shape(one) !== shape(other)) return Number.POSITIVE_INFINITY;
  const [a, b] = [one, other].map(({ box, texts }) => box.concat(texts.flat(2)));
  return Math.max(...(a as number[]).map((each, i) => Math.abs(each - (b?.[i] as number))));
}

async function drawn(svgs: readonly string[]): Promise<Drawn[]> {
  await page.setContent(
    `<!doctype html><body style="font-size: 16px">${svgs.map((svg) => `<div>${svg}</div>`).join("")}`,
  );
  const found = await page.evaluate<Drawn[]>(`(${DRAWN})()`);
  expect(found).toHaveLength(svgs.length);
  return found;
}

/** The markup as the page of a capture has it, under an artboard. */
function onPage(svg: string): string {
  const doc = createDocument();
  const context = { ids: createIdGenerator("t") };
  const run = (name: string, input: unknown) => {
    const outcome = executeCommand(doc, name, input, context);
    if (!outcome.ok) throw new Error(outcome.message);
    return outcome.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Page" });
  const { nodeId } = run("createArtboard", { pageId, name: "Board", width: 400, height: 400 });
  run("insertHtml", { parent: nodeId, html: svg });
  const exported = exportRenderPage(doc, nodeId as string);
  if (!exported.ok) throw new Error(exported.message);
  return /<svg.*<\/svg>/s.exec(exported.html)?.[0] as string;
}

const PIECES = [
  "a",
  "b c",
  " ",
  "  ",
  "\n",
  "\t",
  "\n  \n",
  "&#13;",
  "\u200b",
  "\u00a0",
  "中",
  "\nあ",
  "AV",
  "<!-- x -->",
  "<title>name</title>",
  "<tspan>",
  '<tspan dy="4" font-weight="700">',
  '<tspan xml:space="preserve">',
  '<tspan xml:space="default">',
  '<tspan xml:space="other">',
  '<tspan style="white-space: pre">',
  '<tspan style="white-space: normal">',
  '<tspan style="white-space: pre-line; font-size: 20">',
  '<tspan style="white-space: break-spaces" xml:space="default">',
  '<tspan style="letter-spacing: 3; font-family: monospace">',
  '<tspan x="5 30 60" font-size="10">',
  "</tspan>",
  "</tspan>",
];
const TEXTS = [
  '<text y="20">',
  '<text y="20" xml:space="preserve">',
  '<text y="20" style="white-space: pre-wrap">',
  '<text y="20" style="white-space: nowrap" xml:space="preserve">',
  '<text x="99" y="20" text-anchor="end" style="font-style: italic; dominant-baseline: middle">',
];

test("random texts are drawn as their source is, each character in its place", async () => {
  const rng = seededRandom(7);
  const pick = (from: readonly string[]) => from[Math.floor(rng() * from.length)] as string;
  const sources = Array.from({ length: 600 }, (_, i) => {
    const inside = Array.from({ length: 1 + Math.floor(rng() * 12) }, () => pick(PIECES)).join("");
    const around = i % 3 === 0 ? '<g xml:space="preserve" font-size="12">' : "<g>";
    return `<svg width="400" height="40" xml:space="preserve">${around}${pick(TEXTS)}${inside}</text></g></svg>`;
  });
  const expected = await drawn(sources);
  expect(expected.filter(({ box }) => (box[2] as number) > 0).length).toBeGreaterThan(400);
  const markups = sources.map((source) => {
    const sanitized = sanitizeSvgMarkup(source);
    if (!sanitized.ok) throw new Error(sanitized.message);
    expect(sanitized.diagnostics, source).toEqual([]);
    return sanitized.markup;
  });
  const kept = await drawn(markups);
  const captured = await drawn(sources.map(onPage));
  for (const [i, source] of sources.entries()) {
    expect(apart(kept[i] as Drawn, expected[i] as Drawn), source).toBeLessThan(SAME_PX);
    expect(apart(captured[i] as Drawn, expected[i] as Drawn), source).toBeLessThan(SAME_PX);
  }
});
