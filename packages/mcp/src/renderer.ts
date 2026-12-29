import type { PrintSheet } from "@opendesign/core";

/**
 * The service `screenshot` captures and `get_computed_styles` measures through: in the app, the
 * hidden render window of the main process; in `agentdesign serve`, a headless Chromium; in the
 * tests of this package, a fake.
 */

/** The scales a capture may ask for: image pixels per CSS pixel, fractional or not. */
export const MIN_CAPTURE_SCALE = 0.5;
export const MAX_CAPTURE_SCALE = 3;

/**
 * The long side, in pixels, the tools fit an image in when the agent asks for no other: model APIs
 * shrink or refuse larger ones (Anthropic's refuses more than 2,000 px a side in a request of many
 * images, and more than 8,000 in any), so the agent would pay for pixels it never sees.
 */
export const DEFAULT_CAPTURE_SIZE = 2000;
/** The smallest long side that may be asked for, and the most pixels on a side of any image. */
export const MIN_CAPTURE_SIZE = 64;
export const MAX_CAPTURE_SIDE = 16_384;

/** The image formats of a capture. `jpeg` and `webp` take a quality; `jpeg` has no transparency. */
export const CAPTURE_FORMATS = ["png", "jpeg", "webp"] as const;
export type CaptureFormat = (typeof CAPTURE_FORMATS)[number];
/** The quality of a `jpeg` or a `webp` when none is asked, of 100. */
export const DEFAULT_CAPTURE_QUALITY = 80;

/** The most nodes one `screenshot` captures: an artboard and its variants, with room to spare. */
export const MAX_SCREENSHOT_NODES = 8;

/** `white`: the page's default background, as in the canvas. `transparent`: nothing painted there. */
export type CaptureBackground = "white" | "transparent";

/** A part of a node, in CSS pixels from the top-left corner of its box. */
export type CaptureRegion = { x: number; y: number; width: number; height: number };

/** What a request renders: one artboard of one revision of a document, which nothing changes later. */
export type RenderPage = {
  /** A complete page from `exportRenderPage`: the artboard that holds the node. */
  html: string;
  /**
   * The hashes of the images of the library that artboard shows, from `exportRenderPage` too. The
   * headless renderer serves the page these images and no other; the app's window, whose library
   * holds its one user's images, serves any.
   */
  assets: readonly string[];
};

export type CaptureRequest = RenderPage & {
  /** The node whose box is captured, found in the page by its `data-od-id`. */
  nodeId: string;
  /** The most pixels per CSS pixel, `MIN_CAPTURE_SCALE` to `MAX_CAPTURE_SCALE`. */
  scale: number;
  /** The scale goes down until the image's long side fits in it. Absent: nothing is fitted. */
  maxSize?: number;
  /** Captures this part of the node's box only, clipped to the box. */
  region?: CaptureRegion;
  background: CaptureBackground;
  /** Default `png`. */
  format?: CaptureFormat;
  /** Of a `jpeg` or a `webp`, 1 to 100. */
  quality?: number;
};

/**
 * Why a capture failed. `timeout`: it did not end in the time allowed. `too-large`: the image would
 * pass the pixel limit; nothing was captured. `unknown-node`: the page holds no element for the
 * node. `nothing-to-capture`: the node renders nothing (it or an ancestor is hidden, or it has no
 * area). `region-outside`: the region asked has no part inside the node's box. `render-failed`: the
 * page did not load or the render window failed. `busy`: too many renders wait already; nothing was
 * rendered.
 */
export type CaptureFailureReason =
  | "timeout"
  | "too-large"
  | "unknown-node"
  | "nothing-to-capture"
  | "region-outside"
  | "render-failed"
  | "busy";

export type CaptureFailure = { ok: false; reason: CaptureFailureReason; message: string };

export type CaptureResult =
  | {
      ok: true;
      /** The image of the node's box, or of the region of it, in the format asked. */
      bytes: Uint8Array;
      type: `image/${CaptureFormat}`;
      /** The image's size in pixels: the size captured, in CSS pixels, times `scale`, rounded. */
      width: number;
      height: number;
      /** The scale applied: the one asked, or less to fit `maxSize`. */
      scale: number;
      /** When a region was asked, the part captured: the region clipped to the node's box. */
      region?: CaptureRegion;
    }
  | CaptureFailure;

