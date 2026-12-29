import type {
  CachedFontFace,
  ChosenImage,
  CommandName,
  Document,
  FontAdded,
  FontFamilies,
  NodeId,
  PageId,
} from "@opendesign/core";
import { type ReadonlySignal, type Signal, signal } from "@preact/signals";
import type { Rect } from "./camera.ts";
import type { CommandRun, Editor, SelectedText } from "./editor.ts";
import type { ComputedStyle, NodeMetrics } from "./metrics.ts";
import type { PanelStore } from "./panel-store.ts";

/**
 * Commands run as one gesture of the session: applied at once, one history entry when `end` keeps
 * them, none when it drops them (a scrub, a drag in the color picker, an edit that runs a command
 * per node and must be all or nothing).
 */
export type PanelGesture = {
  /** Runs a command as the human within the gesture, opening one if none is open. */
  run(name: CommandName, input: unknown): CommandRun;
  /** Ends the open gesture: `keep` commits it, otherwise it is cancelled. */
  end(keep: boolean): void;
  /**
   * Rises when the open gesture is taken back by something else than its drag, an undo or a change
   * of someone else: the drag must end there.
   */
  readonly interrupted: ReadonlySignal<number>;
};

/**
 * What the panels of an open document read and do. They read the document through `store`, which
 * follows it from patches, and the editor's state through signals; they change the document only
 * with `run`, as the human, so every change is undoable and saved like any other.
 */
export type PanelHost = {
  /** Different for each document opened: its panels start afresh. */
  readonly key: number;
  readonly store: PanelStore;
  /** The live document: read for the nesting rule of a drop, never to follow changes. */
  readonly doc: Document;
  /** The canvas selection, in the order it was made. */
  readonly selection: ReadonlySignal<readonly NodeId[]>;
  readonly shownPage: ReadonlySignal<PageId | null>;
  /** The token mode the canvas shows (view state, never saved). */
  readonly shownMode: ReadonlySignal<string>;
  /** The artboards agents work on, each with the agents' names. */
  readonly working: ReadonlySignal<ReadonlyMap<NodeId, readonly string[]>>;
  /**
   * The part of a text selected in the text editor, `null` for none: the Typography fields that a
   * part of a text can have (size, color) write to it.
   */
  readonly selectedText: ReadonlySignal<SelectedText | null>;
  /** Selects on the canvas: what it could not select (hidden, locked) is left out. */
  select(ids: readonly NodeId[]): void;
  showPage(pageId: PageId): void;
  /** Shows the tokens' values of `mode` on the canvas. */
  showMode(mode: string): void;
  /** The person may change the document: without it, the panels only show it. */
  readonly writable: boolean;
  /** Runs a command as the human. */
  run(name: CommandName, input: unknown): CommandRun;
  /** `run("moveNodes", input)`, where the canvas's measures place what becomes an artboard. */
  moveNodes: Editor["moveNodes"];
  /** Runs commands as one gesture of the human. */
  readonly gesture: PanelGesture;
  /** Node `id`'s border box and computed metrics on the canvas, `null` when it does not render. */
  measure(id: NodeId): { box: Rect; metrics: NodeMetrics } | null;
  /**
   * Node `id`'s computed style on the canvas, `null` while the canvas does not hold it: what
   * applies where the node sets nothing. Read while rendering, never kept.
   */
  computed(id: NodeId): ComputedStyle | null;
  /** Asks the human for an image from their files, added to the image library. */
  chooseImage(): Promise<ChosenImage>;
  readonly fonts: PanelFonts;
};

/** The fonts the panels offer and show. */
export type PanelFonts = {
  /** The installed families and the Google Fonts catalog: `null` until they came. */
  readonly families: ReadonlySignal<FontFamilies | null>;
  /** The faces of the Google Fonts cache. */
  readonly cached: ReadonlySignal<readonly CachedFontFace[]>;
  /** Asks for `families`, unless they are known or on their way. */
  load(): void;
  /** Makes a family of the cache usable in the page, to show its name in it. */
  preview(family: string): void;
  /** Downloads a Google Fonts family into the cache. */
  add(family: string): Promise<FontAdded>;
};

/** One side panel's state: its width, in CSS pixels, and whether it is collapsed. */
export type SidePanel = { width: Signal<number>; collapsed: Signal<boolean> };

/**
 * The panels' layout, per window: it outlives the documents opened in the window and is never
 * saved.
 */
export type PanelLayout = {
  left: SidePanel;
  right: SidePanel;
  /** The sections of the properties panel that are folded, by their `data-section`. */
  folded: Signal<ReadonlySet<string>>;
};

/** A side panel's width limits and default, in CSS pixels. */
export const PANEL_MIN_WIDTH = 180;
export const PANEL_MAX_WIDTH = 480;
export const PANEL_DEFAULT_WIDTH = 240;

export function createPanelLayout(): PanelLayout {
  return { left: sidePanel(), right: sidePanel(), folded: signal(new Set()) };
}

function sidePanel(): SidePanel {
  return { width: signal(PANEL_DEFAULT_WIDTH), collapsed: signal(false) };
}

/** `width` within the panels' limits, in whole pixels. */
export function clampPanelWidth(width: number): number {
  return Math.round(Math.min(PANEL_MAX_WIDTH, Math.max(PANEL_MIN_WIDTH, width)));
}
