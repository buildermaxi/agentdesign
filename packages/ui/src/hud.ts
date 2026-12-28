import type { NodeId } from "@opendesign/core";
import { type Camera, type Point, type Rect, rectToScreen, type Size, toScreen } from "./camera.ts";

/**
 * What the HUD draws over the scene, in one pass: artboard names, the agents' working marks, the
 * hover outline, the selection's outlines and size label, the marquee, and the caret and selection
 * of the text being edited. Everything comes in
 * scene coordinates with the camera of the frame, and is drawn in screen pixels, so lines and
 * labels keep their size at every zoom.
 */
export type HudView = {
  camera: Camera;
  size: Size;
  /** Physical pixels per CSS pixel of the screen: lines are snapped to them, to stay crisp. */
  devicePixelRatio: number;
  artboards: readonly { id: NodeId; name: string; box: Rect; selected: boolean }[];
  working: readonly { box: Rect; agents: readonly string[] }[];
  hover: Rect | null;
  selection: readonly Rect[];
  /** The selection's bounds, labelled with its size; `null` when nothing is selected. */
  selectionBounds: Rect | null;
  /** In screen coordinates: it follows the pointer. */
  marquee: Rect | null;
  /** The resize handles, in screen coordinates. */
  handles: readonly Rect[];
  /** Where a moved or resized box snapped: lines in scene coordinates. */
  guides: readonly { from: Point; to: Point }[];
  /**
   * A reorder in progress: the outline of what is dragged where it would go (`ghost`), the
   * container that takes it, and the line that shows where it lands; in scene coordinates.
   */
  drop: {
    ghost: Rect | null;
    container: Rect | null;
    line: { from: Point; to: Point } | null;
  } | null;
  /** A gap or padding handle under the pointer or dragged, with its value. */
  spacing: { rect: Rect; label: string } | null;
  /** A short message next to the pointer, in screen coordinates: why a drop is refused. */
  message: { text: string; at: Point } | null;
  /**
   * On-canvas text editing: the caret (a box with no width, `null` while it blinks off or text is
   * selected) in the text's `color`, and the boxes of the selected text; in scene coordinates.
   */
  text: { caret: Rect | null; color: string; ranges: readonly Rect[] } | null;
  colors: HudColors;
  /** The labels' font (`createLabelFont`); `null` while it loads: they are left out. */
  font: string | null;
};

/** The roles of the stylesheet's palette the HUD draws with. */
export const HUD_ROLES = {
  selection: "--od-ui-accent",
  working: "--od-ui-working",
  /** Snap guides and spacing handles: a color nothing else on the HUD uses. */
  guide: "--od-ui-guide",
  name: "--od-ui-artboard-name",
  refused: "--od-ui-refused",
  handle: "--od-ui-handle",
  /** The text of a label, on any of the colors above. */
  label: "--od-ui-on-accent",
} as const;

export type HudColors = Readonly<Record<keyof typeof HUD_ROLES, string>>;

/** The HUD's colors in the system's appearance now, from the stylesheet, on the HUD's `canvas`. */
export function readHudColors(canvas: HTMLCanvasElement): HudColors {
  const style = canvas.ownerDocument.defaultView?.getComputedStyle(canvas);
  return Object.fromEntries(
    Object.entries(HUD_ROLES).map(([name, role]) => [
      name,
      style?.getPropertyValue(role).trim() ?? "",
    ]),
  ) as HudColors;
}

/** Where an artboard's name was drawn, in screen coordinates: a click there selects it. */
export type NameLabel = { id: NodeId; rect: Rect };

/** How opaque a fill is over the scene, which shows through it. */
const MARQUEE_OPACITY = 0.08;
const SPACING_OPACITY = 0.18;
const TEXT_SELECTION_OPACITY = 0.3;
/** The caret's width, in CSS pixels of the screen. */
export const CARET_WIDTH_PX = 1;
const LABEL_FONT_PX = 11;
/** How long the labels wait for their font: as long as Chrome hides a text that waits for its own. */
const LABEL_FONT_WAIT_MS = 3000;
const NAME_HEIGHT_PX = 14;
const NAME_GAP_PX = 6;
const WORKING_OFFSET_PX = 3;
/** Longest agent name drawn, in characters: names are self-reported. */
const MAX_AGENT_NAME = 40;

