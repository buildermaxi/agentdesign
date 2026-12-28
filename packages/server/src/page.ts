import type {
  AccessibilityRequest,
  AccessibilityResult,
  CaptureFailure,
  CaptureRequest,
  CaptureResult,
  MeasureRequest,
  MeasureResult,
} from "@opendesign/mcp";
import {
  borderBox,
  boxModelFailure,
  captureFailure,
  nodeSelector,
  overhang,
  planCapture,
  READY_EXPRESSION,
  readAccessibility,
  readCapture,
  readElementId,
  readReady,
  readSnapshot,
  snapshotParams,
} from "./capture.ts";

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
  // The document's root only: a whole tree as deep as a document can be overflows CDP's reply.
  const root = readElementId(
    ((await page.send("DOM.getDocument", { depth: 0 })) as { root?: unknown } | null)?.root,
  );
  const find = async (selector: string | undefined) =>
    root === undefined || selector === undefined
      ? undefined
      : readElementId(await page.send("DOM.querySelector", { nodeId: root, selector }));
  const element = await find(nodeSelector(request.nodeId));
  if (element === undefined) throw unknownNode(request.nodeId);
  const measure = async () => {
    let answer: unknown;
    try {
      answer = await page.send("DOM.getBoxModel", { nodeId: element });
    } catch (error) {
      throw new RenderError(boxModelFailure(error, page.alive()));
    }
    const measured = borderBox(answer);
    if (measured === undefined) throw failed("The render window gave no box for the node.");
    return measured;
  };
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
