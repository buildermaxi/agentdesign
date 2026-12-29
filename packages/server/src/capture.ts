import { NODE_ID_ATTRIBUTE, readImageHeader } from "@opendesign/core";
import {
  type AccessibilityNode,
  type CaptureFailure,
  type CaptureFailureReason,
  type CaptureFormat,
  type CaptureRegion,
  type CaptureRequest,
  type CaptureResult,
  MAX_CAPTURE_SIDE,
  MAX_PRINT_SIDE,
  type MeasuredElement,
} from "@opendesign/mcp";

/**
 * What the hidden render window needs that touches no Electron: its CSP, its limits, and the
 * reading of what CDP answers, which is checked like anything else from outside.
 */

/**
 * The render window's CSP, served as a header with its page: stricter than the editor's. No
 * `script-src` at all, so `default-src 'none'` refuses every script; images from the library only.
 * `style-src 'self'` and `font-src 'self'` are for the one stylesheet of font faces the app
 * generates and serves on the window's own origin, and its font files (#70): no `<style>`, no
 * other origin.
 */
export const RENDER_CONTENT_SECURITY_POLICY =
  "default-src 'none'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src asset:; " +
  "font-src 'self'";

/**
 * The most pixels of one image; `MAX_CAPTURE_SIDE` is the most on a side. Measured on Electron 45
 * under `xvfb-run`: a 100-megapixel capture takes about 1.4 s and 400 MB of bitmap, 288 megapixels about 4 s. At 32
 * megapixels (a 1440×5000 page at scale 2 is 29), a capture stays under a second and its PNG is a
 * size an agent can read.
 */
export const MAX_CAPTURE_PIXELS = 32 * 1024 * 1024;

/**
 * The most pixels on a side of a WebP, a limit of the format: one pixel more, and Chrome answers
 * with no image at all (measured on Electron 45).
 */
export const MAX_WEBP_SIDE = 16_383;

/** A capture ends with a result within this time, or with `timeout`. */
export const CAPTURE_TIMEOUT_MS = 20_000;

/**
 * A queued capture with less time left than this never starts: it could not end in time, and
 * starting it would open a window only to discard it.
 */
export const CAPTURE_START_MARGIN_MS = 100;

/**
 * The one expression the render window evaluates, through CDP: constant, never built from the
 * document. It resolves once fonts are ready and every image is decoded or has failed, those of
 * `background-image` too: the page's `load` does not wait for them, and a capture made before they
 * come shows none and says nothing (#264).
 */
export const READY_EXPRESSION = `(async () => {
  // Laid out first: a font face starts loading when layout needs it, and only then does
  // \`document.fonts.ready\` wait for it.
  document.documentElement.getBoundingClientRect();
  const backgrounds = new Set(Array.from(document.querySelectorAll("*")).filter(
    // One in a hidden node has no box: Chrome does not load its background, nor does this.
    (element) => element.checkVisibility(),
  ).flatMap(
    (element) => getComputedStyle(element).backgroundImage.match(/asset:\\/\\/[0-9a-f]{64}/g) ?? [],
  ));
  const images = Array.from(backgrounds, (src) => Object.assign(new Image(), { src }));
  await Promise.all([
    document.fonts.ready,
    ...[...document.images, ...images].map((image) => image.decode().catch(() => undefined)),
  ]);
  return true;
})()`;

export function captureFailure(reason: CaptureFailureReason, message: string): CaptureFailure {
  return { ok: false, reason, message };
}

/** A box in CSS pixels. */
export type Box = { x: number; y: number; width: number; height: number };

/** A node ID as the document has them: letters, digits and `-`. */
const NODE_ID = /^[A-Za-z0-9-]+$/;

/**
 * The CSS selector of the element of node `nodeId`, for `DOM.querySelector`, or `undefined` for an
 * ID that is not one: the selector is never built from anything but letters, digits and `-`.
 */
export function nodeSelector(nodeId: string): string | undefined {
  return NODE_ID.test(nodeId) ? `[${NODE_ID_ATTRIBUTE}="${nodeId}"]` : undefined;
}

/**
 * The CDP node of a `DOM.querySelector` answer, or of `DOM.getDocument`'s `root`; `undefined` when
 * there is none (CDP answers `0`) or the answer is not one.
 */