/**
 * The font of the labels, the interface's own, read on the HUD's `canvas`. A canvas draws with the
 * next family at once when a font is not loaded, and is not drawn again: this is `null` until it is,
 * then `loaded` is called. With a file that does not come, it is the next family, as everywhere else.
 */
export function createLabelFont(
  canvas: HTMLCanvasElement,
  loaded: () => void,
): () => string | null {
  const { fonts, defaultView: view } = canvas.ownerDocument;
  let font: string | null = null;
  let ready = false;
  const done = () => {
    ready = true;
    loaded();
  };
  return () => {
    if (font === null) {
      const family = view?.getComputedStyle(canvas).fontFamily;
      font = `${LABEL_FONT_PX}px ${family || "sans-serif"}`;
      ready = fonts?.check(font) ?? true;
      if (!ready) {
        fonts.load(font).then(done, done);
        view?.setTimeout(done, LABEL_FONT_WAIT_MS);
      }
    }
    return ready ? font : null;
  };
}

/** Draws `view` on `context`, whose transform maps CSS pixels to its backing pixels. */
export function drawHud(context: CanvasRenderingContext2D, view: HudView): NameLabel[] {
  const { camera, colors } = view;
  const ratio = view.devicePixelRatio > 0 ? view.devicePixelRatio : 1;
  context.clearRect(0, 0, view.size.width, view.size.height);
  if (view.font !== null) context.font = view.font;
  context.textBaseline = "alphabetic";

  const label: typeof pill = (...args) => {
    if (view.font !== null) pill(...args);
  };

  const labels: NameLabel[] = [];
  for (const artboard of view.font === null ? [] : view.artboards) {
    const box = rectToScreen(camera, artboard.box);
    const width = Math.min(context.measureText(artboard.name).width, Math.max(box.width, 0));
    const rect = {
      x: box.x,
      y: box.y - NAME_GAP_PX - NAME_HEIGHT_PX,
      width,
      height: NAME_HEIGHT_PX,
    };
    context.fillStyle = artboard.selected ? colors.selection : colors.name;
    context.save();
    context.beginPath();
    context.rect(rect.x, rect.y, Math.max(box.width, 0), rect.height + NAME_GAP_PX);
    context.clip();
    context.fillText(artboard.name, rect.x, box.y - NAME_GAP_PX - 3);
    context.restore();
    labels.push({ id: artboard.id, rect });
  }

  for (const mark of view.working) {
    const box = inflate(rectToScreen(camera, mark.box), WORKING_OFFSET_PX);
    outline(context, box, colors.working, 2, ratio);
    const names = mark.agents.map((agent) =>
      agent.length > MAX_AGENT_NAME ? `${agent.slice(0, MAX_AGENT_NAME)}…` : agent,
    );
    label(
      context,
      names.join(", "),
      box.x + box.width,
      box.y - 4,
      "right",
      colors.working,
      colors.label,
    );
  }

  if (view.hover !== null) {
    outline(context, rectToScreen(camera, view.hover), colors.selection, 1, ratio);
  }
  for (const rect of view.selection) {
    outline(context, rectToScreen(camera, rect), colors.selection, 1, ratio);
  }
  if (view.selectionBounds !== null) {
    const bounds = rectToScreen(camera, view.selectionBounds);
    if (view.selection.length > 1) outline(context, bounds, colors.selection, 1, ratio);
    const { width, height } = view.selectionBounds;
    const text = `${formatLength(width)} × ${formatLength(height)}`;
    label(
      context,
      text,
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height + 6,
      "center",
      colors.selection,
      colors.label,
      "top",
    );
  }

  if (view.marquee !== null) {
    veil(context, view.marquee, colors.selection, MARQUEE_OPACITY);
    outline(context, view.marquee, colors.selection, 1, ratio);
  }

  if (view.spacing !== null) {
    const rect = rectToScreen(camera, view.spacing.rect);
    veil(context, rect, colors.guide, SPACING_OPACITY);
    label(
      context,
      view.spacing.label,
      rect.x + rect.width / 2,
      rect.y + rect.height / 2 - 8,
      "center",
      colors.guide,
      colors.label,
      "top",
    );
  }

  if (view.drop !== null) {
    const { ghost, container, line } = view.drop;
    if (container !== null)
      dashed(context, rectToScreen(camera, container), colors.selection, ratio);
    if (ghost !== null) outline(context, rectToScreen(camera, ghost), colors.selection, 1, ratio);
    if (line !== null)
      segment(context, toScreen(camera, line.from), toScreen(camera, line.to), colors.selection, 2);
  }

  for (const guide of view.guides) {
    segment(context, toScreen(camera, guide.from), toScreen(camera, guide.to), colors.guide, 1);
  }

  for (const handle of view.handles) {
    const snap = (value: number) => Math.round(value * ratio) / ratio;
    const x = snap(handle.x);
    const y = snap(handle.y);
    context.fillStyle = colors.handle;
    context.fillRect(x, y, handle.width, handle.height);
    context.strokeStyle = colors.selection;
    context.lineWidth = 1;
    context.strokeRect(x + 0.5, y + 0.5, handle.width - 1, handle.height - 1);
  }

  if (view.text !== null) {
    for (const range of view.text.ranges) {
      veil(context, rectToScreen(camera, range), colors.selection, TEXT_SELECTION_OPACITY);
    }
    if (view.text.caret !== null) {
      // One CSS pixel wide at every zoom, on whole physical pixels.
      const rect = rectToScreen(camera, view.text.caret);
      const snap = (value: number) => Math.round(value * ratio) / ratio;
      context.fillStyle = view.text.color;
      context.fillRect(
        snap(rect.x),
        snap(rect.y),
        CARET_WIDTH_PX,
        snap(rect.y + rect.height) - snap(rect.y),
      );
    }
  }

  if (view.message !== null) {
    label(
      context,
      view.message.text,
      view.message.at.x + 12,
      view.message.at.y + 20,
      "left",
      colors.refused,
      colors.label,
      "top",
    );
  }
  return labels;
}

