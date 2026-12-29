import type { NodeId } from "@opendesign/core";
import { Frame, type LucideIcon, MousePointer2 } from "lucide-preact";
import { type Camera, type Point, type Rect, rectToScreen, type Size, toScreen } from "./camera.ts";
import { iconPath } from "./canvas-icon.ts";
import { ICON_STROKE_PX } from "./icon.tsx";

/**
 * What the HUD draws over the scene, in one pass: artboard names and sizes, the agents at work
 * on them, the hover outline, the selection's outlines and size label, the marquee, and the caret and selection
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
  /** The artboards agents work on, each with their names. */
  working: readonly { id: NodeId; agents: readonly string[] }[];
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
  /** The labels' font family (`createLabelFont`); `null` while it loads: they are left out. */
  font: string | null;
};

/** The roles of the stylesheet's palette the HUD draws with. */
export const HUD_ROLES = {
  selection: "--od-ui-accent",
  /** Snap guides and spacing handles: a color nothing else on the HUD uses. */
  guide: "--od-ui-guide",
  onGuide: "--od-ui-on-guide",
  /** An artboard's name, its size, the icon before them, and the name of a selected one. */
  name: "--od-ui-text-secondary",
  size: "--od-ui-text-muted",
  icon: "--od-ui-icon",
  selectedName: "--od-ui-accent-text",
  /** Who works on an artboard: the mark, the text, and the label they are on. */
  agent: "--od-ui-agent",
  agentBehind: "--od-ui-agent-behind",
  agentText: "--od-ui-accent-text",
  agentLabel: "--od-ui-surface",
  agentBorder: "--od-ui-border",
  refused: "--od-ui-refused",
  handle: "--od-ui-handle",
  /** The text of a label, on the selection's color or on a refusal's. */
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
/** A label's text, and an artboard's name and size. */
const LABEL_FONT = "600 12px";
const NAME_FONT = "600 13px";
const SIZE_FONT = "13px";
/** How long the labels wait for their font: as long as Chrome hides a text that waits for its own. */
const LABEL_FONT_WAIT_MS = 3000;
/** The line of an artboard's name, and how far above the artboard it is. */
const NAME_HEIGHT_PX = 16;
const NAME_GAP_PX = 14;
/** From the top of a line of text to its baseline. */
const NAME_BASELINE_PX = 12.5;
const NAME_ICON_PX = 15;
const NAME_ICON_GAP_PX = 6;
const SIZE_GAP_PX = 9;
/** Who works on an artboard, at its top right corner. */
const AGENT_HEIGHT_PX = 26;
const AGENT_GAP_PX = 9;
const AGENT_PADDING_PX = 11;
const AGENT_MARK_PX = 14;
const AGENT_MARK_GAP_PX = 6;
/** The least of a name that is worth showing beside who works there. */
const MIN_NAME_PX = 48;
/** The side of the grid Lucide draws on. */
const ICON_GRID_PX = 24;
/** Longest agent name drawn, in characters: names are self-reported. */
const MAX_AGENT_NAME = 40;

/**
 * The font family of the labels, the interface's own, read on the HUD's `canvas`. A canvas draws with the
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
      font = view?.getComputedStyle(canvas).fontFamily || "sans-serif";
      // One file for every weight and size.
      const any = `${SIZE_FONT} ${font}`;
      ready = fonts?.check(any) ?? true;
      if (!ready) {
        fonts.load(any).then(done, done);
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
  context.textBaseline = "alphabetic";

  const label: typeof pill = (...args) => {
    if (view.font === null) return;
    context.font = `${LABEL_FONT} ${view.font}`;
    pill(...args);
  };

  const labels: NameLabel[] = [];
  if (view.font !== null) {
    const atWork = new Map(view.working.map(({ id, agents }) => [id, agents]));
    for (const artboard of view.artboards) {
      const box = rectToScreen(camera, artboard.box);
      const agents = atWork.get(artboard.id);
      // Who works there keeps its place: the name gets what is left, or the line below.
      const taken = agents === undefined ? 0 : agentLabelWidth(context, agents, view.font) + 8;
      const above = taken > 0 && box.width - taken < MIN_NAME_PX;
      const room = Math.max(box.width - (above ? 0 : taken), 0);
      const rect = drawName(context, artboard, box, room, view);
      if (rect !== null) labels.push({ id: artboard.id, rect });
      if (agents !== undefined) drawAgents(context, agents, box, above, view);
    }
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
      bounds.y + bounds.height + 8,
      "center",
      colors.selection,
      colors.label,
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
      rect.y + rect.height / 2 - LABEL_HEIGHT_PX / 2,
      "center",
      colors.guide,
      colors.onGuide,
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

/** A label's box. */
const LABEL_HEIGHT_PX = 21;
const LABEL_PADDING_PX = 8;

/** A label in `labelColor` on a rounded box of `color`, anchored at the top at `x` and `y`. */
function pill(
  context: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  align: "center" | "left",
  color: string,
  labelColor: string,
): void {
  const width = context.measureText(text).width + 2 * LABEL_PADDING_PX;
  const left = align === "center" ? x - width / 2 : x;
  context.fillStyle = color;
  context.beginPath();
  context.roundRect(left, y, width, LABEL_HEIGHT_PX, 5);
  context.fill();
  context.fillStyle = labelColor;
  context.fillText(text, left + LABEL_PADDING_PX, y + LABEL_HEIGHT_PX - 6.5);
}

/**
 * An artboard's icon, name and size above its top left corner, in at most `room` pixels: the size
 * goes first when they do not fit. Gives where the name is, `null` out of the viewport. Text is slow
 * to measure and a page can have hundreds of artboards, so none is where none would show.
 */
function drawName(
  context: CanvasRenderingContext2D,
  artboard: HudView["artboards"][number],
  box: Rect,
  room: number,
  { colors, font, size: viewport }: HudView,
): Rect | null {
  const top = box.y - NAME_GAP_PX - NAME_HEIGHT_PX;
  if (box.x > viewport.width || box.x + room < 0) return null;
  if (top > viewport.height || top + NAME_HEIGHT_PX < 0) return null;
  if (room < NAME_ICON_PX) return { x: box.x, y: top, width: room, height: NAME_HEIGHT_PX };
  const baseline = top + NAME_BASELINE_PX;
  const { name, selected } = artboard;
  const size = `${formatLength(artboard.box.width)} × ${formatLength(artboard.box.height)}`;
  context.save();
  context.beginPath();
  context.rect(box.x, top - 2, room, NAME_HEIGHT_PX + 6);
  context.clip();
  context.strokeStyle = selected ? colors.selectedName : colors.icon;
  drawIcon(context, Frame, { x: box.x, y: top + 0.5 }, NAME_ICON_PX, "stroke");
  const start = box.x + NAME_ICON_PX + NAME_ICON_GAP_PX;
  context.font = `${NAME_FONT} ${font}`;
  context.fillStyle = selected ? colors.selectedName : colors.name;
  context.fillText(name, start, baseline);
  const end = start + context.measureText(name).width;
  context.font = `${SIZE_FONT} ${font}`;
  if (end + SIZE_GAP_PX + context.measureText(size).width <= box.x + room) {
    context.fillStyle = colors.size;
    context.fillText(size, end + SIZE_GAP_PX, baseline);
  }
  context.restore();
  return { x: box.x, y: top, width: Math.min(end - box.x, room), height: NAME_HEIGHT_PX };
}

/** "Codex is editing", "Codex, Claude Code are editing". */
export function agentsAtWork(agents: readonly string[]): string {
  const names = agents.map((agent) =>
    agent.length > MAX_AGENT_NAME ? `${agent.slice(0, MAX_AGENT_NAME)}…` : agent,
  );
  return `${names.join(", ")} ${names.length === 1 ? "is" : "are"} editing`;
}

function agentLabelWidth(
  context: CanvasRenderingContext2D,
  agents: readonly string[],
  font: string,
): number {
  context.font = `${NAME_FONT} ${font}`;
  const text = context.measureText(agentsAtWork(agents)).width;
  return text + 2 * AGENT_PADDING_PX + AGENT_MARK_PX + AGENT_MARK_GAP_PX;
}

/** Who works on the artboard in `box`: at its top right corner, or `above` its name. */
function drawAgents(
  context: CanvasRenderingContext2D,
  agents: readonly string[],
  box: Rect,
  above: boolean,
  { colors, font }: HudView,
): void {
  const width = agentLabelWidth(context, agents, font ?? "");
  const left = above ? box.x : box.x + box.width - width;
  const bottom = box.y - (above ? NAME_GAP_PX + NAME_HEIGHT_PX + 6 : AGENT_GAP_PX);
  const top = bottom - AGENT_HEIGHT_PX;
  context.fillStyle = colors.agentLabel;
  context.strokeStyle = colors.agentBorder;
  context.lineWidth = 1;
  context.beginPath();
  context.roundRect(left + 0.5, top + 0.5, width - 1, AGENT_HEIGHT_PX - 1, AGENT_HEIGHT_PX / 2);
  context.fill();
  context.stroke();
  const mark = { x: left + AGENT_PADDING_PX, y: top + (AGENT_HEIGHT_PX - AGENT_MARK_PX) / 2 };
  const each = AGENT_MARK_PX * 0.72;
  const behind = { x: mark.x + AGENT_MARK_PX - each, y: mark.y + AGENT_MARK_PX - each };
  context.fillStyle = colors.agentBehind;
  drawIcon(context, MousePointer2, behind, each, "fill");
  context.fillStyle = colors.agent;
  drawIcon(context, MousePointer2, mark, each, "fill");
  context.fillStyle = colors.agentText;
  context.fillText(
    agentsAtWork(agents),
    mark.x + AGENT_MARK_PX + AGENT_MARK_GAP_PX,
    top + AGENT_HEIGHT_PX / 2 + 4.5,
  );
}

/** A Lucide icon of `size` pixels, its lines as `Icon` draws them or filled, in the color set. */
function drawIcon(
  context: CanvasRenderingContext2D,
  icon: LucideIcon,
  at: Point,
  size: number,
  how: "stroke" | "fill",
): void {
  const path = iconPath(icon);
  if (path === null) return;
  const scale = size / ICON_GRID_PX;
  context.save();
  context.translate(at.x, at.y);
  context.scale(scale, scale);
  if (how === "fill") context.fill(path);
  else {
    context.lineWidth = ICON_STROKE_PX / scale;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.stroke(path);
  }
  context.restore();
}