export function readElementId(answer: unknown): number | undefined {
  const id = (answer as { nodeId?: unknown } | null)?.nodeId;
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? id : undefined;
}

/**
 * `undefined` when the CDP evaluation of `READY_EXPRESSION` resolved to `true`; else a
 * `render-failed` failure. CDP resolves, rather than rejects, when the expression throws.
 */
export function readReady(answer: unknown): CaptureFailure | undefined {
  const { result, exceptionDetails } = (answer ?? {}) as {
    result?: { value?: unknown };
    exceptionDetails?: unknown;
  };
  if (exceptionDetails === undefined && result?.value === true) return undefined;
  return captureFailure(
    "render-failed",
    "The render page did not get ready: fonts or images failed.",
  );
}

/**
 * What a rejected `DOM.getBoxModel` means. Chrome computes no box for an element that is not
 * rendered (it, or an ancestor, is hidden): `nothing-to-capture`, but only while the window is
 * `alive`. Any other error, or any error once the window is gone, is `render-failed`.
 */
export function boxModelFailure(error: unknown, alive: boolean): CaptureFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (alive && /could not compute box model/i.test(message)) {
    return captureFailure(
      "nothing-to-capture",
      "The node renders nothing: it or an ancestor is hidden.",
    );
  }
  return captureFailure("render-failed", `The render window failed: ${message}`);
}

/**
 * How far `box` sits left of and above the page, in whole CSS pixels: a capture cannot reach
 * there, so the page is shifted by that much first.
 */
export function overhang(box: Box): { left: number; top: number } {
  return { left: Math.max(0, Math.ceil(-box.x)), top: Math.max(0, Math.ceil(-box.y)) };
}

/**
 * The bounding box of the border quad of a `DOM.getBoxModel` answer (four points, eight numbers):
 * a transformed node gets the box around its quad. `undefined` if the answer is not one.
 */