export type Renderer = {
  /**
   * Renders `request.html` away from the user's screen and captures the node's box. One capture at
   * a time: calls wait their turn. Ends in a bounded time and never rejects.
   */
  capture(request: CaptureRequest): Promise<CaptureResult>;
  /**
   * Renders `request.html` as `capture` does, in the same queue and time limit, and reads what
   * Chrome computed for each node: no image. Fails only as a whole (`timeout`, `render-failed`).
   */
  measure(request: MeasureRequest): Promise<MeasureResult>;
  /**
   * Renders `request.html` as `capture` does, in the same queue and time limit, and reads Chrome's
   * accessibility tree of the page, each entry tied to the node it comes from. Fails only as a
   * whole (`timeout`, `unknown-node`, `render-failed`).
   */
  accessibility(request: AccessibilityRequest): Promise<AccessibilityResult>;
  /**
   * Renders `request.html` as `capture` does, in the same queue and time limit, and prints it as a
   * PDF: a page for each sheet, of the size of its node's box. Fails only as a whole.
   */
  print(request: PrintRequest): Promise<PrintResult>;
};

/** The most CSS pixels on a side of a page: 14,400 points, past which PDF readers show none. */
export const MAX_PRINT_SIDE = 19_200;

/** What `export_file` asks of a page of `exportPrintPage`, with the sheets it gave. */
export type PrintRequest = RenderPage & { sheets: readonly PrintSheet[] };

export type PrintResult =
  | {
      ok: true;
      bytes: Uint8Array;
      /** The size of each page, in order, in CSS pixels: 96 of them make an inch. */
      pages: { width: number; height: number }[];
    }
  | CaptureFailure;

/** What `get_accessibility_tree` asks of one render page. */
export type AccessibilityRequest = RenderPage & {
  /** The node whose part of the tree is wanted, found in the page by its `data-od-id`. */
  nodeId: string;
};

/** One node of Chrome's accessibility tree (CDP's `AXNode`), as the render window reads it. */
export type AccessibilityNode = {
  /** Its ID in the tree, unique in one answer. */
  id: string;
  /** Chrome's role: `heading`, `button`, `StaticText`, `none` for an ignored node… */
  role: string;
  /** Its accessible name, `""` when it has none. */
  name: string;
  /** Chrome leaves it out of what assistive technology sees: its children stand in its place. */
  ignored: boolean;
  /** The IDs of its children, in order. */
  children: string[];
  /**
   * The document node it comes from: the element's `data-od-id`, or for a run of text, that of
   * the element holding it. `null` for what comes from no node (the page, the scene's wrappers).
   */
  nodeId: string | null;
  /** It comes from the asked node or from inside it. */
  inside: boolean;
};

export type AccessibilityResult =
  | {
      ok: true;
      /** False when the asked node has no layout box (it or an ancestor is hidden). */
      rendered: boolean;
      /** Every node of the page's tree; the first is its root. */
      nodes: AccessibilityNode[];
    }
  | CaptureFailure;

/** What `get_computed_styles` asks of one render page: the nodes to measure in it. */
export type MeasureRequest = RenderPage & {
  /** The nodes to measure, found in the page by their `data-od-id`. */
  nodeIds: string[];
  /** CSS longhands whose computed value is read for every node, in this order. */
  properties: string[];
};

/** What Chrome computed for one element: its layout box, its scroll and client sizes, its styles. */
export type MeasuredElement = {
  /** The border box, as `getBoundingClientRect` gives it, in CSS pixels of the page. */
  box: { x: number; y: number; width: number; height: number };
  /** `scrollWidth` and `scrollHeight`: the size of its content, overflow included. */
  scrollWidth: number;
  scrollHeight: number;
  /** `clientWidth` and `clientHeight`: the size of its padding box, without scrollbars. */
  clientWidth: number;
  clientHeight: number;
  /**
   * `clientLeft` and `clientTop`: the widths of its left and top borders, where its padding box
   * (the origin of `scrollWidth` and `scrollHeight`) starts within `box`.
   */
  clientLeft: number;
  clientTop: number;
  /**
   * `offsetLeft` and `offsetTop`, in its offset parent, `offsetWidth` and `offsetHeight`: the border
   * box as laid out, before any transform, in whole pixels. Of an inline box broken over several
   * lines, the corner is that of its first line, the size that of the box around them all.
   */
  offsetLeft: number;
  offsetTop: number;
  offsetWidth: number;
  offsetHeight: number;
  /** The computed value of each asked property, by name. */
  styles: Record<string, string>;
};

export type MeasureResult =
  | {
      ok: true;
      /**
       * One entry per asked node, in order: `null` for a node that has no layout box (it or an
       * ancestor is hidden) or no element in the page.
       */
      elements: (MeasuredElement | null)[];
    }
  | CaptureFailure;
