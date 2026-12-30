import {
  ARTBOARD_GAP_PX,
  artboardPlacer,
  ArtboardWidths,
  assetHash,
  backgroundAssetReferences,
  checkNesting,
  childrenIndex,
  clampSize,
  type CommandName,
  type CommentId,
  type Document,
  type EditedSpan,
  documentInMode,
  dropSlot,
  flowOf,
  formatPx,
  getChildren,
  getDescendants,
  type InsertHtmlOutput,
  layoutModes,
  type LayoutNode,
  ACTIONS,
  type ActionDefinition,
  actionById,
  actionForKey,
  type Platform,
  type RendererActionId,
  sameKey,
  type NodeId,
  type NodeTag,
  nodeNamer,
  noRoomForArtboards,
  type PageId,
  type ParentId,
  type Patch,
  type Position,
  preservesWhiteSpace,
  resolveStyles,
  richTextOf,
  type Tag as TextTag,
  type TagTree,
  type Timers,
  widthNeedsRender,
} from "@opendesign/core";
import { type ArrangeActionId, arrangeDeltas, leastBoxes } from "./arrange.ts";
import { shownAlong } from "./axes.ts";
import { type BoxCache, createBoxCache, type Measure, measureElements } from "./boxes.ts";
import {
  type Camera,
  contains,
  FIT_PADDING_PX,
  fitRect,
  containsRect,
  freeRect,
  type Insets,
  IDENTITY,
  MAX_ZOOM,
  panBy,
  type Point,
  type Rect,
  rectBetween,
  rectToScene,
  rectToScreen,
  roundToPixel,
  sameCamera,
  type Size,
  toScene,
  toScreen,
  unionRect,
  zoomAt,
  zoomTo,
} from "./camera.ts";
import { type CameraView, createCameraView } from "./camera-view.ts";
import {
  type CommentLayer,
  type CommentWork,
  createCommentLayer,
  type ThreadPlace,
  type UndoCommentRun,
} from "./comments.ts";
import { estimateBox, FILTERS_OFF_ZOOM, lodLevel, planCulling, REST_MS } from "./culling.ts";
import {
  hitTest,
  type HitNode,
  hitTrees,
  marqueeHits,
  type PaintEntry,
  paintOrder,
} from "./hit-test.ts";
import {
  type Guide,
  type Handle,
  handleAt,
  handleCursor,
  handleRects,
  inMiddle,
  NUDGE_BIG_PX,
  NUDGE_PX,
  paddingZones,
  gapZones,
  placeResized,
  resizeBox,
  roundBox,
  snapMove,
  snapResize,
  SNAP_DISTANCE_PX,
  SPACING_HIT_PX,
  type SpacingZone,
  topmost,
} from "./gestures.ts";
import {
  createLabelFont,
  drawHud,
  formatLength,
  type HudColors,
  type HudView,
  type NameLabel,
  readHudColors,
} from "./hud.ts";
import { createLayerCard } from "./layer-card.ts";
import {
  type ComputedStyle,
  domMetrics,
  EMPTY_METRICS,
  type MetricsReader,
  type NodeMetrics,
} from "./metrics.ts";
import { OVERLAY_ATTRIBUTE } from "./palette.tsx";
import { imageUrl, type ResourceUrls, SERVER_RESOURCES } from "./resources.ts";
import {
  createImageSizes,
  domImageSize,
  type ImageSize,
  imageStandIn,
  type ReadImageSize,
} from "./image-sizes.ts";
import { createScene, type Scene } from "./scene.ts";
import {
  createTextEditor,
  type TextEditor,
  textLayerStyle,
  type TextPlacement,
} from "./text-editor.ts";
import { baseText, documentSpan, layerCss, type TextToggle, toggleSteps } from "./text-model.ts";
import {
  artboardOf,
  clickTarget,
  escapeSelection,
  pageOf,
  pruneSelection,
  selectable,
  selectAll,
  toggle,
  union,
} from "./selection.ts";
import {
  moveAbsoluteSteps,
  nudgeAbsoluteSteps,
  moveArtboardSteps,
  type MoveKind,
  moveKind,
  resizable,
  resizeSteps,
  type Step,
} from "./translate.ts";

/**
 * The human editor over the scene: the camera, the measured boxes and hit-testing on them, the
 * selection and the HUD. All of it is renderer state, outside the document and its history; the only
 * way it changes the document is `runCommand`, as the human.
 */
export type Editor = {
  /** Brings the scene in line with the document after a change, then what the editor shows. */
  applyPatches(patches: readonly Patch[]): void;
  /** The selected nodes, in the order they were selected. */
  selection(): NodeId[];
  /**
   * Selects `ids`, from outside the canvas (the layers panel): what the canvas could not select
   * (a hidden or locked node, one on another page) is left out.
   */
  select(ids: readonly NodeId[]): void;
  /**
   * Shows `ids` where they are, for the person who asked for it: their page, then the camera on
   * them, selected. Those that cannot be selected are left out: false when none can, and what is
   * shown stays.
   */
  reveal(ids: readonly NodeId[]): boolean;
  /** What is said of one layer goes in it, over the canvas: hidden until `showCardAt`. */
  readonly layerCard: HTMLElement;
  /** Keeps the card beside node `id`, whenever it is in sight; `null`: nothing is said of any. */
  showCardAt(id: NodeId | null): void;
  /** Whether what `reveal` last showed is still what is shown: the person went nowhere since. */
  stillRevealed(): boolean;
  /** Shows the page, the camera and the selection of `was` again: what is left of them. */
  showView(was: ViewState): void;
  /** Shows page `pageId`; ignored if the document has no such page. */
  showPage(pageId: PageId): void;
  /**
   * Node `id`'s border box (scene coordinates) and its computed metrics, as the canvas measures
   * them: `null` when it does not render.
   */
  measure(id: NodeId): { box: Rect; metrics: NodeMetrics } | null;
  /**
   * Node `id`'s computed style on the canvas, what it inherits and its tag's defaults included:
   * `null` while the canvas does not hold it.
   */
  computed(id: NodeId): ComputedStyle | null;
  /** The page shown, or `null` when the document has none. */
  shownPage(): PageId | null;
  /** What is shown now, for another editor of the document to show it again. */
  viewState(): ViewState;
  /** Shows the tokens' values of mode `mode` on the canvas; ignored for a mode the document lacks. */
  showMode(mode: string): void;
  /** The token mode the canvas shows. */
  shownMode(): string;
  /** The artboards agents work on, each with the agents' names. */
  working(): ReadonlyMap<NodeId, readonly string[]>;
  /**
   * What the document's host tells beside the text changed (`working`, `claimedBy`, `commentWork`):
   * the marks, the pins and the open thread follow.
   */
  stateChanged(): void;
  /**
   * Runs a canvas action of the registry, from the menu, its key or the palette: false when it
   * did nothing (a drag in progress, nothing to act on).
   */
  run(action: CanvasActionId): boolean;
  /** True while a text is edited on the canvas. */
  editingText(): boolean;
  /** The tool the next press on the canvas uses: the hand while Space is held. */
  tool(): CanvasTool;
  /** The zoom the camera goes to, `1` for 100%. */
  zoom(): number;
  /** Whether the selection can be aligned or distributed (`action`) now. */
  arrangeable(action: ArrangeActionId): Arrangeable;
  /**
   * Where what is pasted or placed goes (#171): in the selected frame, at its end; after the
   * selection; with none, on the page, right of its artboards. `null` without a page. Read when it
   * is asked for: what is inserted may take a while to be ready. `layers`, copied from a design (#118):
   * an artboard goes on the page, and layers pasted while they are selected themselves go beside
   * them, never inside.
   */
  insertPlace(layers?: PastedLayers): InsertPlace | null;
  /** What is selected, as a copy takes it: none inside another, in the order of the document. */
  copied(): NodeId[];
  /** Deletes those of `ids` that are still there, as one history entry. */
  deleteNodes(ids: readonly NodeId[]): CommandRun;
  /**
   * Inserts images of the library at `place`, in order, as one history entry: at their natural
   * size, scaled down to the width inside the artboard that holds them. They are then selected.
   */
  insertImages(place: InsertPlace, images: readonly InsertedImage[]): CommandRun;
  /** Imports HTML or SVG at `place` (`insertHtml`), as `insertImages`. */
  insertMarkup(place: InsertPlace, markup: InsertedMarkup): InsertedMarkupRun;
  /**
   * Reads, for an insertion to come at `place`, the sizes of the images that make an artboard wide
   * and did not load yet: those of the page and of the HTML `pasted`, whose sources became `added`.
   * `null` when it needs none.
   */
  readImageSizes(
    place: InsertPlace,
    pasted?: { html: string; added: ReadonlyMap<string, string> },
  ): Promise<void> | null;
  /**
   * The images that `nodeIds` and what they hold show, those of `added` aside, that do not load: a
   * reference pasted from another project may name an image that this one's library lacks.
   */
  missingImages(nodeIds: readonly NodeId[], added: ReadonlySet<string>): Promise<string[]>;
  /** Those of `sources`, images of the library, that did not load, or not in time. */
  notLoading(sources: readonly string[]): Promise<string[]>;
  /** Runs `moveNodes` for a panel, as one history entry: what becomes an artboard overlaps none. */
  moveNodes(input: { nodeIds: readonly NodeId[]; parent: ParentId; index: number }): CommandRun;
  /** Asks again for the images that did not load. */
  reloadImages(): void;
  /**
   * Turns culling on from `nodes` nodes on the page (0: always, `Infinity`: never) and builds the
   * page again, keeping the camera. For the measurements and the smoke test.
   */
  setCullingFrom(nodes: number): void;
  /**
   * Drops the interaction in progress (a drag, a resize) without running anything more: its
   * gesture was ended from outside (the document is held, an undo cancelled it).
   */
  interrupt(): void;
  /**
   * False when the open gesture changed nothing worth an entry: a burst of typing back on the text
   * it began with. Its end then commits nothing.
   */
  keepsGesture(): boolean;
  /**
   * Leaves on-canvas text editing, if any: what was typed is in the document (an unfinished
   * composition as the text it shows) and the gesture it was typed in is committed. Called before
   * the document is held, closed or goes away.
   */
  leaveText(): void;
  destroy(): void;
};

/**
 * Where the editor's gestures run: a drag, a resize or a nudge runs its commands with `run`, live,
 * as one gesture of the session that `end` commits (one history entry, one save) or cancels. The
 * app also ends a gesture on its own, after `GESTURE_IDLE_MS` without `touch`.
 */
export type GestureHost = {
  /**
   * Opens a gesture if none is open: from then on agents' writes wait and Undo cancels it, even
   * before it runs anything (a reorder runs its command only at the release).
   */
  begin(): void;
  /** Runs a command as the human within the gesture, opening one if none is open. */
  run(name: CommandName, input: unknown): CommandRun;
  /** Ends the open gesture: `keep` commits it, otherwise it is cancelled. */
  end(keep: boolean): void;
  /** Input in the gesture: it is not idle. */
  touch(): void;
  /** True while a gesture is open. */
  active(): boolean;
  /**
   * The session's Undo or Redo, as the menu runs it: text editing has no history of its own. During
   * a gesture, it cancels the gesture.
   */
  history(kind: "undo" | "redo"): void;
};

/** The outcome of a command the editor runs as the human. */
export type CommandRun = { ok: true; output: unknown } | CommandRefusal;
export type CommandRefusal = { ok: false; reason: string; message: string };

/** The tools of the canvas (#171), as the toolbar shows them. */
export type CanvasTool = "move" | "frame" | "text" | "comment" | "hand";

/**
 * Whether the selection can be aligned: not with too `few` boxes, nor when one is placed by its
 * container's layout (`flow`), whose alignment is what moves it.
 */
export type Arrangeable = "ok" | "few" | "flow";

/** Where something from outside is inserted (#171), in the document as it was when it was asked for. */
export type InsertPlace = {
  page: PageId;
  parent: ParentId;
  /** The child it goes after: `null` for the first place, `undefined` for the last. */
  after: NodeId | null | undefined;
  /** On the page: where its top left corner goes, in scene coordinates; else it is placed. */
  at?: Position;
};
/** Copied layers to paste. `own`: those they were copied from, or that they were last pasted as. */
export type PastedLayers = { artboards: boolean; own: readonly NodeId[] };
/** An image of the library, at its size in pixels. */
export type InsertedImage = { src: string; width: number; height: number };
/** `notAdded`: the sources of its images that could not be added to the library. */
export type InsertedMarkup = { html: string; notAdded: readonly string[] };
export type InsertedMarkupRun =
  | { ok: true; output: Pick<InsertHtmlOutput, "nodeIds" | "diagnostics"> }
  | CommandRefusal;

export type EditorOptions = {
  /** Runs a command as the human. The app saves the change and hands its patches back first. */
  runCommand(name: CommandName, input: unknown): CommandRun;
  /** Measures the mounted elements; the DOM's by default. Tests give boxes of their own. */
  measure?: Measure;
  /** Reads the natural size of an image; as the DOM loads it by default. */
  imageSize?: ReadImageSize;
  /** For the caret and what waits for the canvas to rest; the window's by default. */
  timers?: Timers;
  /** The platform modifier is ⌘ on a Mac, Ctrl elsewhere. Read from the browser by default. */
  isMac?: boolean;
  /** Where gestures run. Without one, each command runs on its own (tests of the editor alone). */
  gesture?: GestureHost;
  /** Reads the computed paddings, borders, limits of a node; the DOM's by default. */
  metrics?: MetricsReader;
  /** Called after the selection changed, with the new one. */
  onSelection?: (ids: readonly NodeId[]) => void;
  /** Called after the page shown changed, once the editor was created. */
  onPageShown?: (pageId: PageId | null) => void;
  /** Called after the mode shown changed because the document's modes changed. */
  onModeShown?: (mode: string) => void;
  /** The nodes each agent said it works on. */
  working?: () => readonly { agent: string; nodeIds: readonly NodeId[] }[];
  /** Called after what `Editor.working` gives may have changed. */
  onWorking?: () => void;
  /** The agent that claimed comment `id` (#202), if one did. */
  claimedBy?: (id: CommentId) => string | undefined;
  /** What can still be undone of the changes made for comment `id` (#206). */
  commentWork?: (id: CommentId) => CommentWork;
  /** Undoes the changes made for comment `id`, as the human. */
  undoComment?: (id: CommentId) => Promise<UndoCommentRun>;
  /**
   * Called when the part of a text selected in the text editor may have changed: `null` for none
   * (a caret, or no text edited).
   */
  onTextSelection?: (selection: SelectedText | null) => void;
  /** Where a comment's thread opens, beside the canvas. */
  thread?: ThreadPlace;
  /** Milliseconds, for the times of the comments. */
  now?: () => number;
  /** Called after the tool changed (`Editor.tool`). */
  onTool?: (tool: CanvasTool) => void;
  /** Called after the zoom changed (`Editor.zoom`). */
  onZoom?: (zoom: number) => void;
  /** Files were dropped on the canvas: `place` is where, `null` where nothing can hold an image. */
  onFiles?: (files: File[], place: InsertPlace | null) => void;
  /**
   * The canvas only shows the document (#266): it pans, zooms, selects and opens comments, and has
   * no handle, no drag, no text editor and no tool that writes.
   */
  readOnly?: boolean;
  /** Where the scene loads its images from; the app's schemes by default. */
  resources?: ResourceUrls;
  /**
   * What floats over the edges of the canvas now (the side panels, the bars): a fit, a zoom from a
   * key and what is shown to the person use the space between. Nothing by default.
   */
  insets?: () => Insets;
  /** What to show first: `Editor.viewState` of an editor of this document, now gone. */
  view?: ViewState;
  /** Nodes on the shown page from which culling is on: `CULLING_MIN_NODES` by default. */
  cullingFrom?: number;
};

/**
 * What a person looks at in a document (#266): none of it is in the file, and each view has its
 * own. What the document no longer holds is left out when it is shown again.
 */
export type ViewState = {
  page: PageId | null;
  mode: string;
  /** Each page seen, with where its camera was. */
  cameras: ReadonlyMap<PageId, Camera>;
  selection: readonly NodeId[];
};

/** Nodes the camera goes to; `ifHidden`: only if it does not show them whole. */
type Revealing = { ids: NodeId[]; ifHidden: boolean };

/** The part `[start, end)` of Text node `nodeId`'s text selected in the text editor. */
export type SelectedText = { nodeId: NodeId; start: number; end: number };

/**
 * On an element outside the canvas whose presses keep the text editor open: the Typography
 * section of the properties panel, which writes to the part of the text selected.
 */
export const KEEPS_TEXT_ATTRIBUTE = "data-od-keeps-text";

/** On the camera container: the LOD level (`lodLevel`) while the page is culled. */
export const LOD_ATTRIBUTE = "data-od-lod";
/** On the camera container: filters are off (`FILTERS_OFF_ZOOM`) while the page is culled. */
export const NO_FILTERS_ATTRIBUTE = "data-od-no-filters";

