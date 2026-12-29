/**
 * The camera's math, pure: no DOM. Scene coordinates are the CSS pixels of the scene as laid out;
 * screen coordinates are the CSS pixels of the viewport, from its top-left corner. A point of the
 * scene shows at `scene * zoom + (x, y)`.
 */

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type Camera = { x: number; y: number; zoom: number };

/** The widest and the closest view: 2% and 6400%. */
export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 64;

/** Margins left around what a fit shows, in screen pixels: `x` at each side, `y` above and below. */
export const FIT_PADDING_PX = { x: 50, y: 10 } as const;

/** What floats over each edge of the viewport, in screen pixels. */
export type Insets = { left: number; right: number; top: number; bottom: number };

/** The least that floating panels must leave for a view to be made in what they leave. */
const MIN_FREE_PX = 160;

/** What `before` and `after` leave of `length`, and where it starts. */
function freeAlong(length: number, before: number, after: number): { at: number; length: number } {
  const left = length - before - after;
  return left < MIN_FREE_PX ? { at: 0, length } : { at: before, length: left };
}

/**
 * The part of a viewport of `size` that nothing floats over: what a view is made in. In a window so
 * small that nearly nothing is left on an axis, all of that axis: panels then cover some of it.
 */
export function freeRect(size: Size, insets: Insets): Rect {
  const across = freeAlong(size.width, insets.left, insets.right);
  const down = freeAlong(size.height, insets.top, insets.bottom);
  return { x: across.at, y: down.at, width: across.length, height: down.length };
}

export const IDENTITY: Camera = { x: 0, y: 0, zoom: 1 };

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

export function toScreen(camera: Camera, point: Point): Point {
  return { x: point.x * camera.zoom + camera.x, y: point.y * camera.zoom + camera.y };
}

export function toScene(camera: Camera, point: Point): Point {
  return { x: (point.x - camera.x) / camera.zoom, y: (point.y - camera.y) / camera.zoom };
}

export function rectToScreen(camera: Camera, rect: Rect): Rect {
  return {
    x: rect.x * camera.zoom + camera.x,
    y: rect.y * camera.zoom + camera.y,
    width: rect.width * camera.zoom,
    height: rect.height * camera.zoom,
  };
}

export function rectToScene(camera: Camera, rect: Rect): Rect {
  const { x, y } = toScene(camera, rect);
  return { x, y, width: rect.width / camera.zoom, height: rect.height / camera.zoom };
}

/** The camera at `zoom` (clamped), with the scene point under screen point `at` left in place. */
export function zoomTo(camera: Camera, at: Point, zoom: number): Camera {
  const next = clampZoom(zoom);
  const anchor = toScene(camera, at);
  return { x: at.x - anchor.x * next, y: at.y - anchor.y * next, zoom: next };
}

/** Zooms by `factor` around screen point `at`, within the zoom limits. */
export function zoomAt(camera: Camera, at: Point, factor: number): Camera {
  return zoomTo(camera, at, camera.zoom * factor);
}

/** Moves the view: the scene moves by `dx`, `dy` screen pixels. */
export function panBy(camera: Camera, dx: number, dy: number): Camera {
  return { x: camera.x + dx, y: camera.y + dy, zoom: camera.zoom };
}

/** What is left of `length` between two margins. */
const room = (length: number, margin: number) => Math.max(length - 2 * margin, 1);

/**
 * The camera that shows `rect` (scene) whole and centered in `area` of the viewport, with at least
 * `padding` screen pixels around it, zoomed at most to `maxZoom`.
 */
export function fitRect(
  rect: Rect,
  area: Rect,
  { padding = FIT_PADDING_PX, maxZoom = MAX_ZOOM }: { padding?: Point; maxZoom?: number } = {},
): Camera {
  const zoom = clampZoom(
    Math.min(
      room(area.width, padding.x) / Math.max(rect.width, 1),
      room(area.height, padding.y) / Math.max(rect.height, 1),
      maxZoom,
    ),
  );
  return {
    x: area.x + area.width / 2 - (rect.x + rect.width / 2) * zoom,
    y: area.y + area.height / 2 - (rect.y + rect.height / 2) * zoom,
    zoom,
  };
}

/** The translation rounded to the physical pixel, so a camera at rest shows crisp edges. */
export function roundToPixel(camera: Camera, devicePixelRatio: number): Camera {
  const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1;
  return {
    x: Math.round(camera.x * ratio) / ratio,
    y: Math.round(camera.y * ratio) / ratio,
    zoom: camera.zoom,
  };
}

/**
 * The camera a fraction `t` of the way from `from` to `to`: zoom and translation each linear, as
 * the compositor interpolates the two `matrix3d`. A screen point that both keep on the same scene
 * point (a zoom at the cursor) stays on it all the way.
 */
export function interpolate(from: Camera, to: Camera, t: number): Camera {
  const mix = (a: number, b: number) => a + (b - a) * t;
  return { x: mix(from.x, to.x), y: mix(from.y, to.y), zoom: mix(from.zoom, to.zoom) };
}

export function cameraMatrix({ x, y, zoom }: Camera): string {
  return `matrix3d(${zoom}, 0, 0, 0, 0, ${zoom}, 0, 0, 0, 0, 1, 0, ${x}, ${y}, 0, 1)`;
}

export function sameCamera(a: Camera, b: Camera): boolean {
  return a.x === b.x && a.y === b.y && a.zoom === b.zoom;
}

/** The smallest rectangle holding every one of `rects`, or `null` for none. */
export function unionRect(rects: Iterable<Rect>): Rect | null {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of rects) {
    left = Math.min(left, rect.x);
    top = Math.min(top, rect.y);
    right = Math.max(right, rect.x + rect.width);
    bottom = Math.max(bottom, rect.y + rect.height);
  }
  if (left > right) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The rectangle between two corners, in any order. */
export function rectBetween(a: Point, b: Point): Rect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

/** Left and top edges in, right and bottom out: a point on a shared edge hits one box only. */
export function contains(rect: Rect, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.y >= rect.y &&
    point.x < rect.x + rect.width &&
    point.y < rect.y + rect.height
  );
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

export function containsRect(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/** The overlap of two rectangles; empty (zero size) when they do not overlap. */
export function intersection(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return { x, y, width: Math.max(0, right - x), height: Math.max(0, bottom - y) };
}