export function borderBox(answer: unknown): Box | undefined {
  const model = (answer as { model?: { border?: unknown } } | null)?.model;
  const quad = model?.border;
  if (!Array.isArray(quad) || quad.length !== 8) return undefined;
  if (!quad.every((value) => typeof value === "number" && Number.isFinite(value))) return undefined;
  const xs = [quad[0], quad[2], quad[4], quad[6]] as number[];
  const ys = [quad[1], quad[3], quad[5], quad[7]] as number[];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** What a capture takes of the page: the box to clip, in the page, and the scale to apply. */
export type CapturePlan = { ok: true; clip: Box; scale: number; region?: CaptureRegion };

/**
 * What to capture of a node whose border box is `box`: the box, or the part of `request.region`
 * inside it, at the scale asked or less, so that the image's long side fits in `request.maxSize`.
 * `nothing-to-capture` when the box has no area, `region-outside` when the region has no part in
 * it, `too-large` past the limits.
 */
export function planCapture(
  box: Box,
  request: Pick<CaptureRequest, "scale" | "maxSize" | "region" | "format">,
): CapturePlan | CaptureFailure {
  if (!(box.width > 0 && box.height > 0)) return noArea();
  const region = request.region === undefined ? undefined : clipRegion(box, request.region);
  if (region === null) {
    const { x, y, width, height } = request.region as CaptureRegion;
    return captureFailure(
      "region-outside",
      `The region (x ${x}, y ${y}, ${width}×${height}) is outside the node, which is ` +
        `${round(box.width)}×${round(box.height)} CSS pixels: \`x\` and \`y\` count from its ` +
        "top-left corner.",
    );
  }
  const clip =
    region === undefined
      ? box
      : { x: box.x + region.x, y: box.y + region.y, width: region.width, height: region.height };
  const side = request.format === "webp" ? MAX_WEBP_SIDE : MAX_CAPTURE_SIDE;
  const scale =
    request.maxSize === undefined
      ? request.scale
      : Math.min(
          request.scale,
          Math.min(request.maxSize, side) / Math.max(clip.width, clip.height),
        );
  // Only an export has no `maxSize`: its file is of the scale asked, or is not.
  const tooLarge = checkCaptureSize(clip, scale, side, request.maxSize === undefined);
  if (tooLarge !== undefined) return tooLarge;
  return { ok: true, clip, scale, ...(region === undefined ? {} : { region }) };
}

/** A page of a PDF: its size and where the node is in what the page holds, in CSS pixels. */
export type PrintPlan = Box & {
  ok: true;
  /** The size asked of Chrome, in whole points: a little more, for what it rounds. */
  paper: { width: number; height: number };
};

/** `pixels` in whole points, 72 to an inch, and one more. */
const paperPoints = (pixels: number) => Math.ceil((pixels * 72) / 96) + 1;

/** The page of a node whose border box is `box`, in content whose own box is `content`. */
export function planPrint(box: Box, content: Box): PrintPlan | CaptureFailure {
  const { width, height } = box;
  if (!(width > 0 && height > 0)) return noArea();
  if (width > MAX_PRINT_SIDE || height > MAX_PRINT_SIDE) {
    return captureFailure(
      "too-large",
      `A page of ${round(width)}×${round(height)} CSS pixels is too large: a PDF has at most ` +
        `${MAX_PRINT_SIDE} on a side. Export it as an image, or a node inside.`,
    );
  }
  return {
    ok: true,
    x: box.x - content.x,
    y: box.y - content.y,
    width,
    height,
    paper: { width: paperPoints(width), height: paperPoints(height) },
  };
}

const noArea = () =>
  captureFailure("nothing-to-capture", "The node has no area: there is nothing to capture.");

/** The part of `region` inside a box of this size, or `null` when there is none. */
function clipRegion(
  { width, height }: Pick<Box, "width" | "height">,
  region: CaptureRegion,
): CaptureRegion | null {
  const x = Math.max(0, region.x);
  const y = Math.max(0, region.y);
  const right = Math.min(width, region.x + region.width);
  const bottom = Math.min(height, region.y + region.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

/** To a hundredth, for a message. */
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * `too-large` when the image of `clip` at `scale`, its size rounded as Chrome rounds it, passes the
 * limits: `side` pixels on a side, `MAX_CAPTURE_PIXELS` in all.
 */
function checkCaptureSize(
  clip: Box,
  scale: number,
  side: number,
  exported: boolean,
): CaptureFailure | undefined {
  const width = Math.max(1, Math.round(clip.width * scale));
  const height = Math.max(1, Math.round(clip.height * scale));
  if (width > side || height > side || width * height > MAX_CAPTURE_PIXELS) {
    return captureFailure(
      "too-large",
      `A capture of ${width}×${height} pixels is too large: at most ${side} pixels ` +
        `on a side and ${MAX_CAPTURE_PIXELS / (1024 * 1024)} megapixels. Use a smaller scale` +
        (exported
          ? ", or export a node inside."
          : " or `maxSize`, or capture a `region` or a node inside."),
    );
  }
  return undefined;
}

/** The image of a capture, with its type and its size. */
export type CapturedImage = Pick<
  Extract<CaptureResult, { ok: true }>,
  "ok" | "bytes" | "type" | "width" | "height"
>;

/**
 * The image of a `Page.captureScreenshot` answer, with its size read from its header, or a
 * `render-failed` failure if the answer holds no image of the `format` asked.
 */
export function readCapture(
  answer: unknown,
  format: CaptureFormat = "png",
): CapturedImage | CaptureFailure {
  const data = (answer as { data?: unknown } | null)?.data;
  if (typeof data !== "string" || data === "") {
    return captureFailure("render-failed", "The render window returned no image.");
  }
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  const header = readImageHeader(bytes);
  const type = `image/${format}` as const;
  if (!header.ok || header.type !== type) {
    return captureFailure(
      "render-failed",
      `The render window returned something that is not a ${format.toUpperCase()} image.`,
    );
  }
  return { ok: true, bytes, type, width: header.width, height: header.height };
}

/** The computed styles and rects a measurement asks `DOMSnapshot.captureSnapshot` for. */
export function snapshotParams(properties: readonly string[]): {
  computedStyles: string[];
  includeDOMRects: true;
} {
  return { computedStyles: [...properties], includeDOMRects: true };
}

/** A list of numbers, each finite, or `undefined`. */
function numbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.every((each) => typeof each === "number" && Number.isFinite(each))
    ? (value as number[])
    : undefined;
}

/** A list of lists of numbers, or `undefined`. */
function numberLists(value: unknown): number[][] | undefined {
  if (!Array.isArray(value)) return undefined;
  const lists: number[][] = [];
  for (const each of value) {
    const list = numbers(each);
    if (list === undefined) return undefined;
    lists.push(list);
  }
  return lists;
}

/**
 * What `DOMSnapshot.captureSnapshot` (with `snapshotParams(properties)`) says of `nodeIds`, one
 * entry per ID in order: `null` for a node with no element carrying its `data-od-id`, or with no
 * layout box (it or an ancestor is hidden). `undefined` when the answer is not a snapshot. Only
 * the first element with a given ID counts.
 */
export function readSnapshot(
  answer: unknown,
  nodeIds: readonly string[],
  properties: readonly string[],
): (MeasuredElement | null)[] | undefined {
  const { documents, strings } = (answer ?? {}) as { documents?: unknown; strings?: unknown };
  if (!Array.isArray(strings) || !strings.every((each) => typeof each === "string")) {
    return undefined;
  }
  const text = (index: number | undefined): string | undefined =>
    index === undefined ? undefined : (strings as string[])[index];
  const main = (Array.isArray(documents) ? documents[0] : undefined) as
    | { nodes?: { attributes?: unknown }; layout?: Record<string, unknown> }
    | undefined;
  const attributes = numberLists(main?.nodes?.attributes);
  const layout = main?.layout;
  const nodeIndex = numbers(layout?.nodeIndex);
  const styles = numberLists(layout?.styles);
  const bounds = numberLists(layout?.bounds);
  const scrollRects = numberLists(layout?.scrollRects);
  const clientRects = numberLists(layout?.clientRects);
  const offsetRects = numberLists(layout?.offsetRects);
  if (
    attributes === undefined ||
    nodeIndex === undefined ||
    styles === undefined ||
    bounds === undefined ||
    scrollRects === undefined ||
    clientRects === undefined ||
    offsetRects === undefined
  ) {
    return undefined;
  }
  /** The snapshot node of each node ID, the first in document order. */
  const nodeOf = new Map<string, number>();
  attributes.forEach((pairs, node) => {
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      if (text(pairs[i]) !== NODE_ID_ATTRIBUTE) continue;
      const id = text(pairs[i + 1]);
      if (id !== undefined && !nodeOf.has(id)) nodeOf.set(id, node);
    }
  });
  /** The layout entry of each snapshot node, the first one. */
  const layoutOf = new Map<number, number>();
  nodeIndex.forEach((node, entry) => {
    if (!layoutOf.has(node)) layoutOf.set(node, entry);
  });
  const elements: (MeasuredElement | null)[] = [];
  for (const id of nodeIds) {
    const node = nodeOf.get(id);
    const entry = node === undefined ? undefined : layoutOf.get(node);
    if (entry === undefined) {
      elements.push(null);
      continue;
    }
    const box = bounds[entry];
    const values = styles[entry];
    if (box?.length !== 4 || values?.length !== properties.length) return undefined;
    const [x, y, width, height] = box as [number, number, number, number];
    // A node that is not an element (text) has empty rects: it holds no content of its own.
    const scroll = scrollRects[entry] ?? [];
    const client = clientRects[entry] ?? [];
    const offset = offsetRects[entry] ?? [];
    const computed: Record<string, string> = {};
    for (const [i, property] of properties.entries()) {
      const value = text(values[i]);
      if (value === undefined) return undefined;
      computed[property] = value;
    }
    elements.push({
      box: { x, y, width, height },
      scrollWidth: scroll[2] ?? 0,
      scrollHeight: scroll[3] ?? 0,
      clientWidth: client[2] ?? 0,
      clientHeight: client[3] ?? 0,
      clientLeft: client[0] ?? 0,
      clientTop: client[1] ?? 0,
      offsetLeft: offset[0] ?? 0,
      offsetTop: offset[1] ?? 0,
      offsetWidth: offset[2] ?? 0,
      offsetHeight: offset[3] ?? 0,
      styles: computed,
    });
  }
  return elements;
}

/** What `readAccessibility` makes of an accessibility tree and the snapshot of its page. */
export type ReadAccessibility =
  | { found: true; rendered: boolean; nodes: AccessibilityNode[] }
  | { found: false };

/** A string, or `undefined`. */
const string = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * Ties `Accessibility.getFullAXTree`'s answer to the document's nodes through
 * `DOMSnapshot.captureSnapshot`'s (taken on the same page): each AX node's DOM node, by backend ID,
 * gives its `data-od-id`, or for a run of text that of the element holding it. `found: false`
 * when no element carries `nodeId`; `rendered` says whether it has a layout box; `inside` whether
 * an AX node comes from it or from inside it. `undefined` when either answer is not what CDP
 * gives.
 */
export function readAccessibility(
  snapshot: unknown,
  tree: unknown,
  nodeId: string,
): ReadAccessibility | undefined {
  const { documents, strings } = (snapshot ?? {}) as { documents?: unknown; strings?: unknown };
  if (!Array.isArray(strings) || !strings.every((each) => typeof each === "string")) {
    return undefined;
  }
  const text = (index: number | undefined): string | undefined =>
    index === undefined ? undefined : (strings as string[])[index];
  const main = (Array.isArray(documents) ? documents[0] : undefined) as
    | { nodes?: Record<string, unknown>; layout?: Record<string, unknown> }
    | undefined;
  const parents = numbers(main?.nodes?.parentIndex);
  const types = numbers(main?.nodes?.nodeType);
  const backends = numbers(main?.nodes?.backendNodeId);
  const attributes = numberLists(main?.nodes?.attributes);
  const laidOut = numbers(main?.layout?.nodeIndex);
  if (
    parents === undefined ||
    types === undefined ||
    backends === undefined ||
    attributes === undefined ||
    laidOut === undefined ||
    types.length !== parents.length ||
    backends.length !== parents.length ||
    attributes.length !== parents.length
  ) {
    return undefined;
  }
  const idOf = (node: number): string | undefined => {
    const pairs = attributes[node] ?? [];
    for (let i = 0; i + 1 < pairs.length; i += 2) {
      if (text(pairs[i]) === NODE_ID_ATTRIBUTE) return text(pairs[i + 1]);
    }
    return undefined;
  };
  let asked: number | undefined;
  for (let node = 0; node < parents.length && asked === undefined; node++) {
    if (types[node] === ELEMENT_NODE && idOf(node) === nodeId) asked = node;
  }
  if (asked === undefined) return { found: false };
  const snapshotOf = new Map(backends.map((backend, node) => [backend, node]));
  /** Whether each snapshot node is `asked` or inside it, walked up once per node. */
  const insideOf = new Map<number, boolean>();
  const inside = (node: number): boolean => {
    const path: number[] = [];
    let answer = false;
    // Bounded by the node count: parents come before their children in a snapshot.
    for (let at = node; at >= 0 && path.length <= parents.length; at = parents[at] ?? -1) {
      const known = insideOf.get(at);
      if (known !== undefined) {
        answer = known;
        break;
      }
      if (at === asked) {
        answer = true;
        break;
      }
      path.push(at);
    }
    for (const each of path) insideOf.set(each, answer);
    return answer;
  };
  const raw = (tree as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(raw)) return undefined;
  const nodes: AccessibilityNode[] = [];
  for (const each of raw) {
    const entry = (each ?? {}) as Record<string, unknown>;
    const id = string(entry.nodeId);
    const children = entry.childIds ?? [];
    if (
      id === undefined ||
      !Array.isArray(children) ||
      !children.every((c) => typeof c === "string")
    ) {
      return undefined;
    }
    const role = string((entry.role as { value?: unknown } | undefined)?.value) ?? "";
    const name = string((entry.name as { value?: unknown } | undefined)?.value) ?? "";
    const backend = entry.backendDOMNodeId;
    const node = typeof backend === "number" ? snapshotOf.get(backend) : undefined;
    let owner: string | null = null;
    if (node !== undefined) {
      const element = types[node] === TEXT_NODE ? parents[node] : node;
      owner = element === undefined || element < 0 ? null : (idOf(element) ?? null);
    }
    nodes.push({
      id,
      role,
      name,
      ignored: entry.ignored === true,
      children: children as string[],
      nodeId: owner,
      inside: node !== undefined && inside(node),
    });
  }
  return { found: true, rendered: laidOut.includes(asked), nodes };
}

/** DOM node types, as a snapshot gives them. */
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
