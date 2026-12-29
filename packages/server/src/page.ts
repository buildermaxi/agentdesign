import type {
  AccessibilityRequest,
  AccessibilityResult,
  CaptureFailure,
  CaptureRequest,
  CaptureResult,
  MeasureRequest,
  MeasureResult,
  PrintRequest,
  PrintResult,
} from "@opendesign/mcp";
import { NODE_ID_ATTRIBUTE, type PrintSheet } from "@opendesign/core";
import {
  borderBox,
  type Box,
  boxModelFailure,
  captureFailure,
  nodeSelector,
  overhang,
  planCapture,
  planPrint,
  READY_EXPRESSION,
  readAccessibility,
  readCapture,
  readElementId,
  readReady,
  readSnapshot,
  snapshotParams,
} from "./capture.ts";
import { cutPages } from "./pdf.ts";

/**
 * What is asked of a render page once it is loaded, through CDP: the same commands whichever
 * Chrome runs it, the app's render window or the headless browser of `agentdesign serve`, so the two
 * differ only by their engine (#264). Constant commands only: nothing of the document is in them
 * but node IDs, checked, and the names of CSS properties.
 */

/** The CDP session of a loaded page. */
export type PageSession = {
  send(method: string, params?: object): Promise<unknown>;
  /** Whether the page is still there: a command that fails once it is gone says nothing of it. */
  alive(): boolean;
  /**
   * The page printed as a PDF, each sheet of the size its CSS asks for, backgrounds painted and no
   * margin. Not a command: Electron has none.
   */
  pdf(): Promise<Uint8Array>;
};

/** A failure raised inside a render, carried to its result. */
export class RenderError extends Error {
  readonly result: CaptureFailure;
  constructor(result: CaptureFailure) {
    super(result.message);
    this.result = result;
  }
}

const failed = (message: string) => new RenderError(captureFailure("render-failed", message));
const unknownNode = (nodeId: string) =>
  new RenderError(
    captureFailure("unknown-node", `The render page has no element for \`${nodeId}\`.`),
  );

/** The device pixels per CSS pixel a capture is rendered at. */
export function captureDensity({ scale }: Pick<CaptureRequest, "scale">): number {
  // Never under 1, the least a screen has: what is smaller is the clip's scale, which rasterizes
  // the same layout again at that size.
  return Math.max(1, scale);
}

/** Sets the device pixels per CSS pixel of the page, and of the next ones the session loads. */
export async function setDensity(page: PageSession, density: number): Promise<void> {
  // Width and height 0 keep the page's own size.
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 0,
    height: 0,
    deviceScaleFactor: density,
    mobile: false,
  });
}

/** Waits until the page's fonts are loaded and its images decoded, or failed. */
export async function pageReady(page: PageSession): Promise<void> {
  const failure = readReady(
    await page.send("Runtime.evaluate", {
      expression: READY_EXPRESSION,
      awaitPromise: true,
      returnByValue: true,
    }),
  );
  if (failure !== undefined) throw new RenderError(failure);
}

/** The CDP node of the page's document. */
const rootOf = async (page: PageSession) =>
  // The document's root only: a whole tree as deep as a document can be overflows CDP's reply.
  readElementId(
    ((await page.send("DOM.getDocument", { depth: 0 })) as { root?: unknown } | null)?.root,
  );

/** The border box of a CDP node, or why it has none. */
async function boxOf(page: PageSession, element: number): Promise<Box> {
  let answer: unknown;
  try {
    answer = await page.send("DOM.getBoxModel", { nodeId: element });
  } catch (error) {
    throw new RenderError(boxModelFailure(error, page.alive()));
  }
  const measured = borderBox(answer);
  if (measured === undefined) throw failed("The render window gave no box for the node.");
  return measured;
}

/** Captures the node's box, the page rendered again at the density the scale needs. */
export async function captureNode(
  page: PageSession,
  request: CaptureRequest,
): Promise<CaptureResult> {
  const density = captureDensity(request);
  // Set in the session that captures, however the page was loaded: a headless Chrome captures at
  // the density of that session, whatever another one set.
  await setDensity(page, density);
  await page.send(
    "Emulation.setDefaultBackgroundColorOverride",
    request.background === "transparent" ? { color: { r: 0, g: 0, b: 0, a: 0 } } : {},
  );
  const root = await rootOf(page);
  const find = async (selector: string | undefined) =>
    root === undefined || selector === undefined
      ? undefined
      : readElementId(await page.send("DOM.querySelector", { nodeId: root, selector }));
  const element = await find(nodeSelector(request.nodeId));
  if (element === undefined) throw unknownNode(request.nodeId);
  const measure = () => boxOf(page, element);
  let box = await measure();
  // A capture cannot reach left of or above the page: what overhangs there is shifted in, by a
  // padding on `body` that moves the whole page and changes no layout inside it.
  const { left, top } = overhang(box);
  if (left > 0 || top > 0) {
    const body = await find("body");
    if (body === undefined) throw failed("The render page has no body.");
    await page.send("DOM.setAttributeValue", {
      nodeId: body,
      name: "style",
      value: `margin: 0; padding-left: ${left}px; padding-top: ${top}px`,
    });
    box = await measure();
  }
  const plan = planCapture(box, request);
  if (!plan.ok) return plan;
  const { clip, scale, region } = plan;
  const { format = "png", quality } = request;
  const shot = await page.send("Page.captureScreenshot", {
    format,
    ...(quality === undefined ? {} : { quality }),
    clip: { ...clip, scale: scale / density },
    captureBeyondViewport: true,
    fromSurface: true,
  });
  const image = readCapture(shot, format);
  if (!image.ok) return image;
  return { ...image, scale, ...(region === undefined ? {} : { region }) };
}

