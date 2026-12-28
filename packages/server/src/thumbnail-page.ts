import {
  type Document,
  exportRenderPage,
  getChildren,
  getPages,
  openDocument,
} from "@opendesign/core";
import type { CaptureRegion, RenderPage } from "@opendesign/mcp";

/** What the thumbnail of a design shows, for the app's Home (#166) and for a browser's (#266). */

/** The largest side of a thumbnail, in pixels. */
export const THUMBNAIL_SIDE = 480;
/** A thumbnail shows at most this many times its width of a tall artboard: its top. */
export const THUMBNAIL_MAX_RATIO = 2.5;

/** The artboard a design's thumbnail shows: the first of its first page that has one. */
export function thumbnailArtboard(doc: Document): string | undefined {
  const [page] = getPages(doc);
  return page === undefined ? undefined : getChildren(doc, page)[0];
}

export type ThumbnailPage = {
  page: RenderPage;
  /** The node to capture. */
  nodeId: string;
  /** The top of it, when it is taller than a thumbnail shows. */
  region?: CaptureRegion;
};

/** What to render for the thumbnail of the design `text`; `null` when it has none. */
export function thumbnailPage(text: string): ThumbnailPage | null {
  const opened = openDocument(text);
  if (!opened.ok) return null;
  const { document } = opened;
  const nodeId = thumbnailArtboard(document);
  if (nodeId === undefined) return null;
  const exported = exportRenderPage(document, nodeId);
  if (!exported.ok) return null;
  const page = { html: exported.html, assets: exported.assets };
  const width = Number(/^(\d+(?:\.\d+)?)px$/.exec(document.nodes[nodeId]?.styles.width ?? "")?.[1]);
  if (!(width >= 1)) return { page, nodeId };
  const region = { x: 0, y: 0, width, height: Math.ceil(width * THUMBNAIL_MAX_RATIO) };
  return { page, nodeId, region };
}