/** A see-through fill of `color`. */
function veil(context: CanvasRenderingContext2D, rect: Rect, color: string, opacity: number): void {
  context.save();
  context.globalAlpha = opacity;
  context.fillStyle = color;
  context.fillRect(rect.x, rect.y, rect.width, rect.height);
  context.restore();
}

/** A straight line, `width` CSS pixels wide. */
function segment(
  context: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  color: string,
  width: number,
): void {
  context.strokeStyle = color;
  context.lineWidth = width;
  context.beginPath();
  context.moveTo(from.x, from.y);
  context.lineTo(to.x, to.y);
  context.stroke();
}

/** A dashed outline just outside `rect`: the container a drop goes into. */
function dashed(context: CanvasRenderingContext2D, rect: Rect, color: string, ratio: number): void {
  context.save();
  context.setLineDash([4, 3]);
  outline(context, rect, color, 1, ratio);
  context.restore();
}

/** A length of the scene as the size label shows it: at most two decimals. */
export function formatLength(length: number): string {
  return String(Math.round(length * 100) / 100);
}

function inflate(rect: Rect, by: number): Rect {
  return {
    x: rect.x - by,
    y: rect.y - by,
    width: rect.width + 2 * by,
    height: rect.height + 2 * by,
  };
}

/**
 * A rectangle's outline, `width` CSS pixels wide, just outside it: its edges are snapped to the
 * screen's physical pixels first, so a line fills whole pixels instead of blurring over two.
 */
function outline(
  context: CanvasRenderingContext2D,
  rect: Rect,
  color: string,
  width: number,
  ratio: number,
): void {
  const snap = (value: number) => Math.round(value * ratio) / ratio;
  const left = snap(rect.x);
  const top = snap(rect.y);
  const right = snap(rect.x + rect.width);
  const bottom = snap(rect.y + rect.height);
  context.strokeStyle = color;
  context.lineWidth = width;
  context.strokeRect(left - width / 2, top - width / 2, right - left + width, bottom - top + width);
}

/** A label in `labelColor` on a rounded box of `color`, anchored at `x` and `y`. */
function pill(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  align: "center" | "right" | "left",
  color: string,
  labelColor: string,
  from: "top" | "bottom" = "bottom",
): void {
  const padding = 4;
  const height = 16;
  const width = context.measureText(text).width + 2 * padding;
  const left = align === "center" ? x - width / 2 : align === "left" ? x : x - width;
  const top = from === "top" ? y : y - height;
  context.fillStyle = color;
  context.beginPath();
  context.roundRect(left, top, width, height, 3);
  context.fill();
  context.fillStyle = labelColor;
  context.fillText(text, left + padding, top + height - 4);
}