// The feel: named constants, for the owner to tune by hand.
/** How long the camera takes to reach a zoom asked by the wheel or a pinch. */
export const WHEEL_ZOOM_MS = 90;
/** How long the camera takes to reach a view asked by a menu item. */
export const COMMAND_ZOOM_MS = 200;
/** Zoom per wheel pixel: the zoom is multiplied by `exp(-deltaY × speed)`. */
export const WHEEL_ZOOM_SPEED = 0.01;
/** The most one wheel event zooms, in wheel pixels: a mouse notch is much more than a pinch step. */
export const WHEEL_ZOOM_MAX_DELTA = 25;
/** Zoom In and Zoom Out multiply or divide the zoom by this. */
export const ZOOM_STEP = 2;
/** A page shown for the first time fits in the window, but zooms in no closer than 100%. */
export const OPEN_MAX_ZOOM = 1;
/** Pointer travel, in screen pixels, below which a press is a click rather than a drag. */
export const CLICK_TOLERANCE_PX = 3;
/** How long the caret of the text being edited stays shown, then hidden, while nothing is typed. */
export const CARET_BLINK_MS = 530;
/** The distance between two dots of the canvas (`.od-dots`), in pixels of the screen. */
const DOTS_PX = 20;
/** How far `offset` is past the last dot before it. */
const pastDot = (offset: number) => ((offset % DOTS_PX) + DOTS_PX) % DOTS_PX;
const NO_INSETS: Insets = { left: 0, right: 0, top: 0, bottom: 0 };
/** A wheel line, in pixels. */
const LINE_PX = 16;
/** The library image an `img` of pasted HTML shows. */
const IMAGE_SOURCE = /\bsrc\s*=\s*["']?(asset:\/\/[0-9a-f]{64})/gi;

type Drag =
  | { kind: "pan"; pointerId: number; last: Point }
  /** A press of the `T` tool: the text is created at the release, where it was pressed. */
  | { kind: "create"; pointerId: number; at: Point; tool: "text" | "comment" }
  /** A drag of the `F` tool: the frame is created at the release, as it was drawn. */
  | {
      kind: "frame";
      pointerId: number;
      /** Where it started, in scene coordinates. */
      origin: Point;
      start: Point;
      moved: boolean;
    }
  | {
      kind: "marquee";
      pointerId: number;
      /** Where it started, in scene coordinates: it stays on the scene if the camera moves. */
      origin: Point;
      start: Point;
      moved: boolean;
      /** What stays selected under it: the selection before, with Shift. */
      base: NodeId[];
    }
  | {
      kind: "press";
      pointerId: number;
      start: Point;
      moved: boolean;
      /** A node of a multiple selection pressed without Shift: it alone is selected on release. */
      single: NodeId | null;
      /** The node pressed: a drag moves it, with the selected nodes that move as it does. */
      target: NodeId;
      /** Alt at the press: the drag moves copies. */
      duplicate: boolean;
    }
  | {
      kind: "move";
      pointerId: number;
      /** Where the drag started, in scene coordinates. */
      origin: Point;
      mode: MoveKind;
      /** What moves, its ancestors excluded, in document order. */
      ids: NodeId[];
      /** Each one's box when the drag started. */
      starts: Map<NodeId, Rect>;
      /** The artboards' positions when the drag started. */
      positions: Map<NodeId, Position>;
      metrics: Map<NodeId, NodeMetrics>;
      /** Each one's styles when the drag started: each step is computed from them. */
      styles: Map<NodeId, Readonly<Record<string, string>>>;
      /** Each one's properties the drag set so far: the only ones it puts back. */
      owned: Map<NodeId, Set<string>>;
      /** The union of the start boxes. */
      bounds: Rect;
      /** The shift of the boxes now, snapped. */
      delta: Point;
      guides: Guide[];
      drop: Drop | null;
      /** Alt on a reorder: copies are made only where it lands, at the release. */
      copy: boolean;
    }
  | {
      kind: "resize";
      pointerId: number;
      id: NodeId;
      handle: Handle;
      origin: Point;
      start: Rect;
      position: Position | null;
      /** The node's styles when the resize began: each step is computed from them. */
      styles: Readonly<Record<string, string>>;
      /** The properties the resize set so far: the only ones it puts back. */
      owned: Set<string>;
      metrics: NodeMetrics;
      box: Rect;
      guides: Guide[];
    }
  | {
      kind: "spacing";
      pointerId: number;
      id: NodeId;
      /** The handle pressed, where it was then: `currentSpacing` says where it is. */
      handle: SpacingHandle;
      origin: Point;
      /** The gap or padding when the drag started, and now. */
      start: number;
      value: number;
    };

/** A gap or padding handle of frame `id`, as it was laid out when it was read. */
type SpacingHandle = {
  id: NodeId;
  zone: SpacingZone;
  /** The gap or padding, in pixels. */
  value: number;
  /** The two items a gap is between, in document order: which gap it is. `null` for a padding. */
  between: readonly [NodeId, NodeId] | null;
};

/** The `Text` node being edited on the canvas. */
type TextEdit = {
  id: NodeId;
  layer: TextEditor;
  /**
   * A text the `T` tool created: `open` while its creation is still in the open gesture (left
   * empty then, the gesture is cancelled: nothing was made), `committed` once that gesture ended.
   */
  created: "open" | "committed" | null;
  /**
   * The node's text when the burst of typing in progress began: a burst that comes back to it
   * changed nothing. `null` with no burst, and in the gesture the `T` tool made the text in.
   */
  before: string | null;
  /** The layer covers more than the node: the lines of the block an inline node is in. */
  inline: boolean;
  /** How far the first line's glyphs were from where the layer put them: an inline node's only. */
  shift: Point;
  /** The text's color: the caret's. */
  color: string;
  caretOn: boolean;
  blink: unknown;
};

/** An inline box and what holds only inline boxes: neither starts lines of its own. */
const INLINE_DISPLAYS: ReadonlySet<string> = new Set(["inline", "contents"]);

/** The tags a text made with the `T` tool takes, in order: the first its container accepts. */
const NEW_TEXT_TAGS = ["div", "span"] as const;
/** A frame drawn with the `F` tool has a size, which a `span` would not. */
const NEW_FRAME_TAGS = ["div"] as const;
const IMAGE_TAGS = ["img"] as const;
const NO_FRAME_HERE = "Nothing here can hold a frame";
const NO_IMAGE_HERE = "Nothing here can hold an image";

/** The actions of a canvas that only shows the document. */
const READING_ACTIONS: ReadonlySet<CanvasActionId> = new Set<CanvasActionId>([
  "zoom-in",
  "zoom-out",
  "zoom-to-100",
  "zoom-to-fit",
  "zoom-to-selection",
  "select-all",
  "move-tool",
  "hand-tool",
]);

/** Shorter than this, in pixels, a move or a part of a size is the rounding of a measured box. */
const ARRANGE_EPSILON_PX = 0.05;

/** The place of a new node under the pointer: see `placeAt`. */
type NewPlace<Tag extends NodeTag> = {
  parent: ParentId;
  index: number;
  tag: Tag;
  line: { from: Point; to: Point } | null;
  /** The box of the frame that holds it, `null` for the page. */
  container: Rect | null;
};

/** Where a reordered node would land, or why it cannot. */
type Drop =
  | {
      ok: true;
      parent: ParentId;
      index: number;
      line: { from: Point; to: Point } | null;
      /** The container's box, `null` for the page. */
      container: Rect | null;
    }
  | { ok: false; message: string };

export function createEditor(
  container: HTMLElement,
  doc: Document,
  options: EditorOptions,
): Editor {
  const dom = container.ownerDocument;
  const view = dom.defaultView;
  const readOnly = options.readOnly === true;
  const isMac = options.isMac ?? /Mac/.test(view?.navigator.platform ?? "");
  const platform: Platform = isMac ? "mac" : "other";
  const timers: Timers = options.timers ?? {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };

  const readImageSize = options.imageSize ?? domImageSize(container.ownerDocument);
  const imageSizes = createImageSizes(timers, readImageSize);

  let selection: NodeId[] = [];
  /** The selection last reported to `onSelection`. */
  let reported: readonly NodeId[] = selection;
  let hover: NodeId | null = null;
  /** The camera of each page shown before, while another one is. */
  const cameras = new Map<PageId, Camera>();
  /** The shown page's camera is set at the next frame, once the viewport has a size. */
  let cameraPending = true;
  /**
   * A culled page shown for the first time fits before all its artboards are measured: this fit,
   * made again with their boxes once they all are, unless the camera moved since.
   */
  let provisional: Camera | null = null;
  /**
   * Nodes selected from outside the canvas, or inserted there, where the camera goes once they are
   * measured; `ifHidden`: only if it does not show them whole.
   */
  let revealing: Revealing | null = null;
  /** What `Editor.reveal` last showed, and where that took the camera, once it did. */
  let revealed: { by: Revealing; page: PageId | null; camera: Camera | null } | null = null;
  /** True from a move of the camera until it rests (`REST_MS`), and the timer that says it does. */
  let cameraMoving = false;
  let restTimer: unknown = null;
  let paint: { trees: HitNode[]; entries: PaintEntry[] } | null = null;
  let labels: NameLabel[] = [];
  /** The pointer's last position in the viewport, and whether the deep modifier was held. */
  let pointer: Point | null = null;
  let deep = false;
  let hoverStale = false;
  let drag: Drag | null = null;
  /**
   * The selection before each of the last two presses. A double-click is two presses, the first
   * of which may have selected the outermost node again: it goes deeper from what was selected
   * before that one.
   */
  let beforePresses: [NodeId[], NodeId[]] = [[], []];
  let spaceHeld = false;
  let destroyed = false;
  /** Arrow keys held: a nudge is one gesture, ended when they are all released. */
  const nudging = new Set<string>();
  /** What the pointer is over when it would start a resize or a spacing drag. */
  let hoverHandle: Handle | null = null;
  let hoverSpacing: SpacingHandle | null = null;
  /** The text being edited on the canvas. */
  let text: TextEdit | null = null;
  /** The tool picked: the text and the comment ones are for one press, the hand until another. */
  let tool: CanvasTool = "move";
  /** The tool and the zoom last told to the app. */
  let toldTool: CanvasTool = tool;
  let toldZoom = 1;
  /** Where files dragged over the canvas would land, in scene coordinates; `null` for none. */
  let filesOver: Point | null = null;
  /** What `arrangeNodes` found, until the selection or the document changes. */
  let arranging: { ids: NodeId[]; flow: boolean } | null = null;
  const gesture: GestureHost = options.gesture ?? {
    begin: () => {},
    run: (name, input) => options.runCommand(name, input),
    end: () => {},
    touch: () => {},
    active: () => false,
    history: () => {},
  };

  const scene: Scene = createScene(container, doc, {
    onPageShown: pageShown,
    onModeShown: (mode) => options.onModeShown?.(mode),
    ...(options.cullingFrom === undefined ? {} : { cullingFrom: options.cullingFrom }),
    ...(options.resources === undefined ? {} : { resources: options.resources }),
  });
  const { viewport, layer } = scene;

  /**
   * The document as the canvas shows it: its tokens in the mode shown, first. Gestures read
   * layout through it, so what they write keeps the units the canvas shows.
   */
  function inShownMode(): Document {
    return documentInMode(doc, scene.shownMode()) ?? doc;
  }
  let page = scene.shownPage();
  const camera: CameraView = createCameraView(layer);
  /** Where the camera is going, before it is rounded to the physical pixel. */
  let exact: Camera = camera.target();
  /**
   * A wheel zoom's fixed point: the scene point shown under the cursor when the zoom began. Kept
   * while the cursor stays put, so each step lands it exactly there and no rounding adds up.
   */
  let zoomAnchor: { screen: Point; scene: Point } | null = null;
  const readMetrics: MetricsReader = options.metrics ?? domMetrics(() => scene.elements());

  /** A box in window coordinates, in scene coordinates as the camera is drawn now. */
  function windowToScene(rect: Rect): Rect {
    const origin = layer.getBoundingClientRect();
    const zoom = camera.current().zoom;
    return {
      x: (rect.x - origin.left) / zoom,
      y: (rect.y - origin.top) / zoom,
      width: rect.width / zoom,
      height: rect.height / zoom,
    };
  }
  const measure = options.measure ?? measureElements;
  const resources = options.resources ?? SERVER_RESOURCES;
  const boxes: BoxCache = createBoxCache({
    layer,
    scene,
    measure,
    onStale: () => {
      paint = null;
      // An element resized under a still pointer: what it hovers may have changed.
      hoverStale = true;
      requestFrame();
    },
    onMeasured: (id, measured) => {
      if (scene.culling()) scene.markSizes(id, measured, lodExempt());
    },
  });
  const marks = () => options.working?.() ?? [];

  const canvas = dom.createElement("canvas");
  canvas.className = "od-hud";
  canvas.setAttribute("aria-hidden", "true");
  viewport.append(canvas);
  const dots = dom.createElement("div");
  dots.className = "od-dots";
  viewport.prepend(dots);
  const hud = hudContext(canvas);
  let hudScale = 0;
  /** Read again once the system's appearance changes, with no input: the HUD is then drawn again. */
  let hudColors: HudColors | null = null;
  const labelFont = createLabelFont(canvas, requestFrame);
  const darkAppearance = view?.matchMedia?.("(prefers-color-scheme: dark)");
  const onAppearance = () => {
    hudColors = null;
    requestFrame();
  };
  darkAppearance?.addEventListener("change", onAppearance);
  // Over the HUD: its pins take the pointer.
  const comments: CommentLayer = createCommentLayer(viewport, doc, {
    runCommand: (name, input) => options.runCommand(name, input),
    claimedBy: options.claimedBy,
    work: options.commentWork,
    undoWork: options.undoComment,
    readOnly,
    place: options.thread,
    now: options.now,
  });
  comments.refresh(page);

  const layerCard = createLayerCard(viewport);
  /** The layer it is beside, if there is something to say of one. */
  let cardNode: NodeId | null = null;

  // The HUD is drawn just before a frame is painted: a `ResizeObserver` callback runs after layout
  // and before paint, and observing the canvas again from an animation frame callback re-arms it.
  const frames =
    view !== null && typeof view.ResizeObserver === "function"
      ? new view.ResizeObserver(() => {
          frames?.unobserve(canvas);
          armed = false;
          frame();
          if (camera.remaining() > 0) requestFrame();
        })
      : null;
  let armed = false;
  // A resized window changes the HUD's size with no input: it is drawn again at once.
  const resizes =
    view !== null && typeof view.ResizeObserver === "function"
      ? new view.ResizeObserver(() => {
          hoverStale = true;
          requestFrame();
        })
      : null;
  resizes?.observe(viewport);

  function requestFrame(): void {
    if (armed || destroyed || frames === null || view === null) return;
    armed = true;
    view.requestAnimationFrame(() => {
      if (!destroyed) frames.observe(canvas);
    });
  }

  function frame(): void {
    const size = viewportSize();
    if (size.width === 0 || size.height === 0) return;
    showPageCamera();
    cull(size);
    if (revealing !== null) reveal(size);
    placeDots();
    placeText();
    scene.placePlates(boxes.get());
    comments.place(camera.current(), boxes.get());
    if (cardNode !== null) {
      layerCard.place(camera.current(), boxes.get().get(cardNode), freeArea(size));
    }
    if (hoverStale) {
      hoverStale = false;
      hover =
        pointer === null || drag !== null || text !== null || !picksNodes()
          ? null
          : targetAt(pointer, deep ? "deepest" : "outermost");
    }
    // At every frame: the layout or the camera may have changed under a still pointer.
    if (drag === null) updateHoverHandles(pointer);
    draw(size);
  }

  /** The dots go with the page as it pans; on a zoom they keep their size and their distance. */
  function placeDots(): void {
    const { x, y } = camera.current();
    const next = `translate(${pastDot(x)}px, ${pastDot(y)}px)`;
    if (dots.style.transform !== next) dots.style.transform = next;
  }

  function draw(size: Size): void {
    if (hud === null) return;
    const ratio = Math.max(view?.devicePixelRatio ?? 1, 2);
    const width = Math.round(size.width * ratio);
    const height = Math.round(size.height * ratio);
    if (canvas.width !== width || canvas.height !== height || hudScale !== ratio) {
      canvas.width = width;
      canvas.height = height;
      hudScale = ratio;
    }
    hud.setTransform(ratio, 0, 0, ratio, 0, 0);
    const current = camera.current();
    const measured = boxes.get();
    const selected = new Set(selection);
    const nameOf = nodeNamer(doc);
    const artboards =
      page === null
        ? []
        : getChildren(doc, page).flatMap((id) => {
            const box = measured.get(id);
            const node = doc.nodes[id]!;
            return box === undefined || node.hidden
              ? []
              : [{ id, name: nameOf(id), box, selected: selected.has(id) }];
          });
    const selectionRects = selection.flatMap((id) => measured.get(id) ?? []);
    labels = drawHud(hud, {
      camera: current,
      size,
      devicePixelRatio: view?.devicePixelRatio ?? 1,
      artboards,
      working: Array.from(workingArtboards(), ([id, agents]) => ({ id, agents })),
      hover: hover === null || selected.has(hover) ? null : (measured.get(hover) ?? null),
      selection: selectionRects,
      selectionBounds: unionRect(selectionRects),
      marquee:
        drag?.kind === "marquee" && drag.moved && pointer !== null
          ? rectBetween(toScreen(current, drag.origin), pointer)
          : null,
      ...gestureView(current, measured),
      text: textView(),
      colors: (hudColors ??= readHudColors(canvas)),
      font: labelFont(),
    });
  }

  /** What the HUD shows of the gestures: handles, guides, the drop, a spacing handle, a refusal. */
  function gestureView(
    current: Camera,
    measured: ReadonlyMap<NodeId, Rect>,
  ): Pick<HudView, "handles" | "guides" | "drop" | "spacing" | "message"> {
    const handleBox = handleTarget(measured);
    const shown: Pick<HudView, "handles" | "guides" | "drop" | "spacing" | "message"> = {
      handles:
        handleBox === null || drag?.kind === "move" || drag?.kind === "spacing"
          ? []
          : handleRects(rectToScreen(current, handleBox.box)),
      guides: drag?.kind === "move" || drag?.kind === "resize" ? drag.guides : [],
      drop: null,
      spacing: null,
      message: null,
    };
    if (drag?.kind === "move" && drag.mode === "flow") {
      const ghost = translate(drag.bounds, drag.delta);
      if (drag.drop?.ok === true) {
        shown.drop = { ghost, container: drag.drop.container, line: drag.drop.line };
      } else {
        shown.drop = { ghost, container: null, line: null };
        if (drag.drop?.ok === false && pointer !== null) {
          shown.message = { text: drag.drop.message, at: pointer };
        }
      }
    }
    if (drag?.kind === "frame" && drag.moved && pointer !== null) {
      const place = placeAt(drag.origin, NEW_FRAME_TAGS);
      const ghost = drawnFrame(drag.origin, toScene(current, pointer));
      shown.drop = { ghost, container: place?.container ?? null, line: place?.line ?? null };
      if (place === null) shown.message = { text: NO_FRAME_HERE, at: pointer };
    }
    if (filesOver !== null) {
      const place = placeAt(filesOver, IMAGE_TAGS);
      if (place === null) shown.message = { text: NO_IMAGE_HERE, at: toScreen(current, filesOver) };
      else shown.drop = { ghost: null, container: place.container, line: place.line };
    }
    // Where the handle is now: none for a gap that is no more (its items wrapped, say).
    const spacing =
      drag?.kind === "spacing" ? currentSpacing(drag.handle) : drag === null ? hoverSpacing : null;
    if (spacing !== null) {
      shown.spacing = { rect: spacing.zone.rect, label: spacingLabel(spacing) };
    }
    return shown;
  }

  function viewportSize(): Size {
    return { width: viewport.clientWidth, height: viewport.clientHeight };
  }

  /** The part of the canvas that nothing floats over. */
  function freeArea(size = viewportSize()): Rect {
    return freeRect(size, options.insets?.() ?? NO_INSETS);
  }

  /**
   * The view that shows every node of the page, or 100% for an empty page, its origin at the start of
   * the free space, where the first artboard goes. A culled artboard never measured counts where it should be (`estimateBox`).
   */
  function fitView(maxZoom: number, size = viewportSize()): Camera {
    const known = boxes.get();
    const all = unionRect([...known.values(), ...unmeasured().map(estimated)]);
    const area = freeArea(size);
    if (all !== null) return fitRect(all, area, { maxZoom });
    return area.x === 0 ? IDENTITY : { x: area.x + FIT_PADDING_PX.x, y: area.y, zoom: 1 };
  }

  /** The artboards of a culled page that were never measured, or went stale unmounted. */
  function unmeasured(): NodeId[] {
    return scene.culling() ? scene.artboards().filter((id) => !boxes.known(id)) : [];
  }

  function estimated(id: NodeId): Rect {
    return estimateBox(doc.relations[id]?.position ?? { x: 0, y: 0 }, doc.nodes[id]?.styles ?? {});
  }

  /** The artboards kept mounted whatever the camera shows: the selection's, the edited text's. */
  function pinnedArtboards(): Set<NodeId> {
    const pinned = new Set<NodeId>();
    for (const id of lodExempt()) {
      const artboard = scene.artboardOf(id);
      if (artboard !== null) pinned.add(artboard);
    }
    return pinned;
  }

  /** The nodes the level of detail never hides: the selection, and the text being edited. */
  function lodExempt(): Set<NodeId> {
    const exempt = new Set(selection);
    if (text !== null) exempt.add(text.id);
    return exempt;
  }

  /**
   * One frame of culling, on a culled page: mounts what the camera shows (where it is and where it
   * is going) and unmounts what it no longer does, within the frame's budget, and sets the level of
   * detail. Then, a fit made before every artboard was measured is made again, and the camera goes
   * to a selection made from outside the canvas once it is measured.
   */
  function cull(size: Size): void {
    if (!scene.culling()) {
      setLayerAttribute(LOD_ATTRIBUTE, null);
      setLayerAttribute(NO_FILTERS_ATTRIBUTE, null);
      viewport.removeAttribute("aria-busy");
      return;
    }
    const measured = boxes.get();
    const current = camera.current();
    const target = camera.target();
    const screen = { x: 0, y: 0, width: size.width, height: size.height };
    const zoom = Math.max(current.zoom, target.zoom);
    const pinned = pinnedArtboards();
    const plan = planCulling(
      scene.artboards().map((id) => ({
        id,
        box: boxes.known(id) ? (measured.get(id) ?? null) : undefined,
        extent: boxes.extent(id),
        estimate: estimated(id),
        nodes: scene.nodeCount(id),
        mounted: scene.isMounted(id),
        pinned: pinned.has(id),
      })),
      {
        views: [rectToScene(current, screen), rectToScene(target, screen)],
        zoom,
        moving: cameraMoving,
      },
    );
    for (const id of plan.unmount) scene.unmount(id, measured.get(id) ?? null);
    for (const id of plan.mount) scene.mount(id);
    if (plan.mount.length > 0 || plan.unmount.length > 0) {
      boxes.mounted([...plan.mount, ...plan.unmount]);
      paint = null;
      hoverStale = true;
    }
    // What was mounted is measured this frame, then planned again: an artboard mounted only to be
    // measured is unmounted at the next one, if out of view.
    if (plan.mount.length > 0) requestFrame();
    // Each restyles the whole scene: only once the camera rests.
    const level = lodLevel(zoom);
    const lod = level < 0 ? null : String(level);
    const noFilters = zoom < FILTERS_OFF_ZOOM && scene.filtersRemovable() ? "" : null;
    const restyle =
      layer.getAttribute(LOD_ATTRIBUTE) !== lod ||
      layer.getAttribute(NO_FILTERS_ATTRIBUTE) !== noFilters;
    if (!cameraMoving) {
      setLayerAttribute(LOD_ATTRIBUTE, lod);
      setLayerAttribute(NO_FILTERS_ATTRIBUTE, noFilters);
    }

    if (provisional !== null) {
      if (!sameCamera(exact, provisional)) provisional = null;
      else if (unmeasured().length === 0) {
        provisional = null;
        moveCamera(fitView(OPEN_MAX_ZOOM, size), 0, null, false);
      }
    }
    // Busy while work waits: for the next frame (what the budget left, what was just mounted to be
    // planned again once measured, a fit or a move to make once measured), or for the camera to
    // rest (what is deferred, a level of detail or filters to change).
    const busy =
      plan.pending ||
      plan.deferred ||
      plan.mount.length > 0 ||
      provisional !== null ||
      revealing !== null ||
      (cameraMoving && restyle);
    if (busy) viewport.setAttribute("aria-busy", "true");
    else viewport.removeAttribute("aria-busy");
    if (plan.pending) requestFrame();
  }

  /**
   * Moves the camera to the nodes selected from outside the canvas, once they are measured: centered
   * at the same zoom, or zoomed out to fit if they do not fit.
   */
  function reveal(size: Size): void {
    const { ifHidden } = revealing!;
    const ids = revealing!.ids.filter((id) => selection.includes(id));
    if (scene.culling()) {
      const artboards = ids.map((id) => scene.artboardOf(id));
      if (artboards.some((id) => id === null || !scene.isMounted(id) || !boxes.known(id))) return;
    }
    const asked = revealed?.by === revealing ? revealed : null;
    revealing = null;
    // A frame even when the camera stays: the canvas is busy until one finds nothing left to show.
    requestFrame();
    if (asked !== null) asked.camera = exact;
    const measured = boxes.get();
    const bounds = unionRect(ids.flatMap((id) => measured.get(id) ?? []));
    if (bounds === null) return;
    const area = freeArea(size);
    if (ifHidden && containsRect(area, rectToScreen(exact, bounds))) return;
    const room = {
      width: area.width - 2 * FIT_PADDING_PX.x,
      height: area.height - 2 * FIT_PADDING_PX.y,
    };
    const fits =
      bounds.width * exact.zoom <= room.width && bounds.height * exact.zoom <= room.height;
    moveCamera(fitRect(bounds, area, fits ? { maxZoom: exact.zoom } : {}), COMMAND_ZOOM_MS);
    if (asked !== null) asked.camera = exact;
  }

  /**
   * A page just built culled has nothing mounted yet: busy at once, not from its first frame, which
   * runs after the animation frame callbacks of whoever waits on it.
   */
  function cullingStarts(): void {
    if (scene.culling()) viewport.setAttribute("aria-busy", "true");
  }

  /** Sets attribute `name` of the camera container (`null`: removes it), only when it changes. */
  function setLayerAttribute(name: string, value: string | null): void {
    if (layer.getAttribute(name) === value) return;
    if (value === null) layer.removeAttribute(name);
    else layer.setAttribute(name, value);
  }

  /**
   * Gives a page just shown its camera: the one it had, or a fit. Done once the viewport has a
   * size, and before anything else moves the camera, so a zoom asked at once is not lost.
   */
  function showPageCamera(): void {
    if (!cameraPending) return;
    const size = viewportSize();
    if (size.width === 0 || size.height === 0) return;
    cameraPending = false;
    const saved = page === null ? undefined : cameras.get(page);
    moveCamera(saved ?? fitView(OPEN_MAX_ZOOM, size), 0, null, false);
    provisional = saved === undefined && unmeasured().length > 0 ? exact : null;
  }

  /**
   * Moves the camera to `next` in `durationMs`. A `motion` (anything but the camera a page is
   * shown with) keeps culling to what is in view until the camera rests (`REST_MS`).
   */
  function moveCamera(
    next: Camera,
    durationMs: number,
    anchor: { screen: Point; scene: Point } | null = null,
    motion = true,
  ): void {
    zoomAnchor = anchor;
    if (motion) {
      cameraMoving = true;
      if (restTimer !== null) timers.clearTimeout(restTimer);
      restTimer = timers.setTimeout(() => {
        restTimer = null;
        cameraMoving = false;
        requestFrame();
      }, durationMs + REST_MS);
    }
    // Only what is shown is rounded: the next move starts from the exact target, so the rounding
    // of many small moves never adds up.
    exact = next;
    if (next.zoom !== toldZoom) {
      toldZoom = next.zoom;
      options.onZoom?.(next.zoom);
    }
    camera.set(roundToPixel(next, view?.devicePixelRatio ?? 1), durationMs);
    hoverStale = true;
    requestFrame();
  }

  function pageShown(pageId: PageId | null): void {
    // A page left before its first frame has no camera of its own yet: it fits when shown again.
    if (page !== null && Object.hasOwn(doc.pages, page) && !cameraPending) {
      cameras.set(page, exact);
    }
    for (const id of cameras.keys()) if (!Object.hasOwn(doc.pages, id)) cameras.delete(id);
    // A text edited on the page left: what was typed stays, if its node does.
    if (text !== null && Object.hasOwn(doc.nodes, text.id)) leaveText();
    else closeText();
    page = pageId;
    comments.refresh(pageId);
    selection = [];
    arranging = null;
    filesOver = null;
    hover = null;
    labels = [];
    beforePresses = [[], []];
    drag = null;
    paint = null;
    boxes.invalidate();
    cameraPending = true;
    provisional = null;
    revealing = null;
    cullingStarts();
    requestFrame();
    reportSelection();
    options.onPageShown?.(pageId);
  }

  function setSelection(next: NodeId[]): void {
    const before = selection;
    selection = next;
    arranging = null;
    exemptChanged(before);
    requestFrame();
    reportSelection();
  }

  /**
   * Marks again the sizes of the artboards whose exemption from the level of detail changed: the
   * nodes selected before (`before`) or now, and the text being edited.
   */
  function exemptChanged(before: readonly NodeId[]): void {
    if (!scene.culling()) return;
    const artboards = new Set<NodeId>();
    for (const id of [...before, ...lodExempt()]) {
      const artboard = scene.artboardOf(id);
      if (artboard !== null && scene.isMounted(artboard) && boxes.known(artboard)) {
        artboards.add(artboard);
      }
    }
    if (artboards.size === 0) return;
    const measured = boxes.get();
    const exempt = lodExempt();
    for (const id of artboards) scene.markSizes(id, measured, exempt);
  }

  /** Tells `onSelection` about a selection that changed since it was last told. */
  function reportSelection(): void {
    if (selection.length === reported.length && selection.every((id, i) => id === reported[i])) {
      return;
    }
    reported = selection;
    options.onSelection?.([...selection]);
  }

  /** The artboards agents work on, on any page, each with the agents' names. */
  function workingArtboards(): Map<NodeId, string[]> {
    const byArtboard = new Map<NodeId, string[]>();
    for (const { agent, nodeIds } of marks()) {
      for (const id of nodeIds) {
        const artboard = artboardOf(doc, id);
        if (artboard === null) continue;
        const agents = byArtboard.get(artboard) ?? [];
        if (!agents.includes(agent)) agents.push(agent);
        byArtboard.set(artboard, agents);
      }
    }
    return byArtboard;
  }

  function paintEntries(): { trees: HitNode[]; entries: PaintEntry[] } {
    if (paint === null) {
      const trees = page === null ? [] : hitTrees(inShownMode(), page, boxes.get());
      paint = { trees, entries: paintOrder(trees) };
    }
    return paint;
  }

  /**
   * What a click at screen point `at` selects in `mode`, or `null` on empty canvas. `deeper` goes
   * one level below `base`, the selection by default.
   */
  function targetAt(
    at: Point,
    mode: "outermost" | "deeper" | "deepest",
    base: readonly NodeId[] = selection,
  ): NodeId | null {
    const label = labels.findLast(
      (candidate) =>
        contains(candidate.rect, at) &&
        selectable(doc, candidate.id) &&
        doc.relations[candidate.id]?.parent === page,
    );
    if (label !== undefined) return label.id;
    const path = hitPath(at);
    return path === null ? null : clickTarget(path, base, mode);
  }

  /** The nodes under screen point `at`, from the artboard down to the one painted on top. */
  function hitPath(at: Point): NodeId[] | null {
    return hitTest(paintEntries().entries, toScene(camera.current(), at));
  }

  function localPoint(event: MouseEvent): Point {
    const origin = viewport.getBoundingClientRect();
    return { x: event.clientX - origin.left, y: event.clientY - origin.top };
  }

  /** ⌘ on a Mac, Ctrl elsewhere: a click selects the deepest node. */
  function deepModifier(event: MouseEvent | KeyboardEvent): boolean {
    return isMac ? event.metaKey : event.ctrlKey;
  }

  /** The tool in use: the hand while Space is held, whatever tool is picked. */
  function shownTool(): CanvasTool {
    return spaceHeld ? "hand" : tool;
  }

  /** Whether the pointer picks a node with the tool in use: those under it are outlined. */
  function picksNodes(): boolean {
    return tool !== "hand" && tool !== "frame";
  }

  /** Picks `next`, and what the pointer is over with it. */
  function setTool(next: CanvasTool): void {
    if (readOnly && next !== "move" && next !== "hand") return;
    tool = next;
    hoverStale = true;
    updateHoverHandles(pointer);
    requestFrame();
  }

  /** Tells the app about a tool that changed: every change of it sets the cursor. */
  function tellTool(): void {
    if (shownTool() === toldTool) return;
    toldTool = shownTool();
    options.onTool?.(toldTool);
  }

  function updateCursor(): void {
    tellTool();
    const shown = shownTool();
    let cursor = drag?.kind === "pan" ? "grabbing" : shown === "hand" ? "grab" : "";
    if (cursor === "" && shown === "text") cursor = "text";
    if (cursor === "" && (shown === "comment" || shown === "frame")) cursor = "crosshair";
    if (cursor === "") {
      const handle = drag?.kind === "resize" ? drag.handle : drag === null ? hoverHandle : null;
      const spacing = drag?.kind === "spacing" ? drag.handle : drag === null ? hoverSpacing : null;
      if (handle !== null) cursor = handleCursor(handle);
      else if (spacing !== null) cursor = spacing.zone.axis === "x" ? "col-resize" : "row-resize";
    }
    if (viewport.style.cursor !== cursor) viewport.style.cursor = cursor;
  }

  function onPointerDown(event: PointerEvent): void {
    showPageCamera();
    if (event.button === 0) beforePresses = [beforePresses[1], selection];
    const at = localPoint(event);
    pointer = at;
    deep = deepModifier(event);
    if (drag !== null) return;
    if (event.button === 1 || (event.button === 0 && shownTool() === "hand")) {
      event.preventDefault();
      capture(event);
      drag = { kind: "pan", pointerId: event.pointerId, last: at };
      hover = null;
      updateCursor();
      requestFrame();
      return;
    }
    if (event.button !== 0) return;
    // A press on the text being edited is the text editor's; one anywhere else leaves it.
    if (pressInText(event)) return;
    const leaving = text !== null;
    leaveText();
    capture(event);
    if (tool === "text" || tool === "comment") {
      drag = { kind: "create", pointerId: event.pointerId, at, tool };
      setTool("move");
      return;
    }
    if (tool === "frame") {
      const origin = toScene(camera.current(), at);
      drag = { kind: "frame", pointerId: event.pointerId, origin, start: at, moved: false };
      hover = null;
      requestFrame();
      return;
    }
    // The press that leaves the text editor takes no handle: none was shown while it was open.
    if (!leaving && (startResize(event, at) || startSpacing(event, at))) {
      hover = null;
      updateCursor();
      requestFrame();
      return;
    }
    const target = pressTarget(at);
    if (target === null) {
      drag = {
        kind: "marquee",
        pointerId: event.pointerId,
        origin: toScene(camera.current(), at),
        start: at,
        moved: false,
        base: event.shiftKey ? selection : [],
      };
      return;
    }
    let single: NodeId | null = null;
    if (event.shiftKey) setSelection(toggle(selection, target));
    else if (!selection.includes(target)) setSelection([target]);
    else if (selection.length > 1) single = target;
    drag = {
      kind: "press",
      pointerId: event.pointerId,
      start: at,
      moved: false,
      single,
      target,
      duplicate: event.altKey,
    };
  }

  function onPointerMove(event: PointerEvent): void {
    const at = localPoint(event);
    pointer = at;
    deep = deepModifier(event);
    if (drag === null) {
      updateHoverHandles(at);
      hoverStale = true;
      requestFrame();
      return;
    }
    if (drag.pointerId !== event.pointerId) return;
    if (drag.kind === "pan") {
      const { last } = drag;
      drag.last = at;
      moveCamera(panBy(exact, at.x - last.x, at.y - last.y), camera.remaining());
      return;
    }
    if (drag.kind === "move" || drag.kind === "resize" || drag.kind === "spacing") {
      // Opens a new gesture after one that ended idle, so a long drag never lets an agent in.
      gesture.begin();
      followDrag(drag, toScene(camera.current(), at), event);
      requestFrame();
      return;
    }
    if (drag.kind === "create") return;
    if (!drag.moved && Math.hypot(at.x - drag.start.x, at.y - drag.start.y) > CLICK_TOLERANCE_PX) {
      drag.moved = true;
      if (
        !readOnly &&
        drag.kind === "press" &&
        !event.shiftKey &&
        selection.includes(drag.target)
      ) {
        const started = startMove(drag, toScene(camera.current(), drag.start));
        if (started !== null) {
          drag = started;
          followDrag(started, toScene(camera.current(), at), event);
          requestFrame();
          return;
        }
      }
    }
    if (drag.kind === "frame") requestFrame();
    if (drag.kind === "marquee" && drag.moved) {
      const area = rectBetween(drag.origin, toScene(camera.current(), at));
      setSelection(union(drag.base, marqueeHits(paintEntries().trees, area)));
    }
  }

  /** The node whose resize handles show: the one selected node, when it has a size of its own. */
  function handleTarget(measured: ReadonlyMap<NodeId, Rect>): { id: NodeId; box: Rect } | null {
    // None while its text is edited: a press there is the text editor's.
    if (readOnly || selection.length !== 1 || text !== null) return null;
    const id = selection[0] as NodeId;
    const box = measured.get(id);
    const node = doc.nodes[id];
    if (box === undefined || node === undefined || node.locked || !resizable(inShownMode(), id))
      return null;
    return { id, box };
  }

  /** The spacing handle of the one selected frame at scene point `point`. */
  function spacingAt(point: Point): SpacingHandle | null {
    if (readOnly || selection.length !== 1) return null;
    const handles = spacingHandles(selection[0] as NodeId);
    return handles.find(({ zone }) => contains(zone.rect, point)) ?? null;
  }

  /** `handle` where the layout has it now, or `null` when its frame no longer has it. */
  function currentSpacing({ id, zone, between }: SpacingHandle): SpacingHandle | null {
    return (
      spacingHandles(id).find(
        (now) =>
          now.zone.property === zone.property &&
          now.between?.[0] === between?.[0] &&
          now.between?.[1] === between?.[1],
      ) ?? null
    );
  }

  /** The spacing handles of frame `id`, as laid out now: its gaps, then its paddings. */
  function spacingHandles(id: NodeId): SpacingHandle[] {
    const node = doc.nodes[id];
    const measured = boxes.get();
    const box = measured.get(id);
    if (node === undefined || node.type !== "Frame" || node.locked || box === undefined) return [];
    const metrics = readMetrics(id);
    if (metrics === null) return [];
    const shown = inShownMode();
    const children = getChildren(doc, id).filter(
      (child) => moveKind(shown, child) === "flow" && measured.has(child),
    );
    const display = node.styles.display ?? "";
    const grid = display.includes("grid");
    const first = children[0] === undefined ? undefined : doc.nodes[children[0]];
    const thickness = SPACING_HIT_PX / camera.current().zoom;
    let gaps: SpacingZone[] = [];
    if (first !== undefined && (grid || display.includes("flex"))) {
      const flow = flowOf(node.styles, first, shown.tokens);
      /** The margin of item `item` at its start (or end) along the flow, as laid out. */
      const margin = (item: number, start: boolean) => {
        const margins = readMetrics(children[item] as NodeId)?.margins;
        if (margins === undefined) return 0;
        const [near, far] =
          flow.axis === "x" ? [margins.left, margins.right] : [margins.top, margins.bottom];
        return start === flow.reverse ? far : near;
      };
      gaps = gapZones(
        children.map((child) => measured.get(child) as Rect),
        { ...flow, grid },
        thickness,
        (item) =>
          metrics.gap[flow.axis === "x" ? "column" : "row"] +
          margin(item - 1, false) +
          margin(item, true),
      );
    }
    const paddings = paddingZones(box, metrics.box.border, metrics.box.padding, thickness);
    return [...gaps, ...paddings].map((zone) => ({
      id,
      zone,
      value:
        zone.kind === "padding"
          ? metrics.box.padding[zone.side]
          : metrics.gap[zone.axis === "x" ? "column" : "row"],
      between:
        zone.kind === "gap"
          ? [children[zone.item - 1] as NodeId, children[zone.item] as NodeId]
          : null,
    }));
  }

  /**
   * What would start a resize or a spacing drag under screen point `at` (`null`: the pointer is not
   * on the canvas): for the cursor and the HUD.
   */
  function updateHoverHandles(pointed: Point | null): void {
    // With another tool, a press on a handle is that tool's.
    const at = tool === "move" ? pointed : null;
    const handleBox = at === null ? null : handleTarget(boxes.get());
    hoverHandle =
      at === null || handleBox === null
        ? null
        : handleAt(rectToScreen(camera.current(), handleBox.box), at);
    hoverSpacing =
      at === null || hoverHandle !== null ? null : spacingAt(toScene(camera.current(), at));
    updateCursor();
  }

  /** A press on a resize handle of the selected node starts a resize. */
  function startResize(event: PointerEvent, at: Point): boolean {
    const measured = boxes.get();
    const target = handleTarget(measured);
    if (target === null) return false;
    const handle = handleAt(rectToScreen(camera.current(), target.box), at);
    if (handle === null) return false;
    const metrics = readMetrics(target.id);
    if (metrics === null) return false;
    gesture.begin();
    drag = {
      kind: "resize",
      pointerId: event.pointerId,
      id: target.id,
      handle,
      origin: toScene(camera.current(), at),
      start: target.box,
      position: doc.relations[target.id]?.position ?? null,
      styles: { ...doc.nodes[target.id]!.styles },
      owned: new Set(),
      metrics,
      box: target.box,
      guides: [],
    };
    return true;
  }

  /** A press on a gap or padding handle of the selected frame starts a spacing drag. */
  function startSpacing(event: PointerEvent, at: Point): boolean {
    const point = toScene(camera.current(), at);
    const handle = spacingAt(point);
    if (handle === null) return false;
    gesture.begin();
    drag = {
      kind: "spacing",
      pointerId: event.pointerId,
      id: handle.id,
      handle,
      origin: point,
      start: handle.value,
      value: handle.value,
    };
    return true;
  }

  /**
   * A press on a selected node that moves: the drag moves it, with the selected nodes that move as
   * it does (artboards, absolute nodes, or nodes in a flow), or copies of them with Alt.
   */
  function startMove(
    press: Extract<Drag, { kind: "press" }>,
    origin: Point,
  ): Extract<Drag, { kind: "move" }> | null {
    if (!Object.hasOwn(doc.nodes, press.target)) return null;
    const mode = moveKind(inShownMode(), press.target);
    const measured = boxes.get();
    let ids = documentOrder(
      topmost(
        selection.filter(
          (id) =>
            Object.hasOwn(doc.nodes, id) &&
            !doc.nodes[id]!.locked &&
            moveKind(inShownMode(), id) === mode &&
            measured.has(id),
        ),
        (id) => doc.relations[id]?.parent,
      ),
    );
    if (ids.length === 0) return null;
    gesture.begin();
    let starts = new Map(ids.map((id) => [id, measured.get(id) as Rect]));
    const bounds = unionRect(starts.values()) as Rect;
    let metrics = new Map<NodeId, NodeMetrics>();
    if (mode === "absolute") {
      for (const id of ids) {
        const read = readMetrics(id);
        if (read !== null) metrics.set(id, read);
      }
    }
    // The artboards' positions at the start; copies of artboards start where their originals are.
    let positions = new Map<NodeId, Position>();
    for (const id of ids) {
      const position = doc.relations[id]?.position;
      if (position !== undefined) positions.set(id, position);
    }
    // A reorder's copies are made where it lands: one dropped nowhere leaves none, even after an
    // idle commit. Artboards and absolute nodes move live, so their copies are made now.
    const copy = press.duplicate && mode === "flow";
    if (press.duplicate && !copy) {
      // Copies of artboards start where their originals are: never placed past the page's first.
      const copied = gesture.run("duplicateNodes", {
        nodeIds: ids,
        ...(mode === "artboard" ? { positions: ids.map((id) => positions.get(id)) } : {}),
      });
      if (!copied.ok) {
        gesture.end(false);
        return null;
      }
      const copies = (copied.output as { nodeIds: NodeId[] }).nodeIds;
      const copyOf = new Map(ids.map((id, i) => [id, copies[i] as NodeId]));
      const rekey = <V>(map: Map<NodeId, V>) =>
        new Map(Array.from(map, ([id, value]) => [copyOf.get(id) as NodeId, value]));
      starts = rekey(starts);
      metrics = rekey(metrics);
      positions = rekey(positions);
      ids = [...copies];
      setSelection([...copies]);
    }
    return {
      kind: "move",
      pointerId: press.pointerId,
      origin,
      mode,
      ids,
      starts,
      positions,
      metrics,
      // After any copy: the copies' styles are the originals'.
      styles: new Map(ids.map((id) => [id, { ...doc.nodes[id]!.styles }])),
      owned: new Map(ids.map((id) => [id, new Set<string>()])),
      bounds,
      delta: { x: 0, y: 0 },
      guides: [],
      drop: null,
      copy,
    };
  }

  function documentOrder(ids: readonly NodeId[]): NodeId[] {
    const wanted = new Set(ids);
    const index = childrenIndex(doc);
    const out: NodeId[] = [];
    const stack: string[] = page === null ? [] : (index.get(page) ?? []).toReversed();
    for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
      if (wanted.has(id)) out.push(id);
      const children = index.get(id);
      if (children !== undefined)
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
    return out;
  }

  /** Drops a move, resize or spacing drag in progress, running nothing more. */
  function dropGestureDrag(): void {
    const current = drag;
    if (
      current === null ||
      (current.kind !== "move" && current.kind !== "resize" && current.kind !== "spacing")
    ) {
      return;
    }
    drag = null;
    if (viewport.hasPointerCapture?.(current.pointerId)) {
      viewport.releasePointerCapture(current.pointerId);
    }
  }

  /** Runs a gesture's steps, in order, stopping at the first that fails. */
  function runSteps(steps: readonly Step[]): boolean {
    for (const step of steps) if (!gesture.run(step.name, step.input).ok) return false;
    return true;
  }

  /** Snapping is on unless the platform modifier is held. */
  function snapDistance(event: MouseEvent): number {
    return deepModifier(event) ? 0 : SNAP_DISTANCE_PX / camera.current().zoom;
  }

  /**
   * What the boxes of nodes `ids` snap to: the other artboards, for artboards; else their siblings,
   * their parent and their artboard.
   */
  function snapTargets(ids: readonly NodeId[]): Rect[] {
    const measured = boxes.get();
    const moving = new Set(ids);
    const first = ids[0];
    if (first === undefined || page === null) return [];
    const parent = doc.relations[first]?.parent;
    if (parent === undefined) return [];
    if (parent === page) {
      return getChildren(doc, page).flatMap((id) =>
        moving.has(id) ? [] : (measured.get(id) ?? []),
      );
    }
    const targets = getChildren(doc, parent).flatMap((id) =>
      moving.has(id) || doc.nodes[id]?.hidden === true ? [] : (measured.get(id) ?? []),
    );
    const parentBox = measured.get(parent);
    if (parentBox !== undefined) targets.push(parentBox);
    const artboard = artboardOf(doc, first);
    const artboardBox =
      artboard === null || artboard === parent ? undefined : measured.get(artboard);
    if (artboardBox !== undefined) targets.push(artboardBox);
    return targets;
  }

  /** Follows the pointer at scene point `at` in a move, a resize or a spacing drag. */
  function followDrag(
    current: Extract<Drag, { kind: "move" | "resize" | "spacing" }>,
    at: Point,
    event: MouseEvent,
  ): void {
    const raw = { x: at.x - current.origin.x, y: at.y - current.origin.y };
    if (current.kind === "spacing") {
      const { zone } = current.handle;
      const along = zone.axis === "x" ? raw.x : raw.y;
      const value = Math.max(0, Math.round(current.start + zone.sign * along));
      if (value === current.value) return;
      current.value = value;
      gesture.run("setStyles", {
        nodeIds: [current.id],
        declarations: [{ property: zone.property, value: formatPx(value) }],
      });
      return;
    }
    if (current.kind === "resize") {
      // Alt grows about the center only what is placed by its offsets: in flow, the layout places
      // the box and its handle's opposite edge stays.
      const centers = moveKind(inShownMode(), current.id) !== "flow";
      const resize = { keepRatio: event.shiftKey, fromCenter: event.altKey && centers };
      let box = resizeBox(current.start, current.handle, raw, resize);
      // Snapping moves each edge on its own: with Shift, the ratio wins and nothing snaps.
      const snapped = resize.keepRatio
        ? { box, guides: [] }
        : snapResize(box, current.handle, snapTargets([current.id]), snapDistance(event));
      // From the center, both edges move: twice the snap's change lands the dragged one on it.
      const grow = resize.fromCenter ? 2 : 1;
      const wanted = {
        ...box,
        width: box.width + grow * (snapped.box.width - box.width),
        height: box.height + grow * (snapped.box.height - box.height),
      };
      // The node's limits stop the handle, the fixed edge staying where it is.
      const ratio =
        resize.keepRatio && current.start.width > 0 && current.start.height > 0
          ? current.start.width / current.start.height
          : null;
      const { width, height } = limited(wanted, current.metrics, ratio);
      // A guide its edge no longer reaches is not drawn.
      const guides = snapped.guides.filter((guide) =>
        guide.from.x === guide.to.x ? width === wanted.width : height === wanted.height,
      );
      box = keepUntouched(
        roundBox(placeResized(current.start, current.handle, width, height, resize.fromCenter)),
        placeResized(current.start, current.handle, width, height, resize.fromCenter),
        current.start,
      );
      current.guides = guides;
      current.box = box;
      runSteps(
        resizeSteps(
          inShownMode(),
          current.id,
          current.start,
          box,
          current.metrics,
          current.position,
          current.styles,
          current.owned,
        ),
      );
      return;
    }
    if (current.mode === "flow") {
      current.delta = raw;
      current.guides = [];
      current.drop = dropAt(at, current.ids, current.copy);
      return;
    }
    const moved = snapMove(
      translate(current.bounds, raw),
      snapTargets(current.ids),
      snapDistance(event),
    );
    current.guides = moved.guides;
    current.delta = { x: moved.box.x - current.bounds.x, y: moved.box.y - current.bounds.y };
    if (current.mode === "artboard") {
      runSteps(moveArtboardSteps(current.positions, current.delta));
      return;
    }
    for (const id of current.ids) {
      const start = current.starts.get(id);
      const metrics = current.metrics.get(id);
      if (start === undefined || metrics === undefined) continue;
      runSteps(
        moveAbsoluteSteps(
          inShownMode(),
          id,
          current.delta,
          metrics,
          current.styles.get(id),
          current.owned.get(id),
        ),
      );
    }
  }

  /**
   * Where the nodes `ids` would land if dropped at scene point `at`: in the frame under it (its
   * middle; near its edges, beside it), among its children at the slot nearest the pointer; off
   * every artboard, on the page as artboards. A frame the HTML nesting rule keeps them out of is
   * not offered: the reason is.
   */
  function dropAt(at: Point, ids: readonly NodeId[], copy = false): Drop | null {
    if (page === null) return null;
    const moving = new Set(ids);
    const entries = paintEntries().entries.filter(
      (entry) => !entry.path.some((id) => moving.has(id)),
    );
    const path = hitTest(entries, at);
    const measured = boxes.get();
    if (path === null) {
      return {
        ok: true,
        parent: page,
        index: getChildren(doc, page).filter((id) => copy || !moving.has(id)).length,
        line: null,
        container: null,
      };
    }
    const currentParent = doc.relations[ids[0] as NodeId]?.parent;
    let into: NodeId | null = null;
    for (let i = path.length - 1; i >= 0; i--) {
      const id = path[i] as NodeId;
      const node = doc.nodes[id];
      const box = measured.get(id);
      if (node?.type !== "Frame" || box === undefined) continue;
      if (i === 0 || id === currentParent || inMiddle(box, at)) {
        into = id;
        break;
      }
    }
    if (into === null) return null;
    const nesting = checkNesting(
      doc,
      into,
      ids.map((id) => tagTree(id)),
    );
    if (!nesting.ok) return { ok: false, message: nesting.message };
    // Copies leave the originals in place: they count among the children.
    const remaining = getChildren(doc, into).filter((id) => copy || !moving.has(id));
    const slot = slotAt(into, remaining, doc.nodes[ids[0] as NodeId]!, at);
    return {
      ok: true,
      parent: into,
      index: slot.index,
      line: slot.line,
      container: measured.get(into) ?? null,
    };
  }

  /**
   * The place among `children` of frame `into` nearest scene point `at`, for an item like `item`:
   * its index among them, and the line that shows it.
   */
  function slotAt(
    into: NodeId,
    children: readonly NodeId[],
    item: LayoutNode,
    at: Point,
  ): { index: number; line: { from: Point; to: Point } | null } {
    const measured = boxes.get();
    const shown = children.filter(
      (id) => measured.has(id) && moveKind(inShownMode(), id) === "flow",
    );
    const slot = dropSlot(
      shown.map((id) => measured.get(id) as Rect),
      flowOf(doc.nodes[into]!.styles, item, inShownMode().tokens),
      at,
    );
    const index =
      slot.index < shown.length
        ? children.indexOf(shown[slot.index] as NodeId)
        : shown.length === 0
          ? children.length
          : children.indexOf(shown.at(-1) as NodeId) + 1;
    return { index, line: slot.line };
  }

  /** The tags of node `id`'s subtree, for the nesting rule. */
  function tagTree(rootId: NodeId): TagTree {
    const index = childrenIndex(doc);
    const build = (id: NodeId): TagTree => ({
      tag: doc.nodes[id]!.tag,
      children: (index.get(id) ?? []).map(build),
    });
    return build(rootId);
  }

  /**
   * Ends a move: a reorder lands where its drop says (its copies, with Alt, are made there), then
   * the gesture is committed. A reorder with nowhere to land changes nothing.
   */
  function finishMove(current: Extract<Drag, { kind: "move" }>): void {
    if (current.mode !== "flow") {
      gesture.end(true);
      return;
    }
    // The document may have changed since the last move (an agent's write after an idle commit):
    // the drop is read again, and only what can still move does.
    const ids = current.ids.filter((id) => Object.hasOwn(doc.nodes, id) && !doc.nodes[id]!.locked);
    const drop =
      pointer === null
        ? current.drop
        : dropAt(toScene(camera.current(), pointer), ids, current.copy);
    if (drop?.ok !== true || ids.length === 0) {
      gesture.end(false);
      return;
    }
    // Off every artboard: they become artboards where they were dropped.
    const at =
      drop.parent === page
        ? {
            positions: ids.map((id) => {
              const start = current.starts.get(id) as Rect;
              return {
                x: Math.round(start.x + current.delta.x),
                y: Math.round(start.y + current.delta.y),
              };
            }),
          }
        : {};
    const target = { nodeIds: ids, parent: drop.parent, index: drop.index, ...at };
    if (current.copy) {
      const copied = gesture.run("duplicateNodes", target);
      if (copied.ok) setSelection([...(copied.output as { nodeIds: NodeId[] }).nodeIds]);
    } else {
      gesture.run("moveNodes", target);
    }
    gesture.end(true);
  }

  /** True while node `id` has a box and is visible: `visibility` is inherited. */
  function rendered(id: NodeId): boolean {
    const element = scene.elements().get(id);
    if (element === undefined || !boxes.get().has(id)) return false;
    return view?.getComputedStyle(element).getPropertyValue("visibility") !== "hidden";
  }

  /** True for an event target inside the layer of the text being edited. */
  function inTextLayer(target: EventTarget | null): boolean {
    return text !== null && text.layer.element.contains(target as Node | null);
  }

  /**
   * Opens the text editor on `Text` node `id`: its whole text selected, or the caret at window
   * point `at`. `created` for a text the `T` tool just made, in the open gesture.
   */
  function editText(id: NodeId, start: { at: Point | null; created: boolean }): void {
    leaveText();
    setTool("move");
    const node = doc.nodes[id];
    // Only a text the canvas can select and that renders: the layer goes over its box.
    if (node?.type !== "Text" || pruneSelection(doc, [id], page).length === 0) return;
    // Culled, its artboard may not be mounted yet (selected before the frame that mounts it, or
    // too small on screen): mounted now, the layer needs its element.
    const artboard = scene.artboardOf(id);
    if (artboard !== null && !scene.isMounted(artboard)) {
      scene.mount(artboard);
      boxes.mounted([artboard]);
      paint = null;
      hoverStale = true;
      requestFrame();
    }
    if (!boxes.get().has(id)) return;
    const edit: TextEdit = {
      id,
      layer: createTextEditor({
        layer,
        tag: () => textTag(id, node.tag),
        preserve: () => preservesText(id),
        rich: richTextOf(node),
        rangeCss: (styles) => layerCss(resolveStyles(inShownMode(), styles)),
        onToggle: (kind) => {
          if (text === edit) toggleText(kind);
        },
        onInput: (raw, edited) => {
          if (text === edit) typed(raw, edited);
        },
        onSelect: () => {
          if (text !== edit) return;
          showCaret();
          reportTextSelection();
        },
        onLeave: () => {
          if (text === edit) leaveText();
        },
        onHistory: (kind) => gesture.history(kind),
        platform,
      }),
      created: start.created ? "open" : null,
      before: null,
      inline: false,
      shift: { x: 0, y: 0 },
      color: "#000000",
      caretOn: true,
      blink: null,
    };
    text = edit;
    exemptChanged([]);
    hover = null;
    placeText();
    edit.layer.focus();
    if (start.at === null) edit.layer.selectAll();
    else edit.layer.caretAt(start.at);
    showCaret();
    updateCursor();
  }

  /**
   * What the person typed goes to the document at once, in the gesture: `setText` collapses it as
   * an import would. A burst of typing is one gesture, so one history entry and one save. `edited`
   * is the part of the stored text the change replaced, when the editor knows it (#241).
   */
  function typed(raw: string, edited?: EditedSpan): void {
    const edit = text;
    if (edit === null) return;
    // The gesture the text was created in ended on its own (idle): the creation is history.
    if (edit.created === "open" && !gesture.active()) edit.created = "committed";
    const node = doc.nodes[edit.id];
    if (!gesture.active()) edit.before = node?.type === "Text" ? node.text : null;
    const input =
      edited === undefined
        ? { nodeId: edit.id, text: raw }
        : { nodeId: edit.id, text: raw, edited };
    const result = gesture.run("setText", input);
    // The document cannot change now (it is held): the editor closes on the text it has.
    if (!result.ok) {
      closeText();
      return;
    }
  }

  /** The tag of Text `id` now (an agent or an Undo may change it while it is edited), or `last`. */
  function textTag(id: NodeId, last: TextTag): TextTag {
    const node = doc.nodes[id];
    return node?.type === "Text" ? node.tag : last;
  }

  /** Whether Text `id` keeps its whitespace as written in the mode shown. */
  function preservesText(id: NodeId): boolean {
    const node = doc.nodes[id];
    return node !== undefined && preservesWhiteSpace(resolveStyles(inShownMode(), node.styles));
  }

  /**
   * The selection of the text being edited, as offsets in the document's text, or `null` for a
   * caret: what a toggle or a Typography field writes to.
   */
  function textSelection(): { start: number; end: number } | null {
    if (text === null) return null;
    const { from, to } = text.layer.selected();
    if (from === to) return null;
    const node = doc.nodes[text.id];
    if (node?.type !== "Text") return null;
    const span = documentSpan(text.layer.text(), node.tag, preservesText(text.id), from, to);
    return span.start < span.end ? span : null;
  }

  /** Mod+B, Mod+I or Mod+U on the selection of the text being edited: nothing for a caret. */
  function toggleText(kind: TextToggle): void {
    const edit = text;
    const span = textSelection();
    const node = edit === null ? undefined : doc.nodes[edit.id];
    const element = edit === null ? undefined : scene.elements().get(edit.id);
    if (edit === null || span === null || node?.type !== "Text" || element === undefined) return;
    if (view === null) return;
    const base = baseText(view.getComputedStyle(element));
    const steps = toggleSteps(kind, richTextOf(node), span.start, span.end, base);
    if (steps.length === 0) return;
    // One history entry of its own: the burst of typing before it ends first.
    if (gesture.active()) gesture.end(keepsGesture());
    if (edit.created === "open") edit.created = "committed";
    let ok = true;
    for (const { start, end, property, value } of steps) {
      const input = { nodeId: edit.id, start, end, declarations: [{ property, value }] };
      ok = gesture.run("setTextStyles", input).ok;
      if (!ok) break;
    }
    gesture.end(ok);
  }

  /**
   * False when the open gesture is a burst of typing back on the text it began with (a character
   * typed and deleted, a space the document does not keep): it changed nothing, so its end commits
   * nothing, and what Redo holds is kept.
   */
  function keepsGesture(): boolean {
    if (text === null || text.before === null) return true;
    const node = doc.nodes[text.id];
    const keep = node?.type !== "Text" || node.text !== text.before;
    // Asked as the gesture ends: the text it began with is no measure of the next one (a toggle,
    // a scrub in the panel), which takes its own when typing starts it.
    text.before = null;
    return keep;
  }

  /**
   * True for a press on the text being edited: in its layer, and for an inline node, whose layer
   * covers the lines of its block, on one of the node's own boxes.
   */
  function pressInText(event: PointerEvent): boolean {
    if (text === null || !inTextLayer(event.target)) return false;
    if (!text.inline) return true;
    const element = scene.elements().get(text.id);
    if (element === undefined) return true;
    return Array.from(element.getClientRects()).some(
      (rect) =>
        event.clientX >= rect.left &&
        event.clientX <= rect.right &&
        event.clientY >= rect.top &&
        event.clientY <= rect.bottom,
    );
  }

  /**
   * A press anywhere else in the window than the canvas leaves the text editor too, and so does one
   * on a comment pin or in its thread: they keep their presses from the canvas.
   */
  function onOutsidePress(event: PointerEvent): void {
    if (text === null) return;
    const target = event.target as Node | null;
    // Pointer events target elements: their `closest` finds a section that keeps the editor.
    if ((target as Element | null)?.closest(`[${KEEPS_TEXT_ATTRIBUTE}], [${OVERLAY_ATTRIBUTE}]`)) {
      return;
    }
    if (
      !viewport.contains(target) ||
      comments.contains(target) ||
      layerCard.element.contains(target)
    )
      leaveText();
  }

  /** Tells the app what part of a text is selected now: the Typography fields write to it. */
  function reportTextSelection(): void {
    const span = textSelection();
    options.onTextSelection?.(text === null || span === null ? null : { nodeId: text.id, ...span });
  }

  /**
   * Leaves the text editor and commits what was typed: an unchanged text commits nothing. A text
   * the `T` tool made and that is left empty is not kept.
   */
  function leaveText(): void {
    const edit = text;
    if (edit === null) return;
    // An unfinished composition is committed as the text it shows.
    const shown = edit.layer.shown();
    if (shown !== edit.layer.text()) typed(shown);
    if (text !== edit) return;
    const keep = keepsGesture();
    closeText();
    const node = doc.nodes[edit.id];
    if (edit.created === null || node?.type !== "Text" || node.text !== "") {
      gesture.end(keep);
    } else if (edit.created === "open" && gesture.active()) {
      gesture.end(false);
    } else {
      gesture.run("deleteNodes", { nodeIds: [edit.id] });
      gesture.end(true);
    }
  }

  /** Removes the text editor, committing nothing more. */
  function closeText(): void {
    const edit = text;
    if (edit === null) return;
    text = null;
    exemptChanged([edit.id]);
    if (edit.blink !== null) timers.clearTimeout(edit.blink);
    edit.layer.destroy();
    options.onTextSelection?.(null);
    updateCursor();
    hoverStale = true;
    requestFrame();
  }

  /** Shows the caret now, and blinks it from now: after input or a move of the caret. */
  function showCaret(): void {
    const edit = text;
    if (edit === null) return;
    if (edit.blink !== null) timers.clearTimeout(edit.blink);
    edit.caretOn = true;
    const blink = () => {
      if (text !== edit) return;
      edit.caretOn = !edit.caretOn;
      edit.blink = timers.setTimeout(blink, CARET_BLINK_MS);
      requestFrame();
    };
    edit.blink = timers.setTimeout(blink, CARET_BLINK_MS);
    requestFrame();
  }

  /**
   * Puts the text layer exactly over the edited node's text, with the node's computed text styles:
   * at every frame, since typing, an agent's write or a font that loads can move or restyle it.
   */
  function placeText(): void {
    const edit = text;
    if (edit === null || view === null) return;
    const element = scene.elements().get(edit.id);
    const box = boxes.get().get(edit.id);
    // Not rendered at this frame: the layer stays where it was.
    if (element === undefined || box === undefined) return;
    const computed = view.getComputedStyle(element);
    const color = computed.getPropertyValue("color");
    if (color !== "") edit.color = color;
    edit.layer.dropLeading(leadingDropped(element));
    const inline =
      computed.getPropertyValue("display") === "inline" ? inlinePlacement(element, computed) : null;
    edit.inline = inline !== null;
    if (inline === null) {
      edit.layer.setStyle(textLayerStyle(computed, { box, indent: null }));
      return;
    }
    const placed = (): TextPlacement => ({
      box: translate(inline.box, edit.shift),
      indent: inline.indent,
    });
    edit.layer.setStyle(textLayerStyle(computed, placed()));
    // Where a line's glyphs sit in it depends on the font: measured on the first line, while the
    // layer holds the very text the scene shows.
    const node = doc.nodes[edit.id];
    if (node?.type !== "Text" || node.text !== edit.layer.text()) return;
    const wanted = firstTextBox(element);
    const shown = firstTextBox(edit.layer.element);
    if (wanted === null || shown === null) return;
    const dx = wanted.x - shown.x;
    const dy = wanted.y - shown.y;
    if (Math.abs(dx) < 1 / 128 && Math.abs(dy) < 1 / 128) return;
    edit.shift = { x: edit.shift.x + dx, y: edit.shift.y + dy };
    edit.layer.setStyle(textLayerStyle(computed, placed()));
  }

  /**
   * Where the lines of an inline node are laid out again: the content box of the block that holds
   * its lines, from the top of the node's first line, which starts `indent` in. `null` where the
   * node has no box to read.
   */
  function inlinePlacement(element: Element, computed: CSSStyleDeclaration): TextPlacement | null {
    const first = element.getClientRects()[0];
    if (first === undefined || view === null) return null;
    let block = element.parentElement;
    while (
      block !== null &&
      INLINE_DISPLAYS.has(view.getComputedStyle(block).getPropertyValue("display"))
    ) {
      block = block.parentElement;
    }
    if (block === null) return null;
    const blockStyle = view.getComputedStyle(block);
    const outer = windowToScene(block.getBoundingClientRect());
    const start = windowToScene(first);
    const left =
      outer.x + length(blockStyle, "border-left-width") + length(blockStyle, "padding-left");
    const right =
      outer.x +
      outer.width -
      length(blockStyle, "border-right-width") -
      length(blockStyle, "padding-right");
    return {
      box: {
        x: left,
        y: start.y + length(computed, "border-top-width") + length(computed, "padding-top"),
        width: Math.max(0, right - left),
        height: start.height,
      },
      indent:
        start.x + length(computed, "border-left-width") + length(computed, "padding-left") - left,
    };
  }

  /**
   * True when the scene's text in `element` starts with a space Chrome does not lay out: at the
   * start of a line, or after another space. Only an inline tag's text starts with one.
   */
  function leadingDropped(element: Element): boolean {
    const first = element.firstChild;
    // Not laid out at all (a test's DOM): nothing is known to be dropped.
    if (first?.nodeType !== 3 || element.getClientRects().length === 0) return false;
    if (first.nodeValue?.startsWith(" ") !== true) return false;
    const range = dom.createRange();
    range.setStart(first, 0);
    range.setEnd(first, 1);
    return !Array.from(range.getClientRects()).some((rect) => rect.width > 0);
  }

  /** The box of the first line of text in `element`, in scene coordinates; `null` without text. */
  function firstTextBox(element: Element): Rect | null {
    const range = dom.createRange();
    range.selectNodeContents(element);
    const first = Array.from(range.getClientRects()).find((rect) => rect.width > 0);
    return first === undefined ? null : windowToScene(first);
  }

  /** What the HUD draws of the text being edited: its caret, or its selected text. */
  function textView(): HudView["text"] {
    if (text === null) return null;
    const { caret, ranges } = text.layer.selection();
    return {
      caret: caret === null || !text.caretOn ? null : windowToScene(caret),
      color: text.color,
      ranges: ranges.map(windowToScene),
    };
  }

  /**
   * The `T` tool: a new, empty text where the person clicked (screen point `at`), in the frame
   * under the pointer at the place nearest it, or on the page as an artboard off every artboard.
   * Its editor opens at once: creating it and typing in it are one gesture.
   */
  function createText(at: Point): void {
    const point = toScene(camera.current(), at);
    const place = placeAt(point, NEW_TEXT_TAGS);
    if (place === null) return;
    gesture.begin();
    const created = gesture.run("createNode", {
      parent: place.parent,
      index: place.index,
      type: "Text",
      tag: place.tag,
      text: "",
      // On the page, an artboard where the click is: never placed past the page's artboards first.
      ...(place.parent === page
        ? { position: { x: Math.round(point.x), y: Math.round(point.y) } }
        : {}),
    });
    if (!created.ok) {
      gesture.end(false);
      return;
    }
    const id = (created.output as { nodeId: NodeId }).nodeId;
    setSelection([id]);
    editText(id, { at: null, created: true });
    // A text that does not render cannot be typed in: it is not kept.
    if (text === null) gesture.end(false);
  }

  /**
   * Where a node made at scene point `point` goes: in the deepest frame under it that takes one of
   * `tags`, the first it takes, at the place nearest the point; on the page when nothing is under
   * it; `null` where no frame takes it.
   */
  function placeAt<Tag extends NodeTag>(
    point: Point,
    tags: readonly [Tag, ...Tag[]],
  ): NewPlace<Tag> | null {
    if (page === null) return null;
    const path = hitTest(paintEntries().entries, point);
    if (path === null) {
      const index = getChildren(doc, page).length;
      return { parent: page, index, tag: tags[0], line: null, container: null };
    }
    for (const id of path.toReversed()) {
      if (doc.nodes[id]?.type !== "Frame") continue;
      for (const tag of tags) {
        if (!checkNesting(doc, id, [{ tag, children: [] }]).ok) continue;
        const slot = slotAt(id, getChildren(doc, id), { tag, styles: {} }, point);
        return { parent: id, ...slot, tag, container: boxes.get().get(id) ?? null };
      }
    }
    return null;
  }

  /**
   * The `F` tool's drag released at screen point `at`: an artboard where it was drawn, or a child
   * of the frame the drag started in, at the place nearest that point, its size written as a resize
   * writes it. The frame is then selected, and the move tool is back.
   */
  function createFrame(origin: Point, at: Point): void {
    const place = placeAt(origin, NEW_FRAME_TAGS);
    if (place === null || page === null) return;
    const { x, y, width, height } = drawnFrame(origin, toScene(camera.current(), at));
    gesture.begin();
    const created =
      place.parent === page
        ? gesture.run("createArtboard", {
            pageId: page,
            name: newArtboardName(),
            width,
            height,
            position: { x, y },
          })
        : gesture.run("createNode", {
            parent: place.parent,
            index: place.index,
            type: "Frame",
            tag: place.tag,
          });
    if (!created.ok) {
      gesture.end(false);
      return;
    }
    const id = (created.output as { nodeId: NodeId }).nodeId;
    if (place.parent !== page && !runSteps(sizeSteps(id, { width, height }))) {
      gesture.end(false);
      return;
    }
    setSelection([id]);
    gesture.end(true);
    setTool("move");
  }

  /** The steps that give node `id`, just created with no styles, the size `size`. */
  function sizeSteps(id: NodeId, size: Size): Step[] {
    const none = { x: 0, y: 0, width: 0, height: 0 };
    const target = { ...none, ...size };
    const position = doc.relations[id]?.position ?? null;
    return resizeSteps(
      inShownMode(),
      id,
      none,
      target,
      EMPTY_METRICS,
      position,
      doc.nodes[id]?.styles ?? {},
      new Set(),
    );
  }

  /** "Artboard", or "Artboard 2" and on, the first that no artboard of the page has. */
  function newArtboardName(): string {
    const names = new Set(
      page === null ? [] : getChildren(doc, page).map((id) => doc.nodes[id]?.name),
    );
    if (!names.has("Artboard")) return "Artboard";
    let count = 2;
    while (names.has(`Artboard ${count}`)) count++;
    return `Artboard ${count}`;
  }

  /** Where files dropped at scene point `point` go. */
  function filesPlace(point: Point): InsertPlace | null {
    const place = placeAt(point, IMAGE_TAGS);
    if (place === null || page === null) return null;
    if (place.parent === page) {
      const at = { x: Math.round(point.x), y: Math.round(point.y) };
      return { page, parent: page, after: undefined, at };
    }
    const after = getChildren(doc, place.parent)[place.index - 1] ?? null;
    return { page, parent: place.parent, after };
  }

  function insertPlace(layers?: PastedLayers): InsertPlace | null {
    if (page === null) return null;
    const last = documentOrder(selection).at(-1);
    if (last === undefined) return { page, parent: page, after: undefined };
    if (layers?.artboards === true) {
      return { page, parent: page, after: doc.relations[last]?.parent === page ? last : undefined };
    }
    const own = layers !== undefined && selection.every((id) => layers.own.includes(id));
    if (!own && selection.length === 1 && doc.nodes[last]?.type === "Frame") {
      return { page, parent: last, after: undefined };
    }
    return { page, parent: doc.relations[last]?.parent ?? page, after: last };
  }

  /**
   * `place`, then the places around it, outward: after each frame that holds it, and the page. What
   * does not fit where it was asked for (an image in a paragraph, say) goes in the nearest that
   * takes it. Empty when the page or the parent is gone.
   */
  function placesFrom(place: InsertPlace): InsertPlace[] {
    if (!Object.hasOwn(doc.pages, place.page)) return [];
    const places = [place];
    for (let { parent } = place; parent !== place.page;) {
      const above = doc.relations[parent]?.parent;
      if (above === undefined) return [];
      places.push({ page: place.page, parent: above, after: parent });
      parent = above;
    }
    return places;
  }

  /**
   * Why nothing goes in `parent` any more, a person asking: it, or a frame around it, was locked or
   * hidden since. `null` when something can.
   */
  function closedPlace(parent: ParentId): CommandRefusal | null {
    for (let id = parent; Object.hasOwn(doc.nodes, id);) {
      const node = doc.nodes[id]!;
      if (node.locked || node.hidden) {
        const reason = node.locked ? "locked" : "hidden";
        return {
          ok: false,
          reason,
          message: `The frame “${node.name}” it was going to is ${reason}.`,
        };
      }
      const above = doc.relations[id]?.parent;
      if (above === undefined) return null;
      id = above;
    }
    return null;
  }

  /** The index `place` is at now. One whose neighbour left its parent is at the end. */
  function placeIndex({ parent, after }: InsertPlace): number {
    const siblings = getChildren(doc, parent);
    if (after === null) return 0;
    const index = after === undefined ? -1 : siblings.indexOf(after);
    return index < 0 ? siblings.length : index + 1;
  }

  /**
   * Runs `insert` in a gesture of its own, one history entry, at the first of the places around
   * `place` that takes it, then selects and shows what it inserted.
   */
  function insertAt<Run extends { ok: true; nodeIds: readonly NodeId[] }>(
    place: InsertPlace,
    insert: (place: InsertPlace, index: number) => Run | CommandRefusal,
  ): Run | CommandRefusal {
    // What the person is in the middle of (a drag, a burst of typing) is an entry of its own.
    const busy = drag !== null || text !== null;
    if (gesture.active()) gesture.end(keepsGesture());
    const closed = closedPlace(place.parent);
    if (closed !== null) return closed;
    let refusal: CommandRefusal | null = null;
    for (const at of placesFrom(place)) {
      gesture.begin();
      const inserted = insert(at, placeIndex(at));
      gesture.end(inserted.ok && inserted.nodeIds.length > 0);
      if (!inserted.ok) {
        // The place asked for says why: the ones around it were only tried.
        refusal ??= inserted;
        continue;
      }
      if (inserted.nodeIds.length > 0 && !busy && place.page === page) {
        // Without what an agent's write that waited for the gesture took away since.
        setSelection(pruneSelection(doc, inserted.nodeIds, page));
        // What was dropped is where it was dropped.
        if (place.at === undefined) revealing = { ids: [...inserted.nodeIds], ifHidden: true };
        requestFrame();
      }
      return inserted;
    }
    return (
      refusal ?? {
        ok: false,
        reason: "gone",
        message: "The place it was going to is no longer in the document.",
      }
    );
  }

  function insertImages(place: InsertPlace, images: readonly InsertedImage[]): CommandRun {
    const inserted = insertAt(place, ({ parent, at }, index) => {
      const onPage = parent === place.page;
      const widest = onPage ? Infinity : innerWidth(parent);
      const nodeIds: NodeId[] = [];
      let x = at?.x ?? 0;
      for (const [i, { src, width, height }] of images.entries()) {
        const scale = Math.min(1, widest / width);
        const size = {
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
        };
        const created = gesture.run("createNode", {
          parent,
          index: index + i,
          type: "Image",
          tag: "img",
          src,
          ...(at === undefined ? {} : { position: { x, y: at.y } }),
        });
        if (!created.ok) return created;
        const id = (created.output as { nodeId: NodeId }).nodeId;
        for (const step of sizeSteps(id, size)) {
          const sized = gesture.run(step.name, step.input);
          if (!sized.ok) return sized;
        }
        nodeIds.push(id);
        x += size.width + ARTBOARD_GAP_PX;
      }
      const refused = at === undefined ? spaceArtboards(nodeIds) : null;
      return refused ?? { ok: true, nodeIds };
    });
    return inserted.ok ? { ok: true, output: { nodeIds: inserted.nodeIds } } : inserted;
  }

  /** True for a node whose width only its box tells (`widthNeedsRender`). */
  function widthUntold(id: NodeId): boolean {
    return widthNeedsRender(doc.nodes[id]?.styles ?? {}, doc.tokens);
  }

  /** True for an Image node whose element shows no image yet. */
  function imageAwaited(id: NodeId): boolean {
    const element = scene.element(id) as HTMLImageElement | undefined;
    return !((element?.naturalWidth ?? 0) > 0);
  }

  /** The natural sizes of the images the canvas shows, by address: another of one loads as large. */
  function loadedSizes(): Map<string, ImageSize> {
    const sizes = new Map<string, ImageSize>();
    for (const { src, naturalWidth: width, naturalHeight: height } of layer.querySelectorAll(
      "img",
    )) {
      if (width > 0 && height > 0) sizes.set(src, { width, height });
    }
    return sizes;
  }

  /** The Image nodes artboard `id` holds, itself included. */
  function imagesIn(
    id: NodeId,
    children: ReadonlyMap<ParentId, readonly NodeId[]>,
  ): { id: NodeId; src: string }[] {
    return [id, ...getDescendants(doc, id, children)].flatMap((each) => {
      const node = doc.nodes[each];
      return node?.type === "Image" ? [{ id: each, src: node.src }] : [];
    });
  }

  function readImageSizes(
    place: InsertPlace,
    pasted?: { html: string; added: ReadonlyMap<string, string> },
  ): Promise<void> | null {
    // Dropped, an artboard goes where the pointer is; in a frame, nothing is spaced.
    if (place.at !== undefined || place.parent !== page) return null;
    const images = new Map<string, string[]>();
    const want = (src: string, ...own: string[]) => {
      const hash = assetHash(src);
      if (hash === undefined || imageSizes.get(src) !== undefined || images.has(src)) return;
      images.set(src, [...own, resources.libraryImage(hash)]);
    };
    // One just added is in no design: a server may not give it before it is.
    for (const [source, src] of pasted?.added ?? []) {
      want(src, ...(/^data:/i.test(source) ? [source] : []));
    }
    for (const [, src = ""] of pasted?.html.matchAll(IMAGE_SOURCE) ?? []) want(src);
    const children = childrenIndex(doc);
    for (const id of artboardsToMeasure(scene.artboards().filter(widthUntold))) {
      for (const image of imagesIn(id, children)) if (imageAwaited(image.id)) want(image.src);
    }
    return images.size === 0 ? null : imageSizes.read(images);
  }

  async function missingImages(
    nodeIds: readonly NodeId[],
    added: ReadonlySet<string>,
  ): Promise<string[]> {
    const children = childrenIndex(doc);
    const shown = new Set<string>();
    for (const id of nodeIds.flatMap((root) => [root, ...getDescendants(doc, root, children)])) {
      const node = doc.nodes[id];
      if (node === undefined) continue;
      if (node.type === "Image") shown.add(node.src);
      for (const src of backgroundAssetReferences(node)) shown.add(src);
    }
    const asked = [...shown].filter((src) => assetHash(src) !== undefined && !added.has(src));
    const sizes = await Promise.all(asked.map((src) => readImageSize(imageUrl(resources, src))));
    return asked.filter((_, i) => sizes[i] === null);
  }

  async function notLoading(sources: readonly string[]): Promise<string[]> {
    const unknown = sources.filter((src) => imageSizes.get(src) === undefined);
    // Waited for a while only: what is pasted waits too.
    if (unknown.length > 0) {
      await imageSizes.read(new Map(unknown.map((src) => [src, [imageUrl(resources, src)]])));
    }
    return unknown.filter((src) => imageSizes.get(src) === undefined);
  }

  /** Of artboards `ids`, those whose width must be measured: a culled one keeps its box, in one mode. */
  function artboardsToMeasure(ids: readonly NodeId[]): NodeId[] {
    if (layoutModes(doc.tokens).length > 1) return [...ids];
    return ids.filter((id) => scene.isMounted(id) || !boxes.known(id));
  }

  /**
   * How far right of its position each of artboards `ids` of the shown page reaches, in the token
   * mode where it is the widest and with its images loaded; `null` for one with no box or an empty
   * one: hidden, or nothing in it yet.
   */
  function measuredWidths(ids: readonly NodeId[]): Map<NodeId, number | null> {
    boxes.get();
    const measured = artboardsToMeasure(ids);
    const culled = measured.filter((id) => !scene.isMounted(id));
    if (culled.length > 0) {
      // Mounted for their boxes, then culled again.
      for (const id of culled) scene.mount(id);
      boxes.mounted(culled);
      paint = null;
      hoverStale = true;
      requestFrame();
    }
    const widest = new Map<NodeId, number>();
    const note = (id: NodeId, box: Rect | undefined) => {
      if (box === undefined || box.width <= 0) return;
      const right = box.x + box.width - (doc.relations[id]?.position?.x ?? 0);
      const width = Math.ceil(right - ARRANGE_EPSILON_PX);
      widest.set(id, Math.max(widest.get(id) ?? 0, width));
    };
    const known = boxes.get();
    const now = new Set(measured);
    for (const id of ids) if (!now.has(id)) note(id, known.get(id));

    const elements = new Map<NodeId, Element>();
    const standIns: [image: Element, standIn: Element][] = [];
    let loaded: Map<string, ImageSize> | undefined;
    const children = childrenIndex(doc);
    for (const id of measured) {
      for (const image of imagesIn(id, children)) {
        const element = scene.element(image.id) as HTMLImageElement | undefined;
        if (element === undefined || !imageAwaited(image.id)) continue;
        const size = imageSizes.get(image.src) ?? (loaded ??= loadedSizes()).get(element.src);
        if (size === undefined) continue;
        const standIn = imageStandIn(element, size);
        element.replaceWith(standIn);
        standIns.push([element, standIn]);
        if (image.id === id) elements.set(id, standIn);
      }
      const element = scene.element(id);
      if (element !== undefined && !elements.has(id)) elements.set(id, element);
    }
    // All before the next frame: nothing of it shows.
    const shown = scene.shownMode();
    for (const mode of layoutModes(doc.tokens)) {
      scene.showMode(mode);
      for (const [id, box] of measure(layer, elements)) note(id, box);
    }
    scene.showMode(shown);
    for (const [image, standIn] of standIns) standIn.replaceWith(image);
    return new Map(ids.map((id) => [id, widest.get(id) || null]));
  }

  /**
   * Of `ids`, which a command just placed, puts the artboards of the shown page where they go once
   * their widths and those of the page's others are measured (#8): the command counted
   * `ARTBOARD_FALLBACK_WIDTH_PX` for each one whose styles do not tell. In the gesture of the
   * command, as a change of its own: the host that runs it again measures nothing. The refusal, when
   * there is no room for them: the gesture is then to be cancelled.
   */
  function spaceArtboards(ids: readonly NodeId[]): CommandRefusal | null {
    const placed = ids.filter((id) => doc.relations[id]?.parent === page);
    const untold = scene.artboards().filter(widthUntold);
    if (page === null || placed.length === 0 || untold.length === 0) return null;
    const widths = new ArtboardWidths(doc.tokens, {
      nodes: measuredWidths(untold),
      added: new Map(),
    });
    const placer = artboardPlacer(doc, page, widths, new Set(placed));
    const positions: { nodeId: NodeId; x: number; y: number }[] = [];
    for (const id of placed) {
      const to = placer.next(doc.nodes[id]?.styles ?? {}, id);
      if (to === null) return { ok: false, reason: "rejected", message: noRoomForArtboards(page) };
      const at = doc.relations[id]?.position;
      if (at?.x !== to.x || at.y !== to.y) positions.push({ nodeId: id, ...to });
    }
    if (positions.length === 0) return null;
    const moved = gesture.run("setArtboardPositions", { positions });
    return moved.ok ? null : moved;
  }

  /** Runs a command that places artboards, then spaces those of `placed`: one history entry. */
  function runSpaced(
    name: "duplicateNodes" | "moveNodes",
    input: unknown,
    placed: (output: unknown) => readonly NodeId[],
  ): CommandRun {
    if (gesture.active()) gesture.end(keepsGesture());
    gesture.begin();
    const ran = gesture.run(name, input);
    const result = ran.ok ? (spaceArtboards(placed(ran.output)) ?? ran) : ran;
    gesture.end(result.ok);
    return result;
  }

  function moveNodes(input: {
    nodeIds: readonly NodeId[];
    parent: ParentId;
    index: number;
  }): CommandRun {
    const arriving = input.nodeIds.filter((id) => doc.relations[id]?.parent !== input.parent);
    const untold = [...scene.artboards(), ...arriving].some(widthUntold);
    if (input.parent !== page || arriving.length === 0 || !untold) {
      return options.runCommand("moveNodes", input);
    }
    return runSpaced("moveNodes", input, () => arriving);
  }

  /** The width inside the artboard that holds node `id`: an image in it is no wider. */
  function innerWidth(id: NodeId): number {
    const artboard = artboardOf(doc, id) ?? id;
    const box = boxes.get().get(artboard) ?? estimated(artboard);
    const { padding, border } = (readMetrics(artboard) ?? EMPTY_METRICS).box;
    const inner = box.width - padding.left - padding.right - border.left - border.right;
    return inner >= 1 ? inner : Infinity;
  }

  function insertMarkup(place: InsertPlace, markup: InsertedMarkup): InsertedMarkupRun {
    const inserted = insertAt(place, ({ parent }, index) => {
      const result = gesture.run("insertHtml", {
        parent,
        index,
        html: markup.html,
        ...(markup.notAdded.length === 0 ? {} : { notAdded: [...markup.notAdded] }),
      });
      if (!result.ok) return result;
      const { nodeIds, diagnostics } = result.output as InsertHtmlOutput;
      return spaceArtboards(nodeIds) ?? { ok: true, nodeIds, diagnostics };
    });
    if (!inserted.ok) return inserted;
    return {
      ok: true,
      output: { nodeIds: [...inserted.nodeIds], diagnostics: inserted.diagnostics },
    };
  }

  /**
   * What aligning or distributing moves: the selected artboards and absolute nodes, one inside
   * another left out; `flow` when one of them is placed by its container instead.
   */
  function arrangeNodes(): { ids: NodeId[]; flow: boolean } {
    if (arranging === null) {
      const ids = topmost(
        selection.filter((id) => Object.hasOwn(doc.nodes, id)),
        (id) => doc.relations[id]?.parent,
      );
      const shown = inShownMode();
      arranging = { ids, flow: ids.some((id) => moveKind(shown, id) === "flow") };
    }
    return arranging;
  }

  function arrangeable(action: ArrangeActionId): Arrangeable {
    // A selection this small never needs its layout read.
    if (selection.length < leastBoxes(action)) return "few";
    const { ids, flow } = arrangeNodes();
    if (ids.length < leastBoxes(action)) return "few";
    return flow ? "flow" : "ok";
  }

  /** Aligns or distributes the selection, as one history entry. False when it cannot. */
  function arrange(action: ArrangeActionId): boolean {
    if (text !== null || drag !== null) return false;
    // A nudge or a scrub in progress is an entry of its own.
    if (gesture.active()) gesture.end(true);
    if (arrangeable(action) !== "ok") return false;
    const measured = boxes.get();
    const ids = arrangeNodes().ids.filter((id) => measured.has(id));
    if (ids.length < leastBoxes(action)) return false;
    const starts = ids.map((id) => measured.get(id) as Rect);
    const positions: { nodeId: NodeId; x: number; y: number }[] = [];
    const steps: Step[] = [];
    for (const [i, raw] of arrangeDeltas(action, starts).entries()) {
      const delta = { x: settled(raw.x), y: settled(raw.y) };
      if (delta.x === 0 && delta.y === 0) continue;
      const id = ids[i] as NodeId;
      const position = doc.relations[id]?.position;
      if (position !== undefined) {
        const x = Math.round(position.x + delta.x);
        const y = Math.round(position.y + delta.y);
        if (x !== position.x || y !== position.y) positions.push({ nodeId: id, x, y });
        continue;
      }
      const metrics = readMetrics(id);
      if (metrics === null) continue;
      steps.push(...moveAbsoluteSteps(inShownMode(), id, delta, metrics));
    }
    if (positions.length > 0) steps.push({ name: "setArtboardPositions", input: { positions } });
    // Already in place: no entry.
    if (steps.length === 0) return true;
    gesture.begin();
    gesture.end(runSteps(steps));
    return true;
  }

  /** A comment on the deepest node at screen point `at`; nothing on empty canvas. */
  function commentAt(at: Point): void {
    const target = hitPath(at)?.at(-1);
    if (target !== undefined) comments.compose(target);
  }

  /**
   * What a press at `at` selects: as a click, except that a selected node under the pointer stays
   * the one pressed (the deepest such), so a press on a nested selection does not go back out.
   */
  function pressTarget(at: Point): NodeId | null {
    const target = targetAt(at, deep ? "deepest" : "outermost");
    if (deep || target === null) return target;
    const path = hitPath(at);
    if (path === null || !path.includes(target)) return target;
    return path.findLast((id) => selection.includes(id)) ?? target;
  }

  /** A press the browser took back (a touch turned into a scroll, say): nothing it did is kept. */
  function onPointerCancel(event: PointerEvent): void {
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const ended = drag;
    drag = null;
    if (viewport.hasPointerCapture?.(event.pointerId))
      viewport.releasePointerCapture(event.pointerId);
    if (ended.kind === "move" || ended.kind === "resize" || ended.kind === "spacing") {
      gesture.end(false);
    }
    // The selection before this press, pruned with every change since.
    if (ended.kind !== "pan" && ended.kind !== "create" && ended.kind !== "frame") {
      setSelection(beforePresses[1]);
    }
    updateCursor();
    hoverStale = true;
    requestFrame();
  }

  function onPointerUp(event: PointerEvent): void {
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const ended = drag;
    drag = null;
    if (viewport.hasPointerCapture?.(event.pointerId))
      viewport.releasePointerCapture(event.pointerId);
    if (ended.kind === "marquee" && !ended.moved && !event.shiftKey) setSelection([]);
    if (ended.kind === "press" && !ended.moved && ended.single !== null) {
      setSelection([ended.single]);
    }
    if (ended.kind === "move") finishMove(ended);
    if (ended.kind === "resize" || ended.kind === "spacing") gesture.end(true);
    // At the release: the press's own focus change is over, so the new text keeps the keyboard.
    if (ended.kind === "create" && ended.tool === "text") createText(ended.at);
    if (ended.kind === "create" && ended.tool === "comment") commentAt(ended.at);
    // A click draws nothing, and the tool stays.
    if (ended.kind === "frame" && ended.moved) createFrame(ended.origin, localPoint(event));
    updateHoverHandles(localPoint(event));
    updateCursor();
    hoverStale = true;
    requestFrame();
  }

  function capture(event: PointerEvent): void {
    try {
      viewport.setPointerCapture?.(event.pointerId);
    } catch {
      // A pointer that is already gone cannot be captured: nothing to follow.
    }
  }

  function onDoubleClick(event: MouseEvent): void {
    // Two presses with the hand were a pan; in the text being edited, they select a word.
    if (!picksNodes() || spaceHeld || inTextLayer(event.target)) return;
    const at = localPoint(event);
    const before = beforePresses[0];
    const path = hitPath(at);
    // From the selection before the double-click, if it is on this path; else from the one now.
    const base = path !== null && path.some((id) => before.includes(id)) ? before : selection;
    const target = targetAt(at, "deeper", base);
    if (target === null) return;
    setSelection([target]);
    // On a text, it opens the text editor, the caret where the pointer is.
    if (!readOnly && doc.nodes[target]?.type === "Text") {
      editText(target, { at: { x: event.clientX, y: event.clientY }, created: false });
    }
  }

  function onWheel(event: WheelEvent): void {
    event.preventDefault();
    showPageCamera();
    const at = localPoint(event);
    pointer = at;
    const unit =
      event.deltaMode === 1 ? LINE_PX : event.deltaMode === 2 ? viewportSize().height : 1;
    let dx = event.deltaX * unit;
    let dy = event.deltaY * unit;
    // A pinch arrives as a wheel event with Ctrl, on every platform.
    if (event.ctrlKey || (isMac && event.metaKey)) {
      const delta = Math.min(WHEEL_ZOOM_MAX_DELTA, Math.max(-WHEEL_ZOOM_MAX_DELTA, dy));
      const ratio = view?.devicePixelRatio ?? 1;
      const anchor =
        zoomAnchor !== null && zoomAnchor.screen.x === at.x && zoomAnchor.screen.y === at.y
          ? zoomAnchor
          : { screen: at, scene: toScene(roundToPixel(exact, ratio), at) };
      // The camera at this zoom that shows the anchor's scene point under the cursor, then zoomed.
      const from: Camera = {
        x: at.x - anchor.scene.x * exact.zoom,
        y: at.y - anchor.scene.y * exact.zoom,
        zoom: exact.zoom,
      };
      moveCamera(zoomAt(from, at, Math.exp(-delta * WHEEL_ZOOM_SPEED)), WHEEL_ZOOM_MS, anchor);
      return;
    }
    // A mouse's vertical wheel with Shift scrolls sideways.
    if (event.shiftKey && dx === 0) [dx, dy] = [dy, 0];
    moveCamera(panBy(exact, -dx, -dy), camera.remaining());
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || isEditable(event.target)) return;
    if (text !== null) {
      // A key that missed the text being edited (the focus went elsewhere with no press): no
      // canvas command runs on a node whose text is open. Escape leaves; the keys go back to it.
      if (actionForKey(event, platform, [actionById("leave-text")]) !== undefined) leaveText();
      else text.layer.focus();
      return;
    }
    if (deep !== deepModifier(event)) {
      deep = deepModifier(event);
      hoverStale = true;
      requestFrame();
    }
    // The canvas's keys, from the registry: its actions and its gestures.
    const action = actionForKey(event, platform, CANVAS_KEYS)?.id as CanvasKeyId | undefined;
    switch (action) {
      case "pan":
        event.preventDefault();
        if (!spaceHeld) {
          spaceHeld = true;
          updateCursor();
        }
        return;
      case "select-parent":
        if (cancelGesture()) return;
        if (tool !== "move") {
          setTool("move");
          return;
        }
        setSelection(escapeSelection(doc, selection));
        return;
      case "nudge":
      case "nudge-big":
        if (readOnly || drag !== null || selection.length === 0) return;
        event.preventDefault();
        nudging.add(event.key);
        gesture.touch();
        nudge(event.key, action === "nudge-big" ? NUDGE_BIG_PX : NUDGE_PX);
        return;
      case "move-tool":
      case "frame-tool":
      case "text-tool":
      case "comment-tool":
      case "hand-tool":
      case "edit-text":
      case "delete":
      case "zoom-to-fit":
      case "zoom-to-selection":
        if (run(action)) event.preventDefault();
        return;
      case undefined:
        return;
    }
  }

  function onKeyUp(event: KeyboardEvent): void {
    if (deep !== deepModifier(event)) {
      deep = deepModifier(event);
      hoverStale = true;
      requestFrame();
    }
    if (sameKey(event.key, PAN_KEY)) {
      spaceHeld = false;
      updateCursor();
    }
    if (nudging.delete(event.key) && nudging.size === 0) gesture.end(true);
  }

  function onBlur(): void {
    spaceHeld = false;
    updateCursor();
    // Keys released elsewhere never come back up here: the nudge ends now.
    if (nudging.size > 0) {
      nudging.clear();
      gesture.end(true);
    }
  }

  /**
   * Escape during a drag or a nudge: the gesture is cancelled, the document back where it was.
   * False when there was none.
   */
  function cancelGesture(): boolean {
    const current = drag;
    if (current?.kind === "frame") {
      // Nothing was made yet: the drawing goes, the tool stays.
      drag = null;
      if (viewport.hasPointerCapture?.(current.pointerId)) {
        viewport.releasePointerCapture(current.pointerId);
      }
      hoverStale = true;
      requestFrame();
      return true;
    }
    const dragging =
      current !== null &&
      (current.kind === "move" || current.kind === "resize" || current.kind === "spacing");
    if (!dragging && nudging.size === 0) return false;
    if (dragging) {
      drag = null;
      if (viewport.hasPointerCapture?.(current.pointerId)) {
        viewport.releasePointerCapture(current.pointerId);
      }
    }
    nudging.clear();
    gesture.end(false);
    if (dragging && current.kind === "move") setSelection(beforePresses[1]);
    updateCursor();
    hoverStale = true;
    requestFrame();
    return true;
  }

  /**
   * Arrow key `key` nudges the selection by `step` pixels: artboards move by as many of the
   * scene's, absolute nodes by as many of their own (a scaled parent shows them scaled); nodes in
   * a flow move one place along it, never by an offset.
   */
  function nudge(key: string, step: number): void {
    const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
    const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
    const ids = documentOrder(
      topmost(
        selection.filter((id) => Object.hasOwn(doc.nodes, id) && !doc.nodes[id]!.locked),
        (id) => doc.relations[id]?.parent,
      ),
    );
    const artboards = new Map<NodeId, Position>();
    const flow: NodeId[] = [];
    const steps: Step[] = [];
    for (const id of ids) {
      const kind = moveKind(inShownMode(), id);
      if (kind === "artboard") {
        const position = doc.relations[id]?.position;
        if (position !== undefined) artboards.set(id, position);
      } else if (kind === "absolute") {
        const metrics = readMetrics(id);
        if (metrics !== null) {
          steps.push(...nudgeAbsoluteSteps(inShownMode(), id, { x: dx, y: dy }, metrics));
        }
      } else flow.push(id);
    }
    steps.push(...moveArtboardSteps(artboards, { x: dx, y: dy }));
    steps.push(...reorderSteps(flow, dx !== 0 ? "x" : "y", (dx || dy) > 0));
    runSteps(steps);
  }

  /**
   * The steps that move the flow nodes `ids` one place along their flow, when the arrow's axis is
   * the flow's: all of them, if they share a parent.
   */
  function reorderSteps(ids: readonly NodeId[], axis: "x" | "y", forward: boolean): Step[] {
    const first = ids[0];
    if (first === undefined) return [];
    const parent = doc.relations[first]?.parent as ParentId;
    if (ids.some((id) => doc.relations[id]?.parent !== parent)) return [];
    const parentNode = doc.nodes[parent];
    if (parentNode === undefined) return [];
    const flow = flowOf(parentNode.styles, doc.nodes[first]!, inShownMode().tokens);
    if (flow.axis !== axis && !flow.wrap) return [];
    const later = forward !== flow.reverse;
    const moving = new Set(ids);
    const siblings = getChildren(doc, parent);
    const remaining = siblings.filter((id) => !moving.has(id));
    const before = siblings
      .slice(0, siblings.indexOf(first))
      .filter((id) => !moving.has(id)).length;
    const index = later ? before + 1 : before - 1;
    if (index < 0 || index > remaining.length) return [];
    return [{ name: "moveNodes", input: { nodeIds: [...ids], parent, index } }];
  }

  function onPointerLeave(): void {
    if (drag !== null) return;
    pointer = null;
    hover = null;
    updateHoverHandles(null);
    requestFrame();
  }

  /** Files dragged over the canvas: where they would land shows, if the canvas takes them. */
  function onFilesOver(event: DragEvent): void {
    const { dataTransfer } = event;
    if (readOnly || dataTransfer === null || !dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    filesOver = toScene(camera.current(), localPoint(event));
    dataTransfer.dropEffect = page === null ? "none" : "copy";
    requestFrame();
  }

  function onFilesGone(event: DragEvent): void {
    // Onto something inside the canvas, they are still over it.
    if (filesOver === null || viewport.contains(event.relatedTarget as Node | null)) return;
    filesOver = null;
    requestFrame();
  }

  function onFilesDropped(event: DragEvent): void {
    const files = Array.from(event.dataTransfer?.files ?? []);
    filesOver = null;
    requestFrame();
    if (readOnly || files.length === 0) return;
    event.preventDefault();
    showPageCamera();
    leaveText();
    options.onFiles?.(files, filesPlace(toScene(camera.current(), localPoint(event))));
  }

  const copied = () => documentOrder(topmost(selection, (id) => doc.relations[id]?.parent));

  function deleteNodes(ids: readonly NodeId[]): CommandRun {
    const nodeIds = ids.filter((id) => Object.hasOwn(doc.nodes, id));
    if (nodeIds.length === 0) return { ok: true, output: null };
    // What the person is in the middle of is an entry of its own, and so is this.
    if (gesture.active()) gesture.end(keepsGesture());
    gesture.begin();
    const deleted = gesture.run("deleteNodes", { nodeIds });
    gesture.end(deleted.ok);
    return deleted;
  }

  function deleteSelection(): void {
    if (selection.length === 0) return;
    options.runCommand("deleteNodes", { nodeIds: selection });
  }

  function duplicateSelection(): void {
    if (selection.length === 0) return;
    const input = { nodeIds: selection };
    const onPage = selection.some((id) => doc.relations[id]?.parent === page);
    const result =
      onPage && scene.artboards().some(widthUntold)
        ? runSpaced("duplicateNodes", input, copiesOf)
        : options.runCommand("duplicateNodes", input);
    if (result.ok) setSelection([...copiesOf(result.output)]);
  }

  function center(): Point {
    const area = freeArea();
    return { x: area.x + area.width / 2, y: area.y + area.height / 2 };
  }

  function run(action: CanvasActionId): boolean {
    if (readOnly && !READING_ACTIONS.has(action)) return false;
    switch (action) {
      case "zoom-in":
        showPageCamera();
        moveCamera(zoomAt(exact, center(), ZOOM_STEP), COMMAND_ZOOM_MS);
        return true;
      case "zoom-out":
        showPageCamera();
        moveCamera(zoomAt(exact, center(), 1 / ZOOM_STEP), COMMAND_ZOOM_MS);
        return true;
      case "zoom-to-100":
        showPageCamera();
        moveCamera(zoomTo(exact, center(), 1), COMMAND_ZOOM_MS);
        return true;
      case "zoom-to-fit":
        showPageCamera();
        moveCamera(fitView(MAX_ZOOM), COMMAND_ZOOM_MS);
        return true;
      case "zoom-to-selection": {
        showPageCamera();
        const measured = boxes.get();
        const bounds = unionRect(selection.flatMap((id) => measured.get(id) ?? []));
        moveCamera(
          bounds === null ? fitView(MAX_ZOOM) : fitRect(bounds, freeArea()),
          COMMAND_ZOOM_MS,
        );
        return true;
      }
      case "select-all":
        // While a text is edited, the menu's items are about its text.
        if (text !== null) text.layer.selectAll();
        else if (page !== null) setSelection(selectAll(doc, selection, page));
        return true;
      case "duplicate":
        if (text !== null) return false;
        duplicateSelection();
        return true;
      case "delete":
        if (text !== null) return false;
        deleteSelection();
        return true;
      case "move-tool":
      case "frame-tool":
      case "text-tool":
      case "comment-tool":
      case "hand-tool":
        if (text !== null || drag !== null) return false;
        setTool(TOOLS[action]);
        return true;
      case "align-left":
      case "align-center":
      case "align-right":
      case "align-top":
      case "align-middle":
      case "align-bottom":
      case "distribute-horizontally":
      case "distribute-vertically":
        return arrange(action);
      case "edit-text": {
        // A selected text opens in the text editor, its whole text selected.
        const id = selection.length === 1 ? selection[0] : undefined;
        if (text !== null || drag !== null || id === undefined) return false;
        if (doc.nodes[id]?.type !== "Text") return false;
        editText(id, { at: null, created: false });
        return true;
      }
    }
  }

  viewport.addEventListener("pointerdown", onPointerDown);
  viewport.addEventListener("pointermove", onPointerMove);
  viewport.addEventListener("pointerup", onPointerUp);
  viewport.addEventListener("pointercancel", onPointerCancel);
  viewport.addEventListener("pointerleave", onPointerLeave);
  viewport.addEventListener("dblclick", onDoubleClick);
  viewport.addEventListener("wheel", onWheel, { passive: false });
  viewport.addEventListener("dragover", onFilesOver);
  viewport.addEventListener("dragleave", onFilesGone);
  viewport.addEventListener("drop", onFilesDropped);
  // The middle button's own autoscroll would fight the pan.
  viewport.addEventListener("mousedown", (event) => {
    if (event.button === 1) event.preventDefault();
  });
  view?.addEventListener("keydown", onKeyDown);
  view?.addEventListener("keyup", onKeyUp);
  view?.addEventListener("blur", onBlur);
  dom.addEventListener("pointerdown", onOutsidePress, true);
  cullingStarts();
  requestFrame();
  if (options.view !== undefined) showAgain(options.view);

  function showAgain(was: ViewState): void {
    for (const [id, one] of was.cameras) if (Object.hasOwn(doc.pages, id)) cameras.set(id, one);
    if (was.page !== null && was.page !== page) scene.showPage(was.page);
    scene.showMode(was.mode);
    setSelection(union([], pruneSelection(doc, was.selection, page)));
  }

  return {
    applyPatches(patches) {
      const change = scene.applyPatches(patches);
      comments.refresh(page);
      paint = null;
      arranging = null;
      // Artboards are laid out apart: on a culled page, only those the change touched are measured
      // again, and an unmounted one it touched forgets its boxes.
      boxes.invalidate(change.all || !scene.culling() ? undefined : change.touched);
      selection = pruneSelection(doc, selection, page);
      // A gesture in progress keeps nothing the selection lost.
      beforePresses = [
        pruneSelection(doc, beforePresses[0], page),
        pruneSelection(doc, beforePresses[1], page),
      ];
      if (drag?.kind === "marquee") drag.base = pruneSelection(doc, drag.base, page);
      if (drag?.kind === "press" && drag.single !== null && !selection.includes(drag.single)) {
        drag.single = null;
      }
      // A node deleted, locked or hidden under a drag (an agent's write, run once an idle gesture
      // ended) stops the drag there: it never moves what can no longer be selected.
      if (drag?.kind === "move" || drag?.kind === "resize" || drag?.kind === "spacing") {
        const ids = drag.kind === "move" ? drag.ids : [drag.id];
        if (pruneSelection(doc, ids, page).length !== ids.length) dropGestureDrag();
      }
      if (hover !== null && !Object.hasOwn(doc.nodes, hover)) hover = null;
      if (text !== null) {
        const node = doc.nodes[text.id];
        // A node that went away, that the canvas could no longer select or that no longer shows
        // (`display: none` or `visibility: hidden`, on it or around it) is no longer edited: nothing is left to commit, the
        // change that took it ended any gesture first.
        if (
          node?.type !== "Text" ||
          pruneSelection(doc, [text.id], page).length === 0 ||
          !rendered(text.id)
        ) {
          closeText();
        } else {
          text.layer.sync(richTextOf(node));
        }
      }
      hoverStale = true;
      requestFrame();
      reportSelection();
      // A mark on an artboard that came or went shows or goes with it.
      if (marks().length > 0) options.onWorking?.();
    },
    selection: () => [...selection],
    select(ids) {
      setSelection(union([], pruneSelection(doc, ids, page)));
      // On a culled page, a node selected out of the DOM is mounted (it is pinned), and the camera
      // goes to it once it is measured.
      const away = selection.filter((id) => {
        const artboard = scene.artboardOf(id);
        return artboard !== null && !scene.isMounted(artboard);
      });
      revealing =
        scene.culling() && away.length > 0 ? { ids: [...selection], ifHidden: false } : null;
      if (revealing !== null) requestFrame();
    },
    reveal(ids) {
      const on = ids.map((id) => pageOf(doc, id)).find((each) => each !== null) ?? null;
      if (on === null || pruneSelection(doc, ids, on).length === 0) return false;
      if (on !== page) scene.showPage(on);
      setSelection(union([], pruneSelection(doc, ids, page)));
      revealing = { ids: [...selection], ifHidden: false };
      revealed = { by: revealing, page, camera: null };
      requestFrame();
      return true;
    },
    layerCard: layerCard.element,
    showCardAt(id) {
      cardNode = id;
      if (id === null) layerCard.element.hidden = true;
      else requestFrame();
    },
    stillRevealed() {
      if (revealed === null || revealed.page !== page) return false;
      const { by, camera: at } = revealed;
      // A node an agent deleted meanwhile left the selection: that is no move of the person's.
      if (!selection.every((id) => by.ids.includes(id))) return false;
      return at === null ? revealing === by : sameCamera(at, exact);
    },
    showView(was) {
      const back = was.page !== null && Object.hasOwn(doc.pages, was.page) ? was.page : page;
      if (back !== page && back !== null) scene.showPage(back);
      // Every page has its camera again, but one it was never shown with.
      for (const [id, one] of was.cameras) if (Object.hasOwn(doc.pages, id)) cameras.set(id, one);
      const kept = back === null ? undefined : was.cameras.get(back);
      revealing = null;
      if (kept !== undefined && !cameraPending) moveCamera(kept, COMMAND_ZOOM_MS);
      setSelection(union([], pruneSelection(doc, was.selection, page)));
    },
    showPage: (pageId) => scene.showPage(pageId),
    measure(id) {
      const box = boxes.get().get(id);
      const metrics = box === undefined ? null : readMetrics(id);
      return box === undefined || metrics === null ? null : { box, metrics };
    },
    computed(id) {
      const element = scene.element(id);
      return element === undefined ? null : (view?.getComputedStyle(element) ?? null);
    },
    shownPage: () => page,
    viewState() {
      const seen = new Map(cameras);
      if (page !== null && !cameraPending) seen.set(page, exact);
      return { page, mode: scene.shownMode(), cameras: seen, selection: [...selection] };
    },
    showMode(mode) {
      if (mode === scene.shownMode()) return;
      scene.showMode(mode);
      arranging = null;
      // A token's value may size a box: the boxes are measured again.
      paint = null;
      boxes.invalidate();
      hoverStale = true;
      requestFrame();
    },
    shownMode: () => scene.shownMode(),
    reloadImages: () => scene.reloadImages(),
    working: workingArtboards,
    stateChanged() {
      comments.stateChanged();
      // The HUD says who works on an artboard.
      requestFrame();
      options.onWorking?.();
    },
    run,
    editingText: () => text !== null,
    tool: shownTool,
    zoom: () => exact.zoom,
    arrangeable,
    insertPlace,
    copied,
    deleteNodes,
    insertImages,
    insertMarkup,
    readImageSizes,
    missingImages,
    notLoading,
    moveNodes,
    interrupt() {
      dropGestureDrag();
      nudging.clear();
      // The gesture was cancelled: the spaces typed that the document never held go with it.
      const node = text === null ? undefined : doc.nodes[text.id];
      if (text !== null && node?.type === "Text") text.layer.reset(richTextOf(node));
      // So does the text it began with: the next gesture (a toggle, a scrub) takes its own.
      if (text !== null) text.before = null;
      updateCursor();
      hoverStale = true;
      requestFrame();
    },
    setCullingFrom(nodes) {
      scene.setCullingFrom(nodes);
      paint = null;
      boxes.invalidate();
      cullingStarts();
      hoverStale = true;
      requestFrame();
    },
    leaveText,
    keepsGesture,
    destroy() {
      closeText();
      destroyed = true;
      if (restTimer !== null) timers.clearTimeout(restTimer);
      view?.removeEventListener("keydown", onKeyDown);
      view?.removeEventListener("keyup", onKeyUp);
      view?.removeEventListener("blur", onBlur);
      dom.removeEventListener("pointerdown", onOutsidePress, true);
      darkAppearance?.removeEventListener("change", onAppearance);
      frames?.disconnect();
      resizes?.disconnect();
      comments.destroy();
      layerCard.element.remove();
      boxes.destroy();
      camera.destroy();
      scene.destroy();
    },
  };
}

/**
 * The size `box` may take within `metrics`' limits, as they show in the scene. With a `ratio` of width to height (the start
 * box's, which `box` keeps), a limit that stops one side stops the other in proportion, a box
 * shrunk to nothing included; where the limits allow no size with that ratio, each side is
 * clamped on its own.
 */
function limited(
  box: Rect,
  metrics: NodeMetrics,
  ratio: number | null,
): { width: number; height: number } {
  // The limits are of the node's own pixels and axes: in a scaled parent they show scaled, in a
  // turned one a width may show as a height.
  const clamp = (axis: "x" | "y", size: number) => {
    const own = shownAlong(metrics.axes, axis);
    const scale = own.scale > 0 ? own.scale : 1;
    return clampSize(own.axis, size / scale, metrics.box) * scale;
  };
  const width = clamp("x", box.width);
  const height = clamp("y", box.height);
  if (ratio === null) return { width, height };
  // The widths whose height, at `ratio`, is within the limits too.
  const low = Math.max(clamp("x", 0), clamp("y", 0) * ratio);
  const high = Math.min(clamp("x", Infinity), clamp("y", Infinity) * ratio);
  if (low > high) return { width, height };
  const kept = Math.min(high, Math.max(low, box.width));
  return { width: kept, height: kept / ratio };
}

/**
 * `rounded`, except on an axis whose edges `exact` left where `start` had them: there the start's
 * own edges, so rounding a fractional box never resizes an axis no handle moved.
 */
function keepUntouched(rounded: Rect, exact: Rect, start: Rect): Rect {
  const out = { ...rounded };
  if (exact.x === start.x && exact.width === start.width) {
    out.x = start.x;
    out.width = start.width;
  }
  if (exact.y === start.y && exact.height === start.height) {
    out.y = start.y;
    out.height = start.height;
  }
  return out;
}

/** The renderer's actions the canvas runs: all but the overlay's, the Library's, Home's and the app's. */
export type CanvasActionId = Exclude<
  RendererActionId,
  | "command-palette"
  | "keyboard-shortcuts"
  | "image-library"
  | "delete-unused-images"
  | "empty-image-library"
  | "search-files"
  | "place-image"
>;
/** The tool each action picks. */
const TOOLS = {
  "move-tool": "move",
  "frame-tool": "frame",
  "text-tool": "text",
  "comment-tool": "comment",
  "hand-tool": "hand",
} as const satisfies Partial<Record<CanvasActionId, CanvasTool>>;
/** The keys the canvas handles itself: its gestures and its actions without the modifier. */
type CanvasKeyId =
  | "pan"
  | "select-parent"
  | "nudge"
  | "nudge-big"
  | "move-tool"
  | "frame-tool"
  | "text-tool"
  | "comment-tool"
  | "hand-tool"
  | "edit-text"
  | "delete"
  | "zoom-to-fit"
  | "zoom-to-selection";
const CANVAS_KEYS: readonly ActionDefinition[] = (ACTIONS as readonly ActionDefinition[]).filter(
  (action) =>
    action.scope === "canvas" &&
    (action.kind === "key" ||
      (action.kind === "renderer" &&
        [...action.shortcuts.mac, ...action.shortcuts.other].every(
          (shortcut) => shortcut.mod !== true,
        ))),
);
/** The space bar's name in the registry, for the key held to pan. */
const PAN_KEY = actionById("pan").shortcuts.mac[0]?.key ?? "Space";

/** A computed length of `style`, in pixels; 0 for one that is not a length. */
function length(style: CSSStyleDeclaration, property: string): number {
  return Number.parseFloat(style.getPropertyValue(property)) || 0;
}

/** The frame drawn from `origin` to `to` (scene coordinates), on whole pixels. */
function drawnFrame(origin: Point, to: Point): Rect {
  const box = roundBox(rectBetween(origin, to));
  return { ...box, width: Math.max(1, box.width), height: Math.max(1, box.height) };
}

/** The copies `duplicateNodes` says it made. */
const copiesOf = (output: unknown) => (output as { nodeIds: NodeId[] }).nodeIds;

/** `shift`, or none for one so short that the box is in its place already. */
function settled(shift: number): number {
  return Math.abs(shift) < ARRANGE_EPSILON_PX ? 0 : shift;
}

/** `rect` shifted by `delta`. */
function translate(rect: Rect, delta: Point): Rect {
  return { ...rect, x: rect.x + delta.x, y: rect.y + delta.y };
}

/** What a spacing handle shows: the property and its value. */
function spacingLabel({ zone, value }: SpacingHandle): string {
  return `${zone.property} ${formatLength(value)}`;
}

/** True inside a text field: its keys are its own. */
function isEditable(target: EventTarget | null): boolean {
  const element = target as Partial<Element> | null;
  return (
    typeof element?.closest === "function" &&
    element.closest("input, textarea, select, [contenteditable]") !== null
  );
}

/** The HUD's 2D context, in Display P3 on a display that shows it; `null` without a canvas. */
function hudContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  const view = canvas.ownerDocument.defaultView;
  const p3 = view?.matchMedia?.("(color-gamut: p3)").matches === true;
  try {
    return canvas.getContext("2d", { colorSpace: p3 ? "display-p3" : "srgb" });
  } catch {
    return null;
  }
}