/**
 * Prints the page of `exportPrintPage`: each sheet is cut to its node's box, then given a page of
 * its own of that size. Chrome rounds pages to whole points: they are asked a little larger, then
 * cut in the file.
 */
export async function printNodes(page: PageSession, request: PrintRequest): Promise<PrintResult> {
  const root = await rootOf(page);
  await page.send("CSS.enable");
  try {
    // Its CSP keeps the page itself from having a style.
    const sheet = await addStylesheet(page);
    return await printSheets(page, root, request, (text) =>
      page.send("CSS.setStyleSheetText", { styleSheetId: sheet, text }),
    );
  } finally {
    // The app's render window goes on to another page.
    await page.send("CSS.disable").catch(() => undefined);
  }
}

/** An empty stylesheet of the page, after its own. */
async function addStylesheet(page: PageSession): Promise<unknown> {
  const tree = (await page.send("Page.getFrameTree")) as {
    frameTree?: { frame?: { id?: unknown } };
  } | null;
  const frameId = tree?.frameTree?.frame?.id;
  const added = await page.send("CSS.createStyleSheet", { frameId });
  return (added as { styleSheetId?: unknown } | null)?.styleSheetId;
}

/** A capture has none either. */
const NO_SCROLLBARS = "* { scrollbar-width: none !important }";

async function printSheets(
  page: PageSession,
  root: number | undefined,
  request: PrintRequest,
  setRules: (text: string) => Promise<unknown>,
): Promise<PrintResult> {
  const find = async (selector: string) => {
    const element =
      root === undefined
        ? undefined
        : readElementId(await page.send("DOM.querySelector", { nodeId: root, selector }));
    if (element === undefined) throw failed("The render page lacks a sheet.");
    return element;
  };
  const style = (element: number, value: string) =>
    page.send("DOM.setAttributeValue", { nodeId: element, name: "style", value });
  /** Cuts the sheet of node `i`, and says the page it needs. */
  async function cut({ nodeId, sheet, content }: PrintSheet, i: number) {
    const node = nodeSelector(nodeId);
    if (node === undefined) throw unknownNode(nodeId);
    const within = `[${NODE_ID_ATTRIBUTE}="${sheet}"]`;
    const holder = await find(`${within} > [${NODE_ID_ATTRIBUTE}="${content}"]`);
    const box = await boxOf(page, await find(`${within} ${node}`));
    const plan = planPrint(box, await boxOf(page, holder));
    if (!plan.ok) throw new RenderError(plan);
    // Its size contained, it is never broken over two pages, whatever overflows in it.
    const size = `width: ${plan.width}px; height: ${plan.height}px`;
    await style(
      await find(within),
      `page: sheet${i}; position: relative; contain: size; overflow: hidden; ${size}`,
    );
    await style(holder, `position: absolute; left: ${-plan.x}px; top: ${-plan.y}px`);
    return plan;
  }
  const several = request.sheets.length > 1;
  const pages: { width: number; height: number }[] = [];
  let rules = NO_SCROLLBARS;
  await setRules(rules);
  for (const [i, sheet] of request.sheets.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- each sheet cut moves those after it
    const { width, height, paper } = await cut(sheet, i).catch((error: unknown) => {
      if (!several || !(error instanceof RenderError)) throw error;
      const { reason, message } = error.result;
      throw new RenderError(captureFailure(reason, `\`${sheet.nodeId}\`: ${message}`));
    });
    rules += ` @page sheet${i} { size: ${paper.width}pt ${paper.height}pt; margin: 0 }`;
    pages.push({ width, height });
  }
  await setRules(rules);
  const bytes = cutPages(await page.pdf(), pages);
  // One page too many, and the file is not what was asked.
  if (bytes === undefined) throw failed("Chrome did not print one page for each node.");
  return { ok: true, bytes, pages };
}

/**
 * Reads, in one structured snapshot, each node's layout box, scroll and client sizes and the
 * computed value of each property. Boxes are in CSS pixels whatever the density.
 */
export async function measureNodes(
  page: PageSession,
  request: MeasureRequest,
): Promise<MeasureResult> {
  const answer = await page.send("DOMSnapshot.captureSnapshot", snapshotParams(request.properties));
  const elements = readSnapshot(answer, request.nodeIds, request.properties);
  if (elements === undefined) throw failed("The render window gave no snapshot of the page.");
  return { ok: true, elements };
}

/**
 * Reads the page's accessibility tree and a snapshot of its DOM (no styles), which ties each
 * entry to its node. Accessibility is turned off again after, so later renders do not pay for it.
 */
export async function accessibilityOf(
  page: PageSession,
  request: AccessibilityRequest,
): Promise<AccessibilityResult> {
  const snapshot = await page.send("DOMSnapshot.captureSnapshot", { computedStyles: [] });
  let tree: unknown;
  try {
    tree = await page.send("Accessibility.getFullAXTree", {});
  } finally {
    await page.send("Accessibility.disable").catch(() => undefined);
  }
  const read = readAccessibility(snapshot, tree, request.nodeId);
  if (read === undefined) throw failed("The render window gave no accessibility tree.");
  if (!read.found) throw unknownNode(request.nodeId);
  return { ok: true, rendered: read.rendered, nodes: read.nodes };
}
