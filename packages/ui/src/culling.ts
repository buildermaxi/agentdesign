import type { NodeId, Styles } from "@opendesign/core";
import { intersects, type Rect } from "./camera.ts";

/**
 * Culling and level of detail (#67), pure: which artboards of a large page are mounted, and what
 * the scene hides at a zoom. The scene mounts or unmounts whole artboards: each sits in its own
 * absolutely placed slot, so taking one out of the DOM moves nothing else, and its measured boxes
 * stay behind (see `boxes.ts`). The thresholds are named constants, set by measurement
 * (`bun run perf`, #66, #67).
 */

/**
 * The window property the renderer sets to a function that turns culling on from a number of nodes
 * (`Editor.setCullingFrom`), for `bun run perf` and the smoke test. They name it too: `desktop`
 * cannot import `ui`.
 */
export const CULLING_HOOK = "__opendesignCulling";

/** Nodes on the shown page from which culling is on. Below, the scene mounts every node, as before. */
export const CULLING_MIN_NODES = 2_000;
/**
 * An artboard within this margin of the view is mounted, in viewport sizes on each side: half a
 * window, so a pan finds what comes in already mounted.
 */
export const MOUNT_MARGIN = 0.5;
/** A mounted artboard is unmounted once it is beyond this margin: the gap with `MOUNT_MARGIN` is the hysteresis. */
export const UNMOUNT_MARGIN = 1;
/**
 * An artboard whose larger side shows smaller than this, in screen pixels, is unmounted and shows
 * as its placeholder. It is mounted again from `ARTBOARD_LOD_PX × LOD_HYSTERESIS`.
 */
export const ARTBOARD_LOD_PX = 24;
export const LOD_HYSTERESIS = 1.5;
/**
 * A node whose larger side shows smaller than this, in screen pixels, is hidden (`visibility`, so
 * nothing moves). Decided per power-of-two zoom step (see `lodLevel`), not continuously.
 */
export const NODE_LOD_PX = 4;
/** Below this zoom, `filter` and `backdrop-filter` are turned off. */
export const FILTERS_OFF_ZOOM = 0.25;
/**
 * Nodes mounted or unmounted per frame while the camera moves, at most, and once it rests: the
 * rest waits for the next frame. One artboard is never split, so a frame mounts at least one,
 * however large.
 */
export const MOVING_BUDGET_NODES = 300;
export const RESTING_BUDGET_NODES = 1_000;
/**
 * The camera rests once it has not moved for this long. While it moves, culling only mounts the
 * artboards in view; what is only near, what to unmount or measure, and a change of level of detail
 * or of filters (each restyles the whole scene) wait until it rests: Chrome's compositor moves the
 * scene on its own, and the main thread stays free for the frames.
 */
export const REST_MS = 150;

/** The highest LOD level: at the lowest zoom (2%), nodes under 2^8 = 256 scene pixels hide. */
export const MAX_LOD_LEVEL = 8;

/** An artboard as the planner sees it. */
export type CullArtboard = {
  id: NodeId;
  /**
   * Its measured box (scene coordinates); `null` when it renders nothing (hidden); `undefined`
   * when it was never measured, or its box went stale while it was unmounted.
   */
  box: Rect | null | undefined;
  /**
   * Where it should be, from its position and styles, for an artboard never measured: one whose
   * estimate is in a view mounts as what shows, the others only to be measured.
   */
  estimate: Rect;
  /**
   * What may show of it, when measured: the union of its box and of what it holds, which may
   * overflow it. Decides whether it is in a view; its own box when not given.
   */
  extent?: Rect | undefined;
  /** Its nodes, itself included: what mounting or unmounting it costs. */
  nodes: number;
  mounted: boolean;
  /** Kept mounted whatever the view: it holds the selection or the text being edited. */
  pinned: boolean;
};

export type CullView = {
  /** What the window shows, in scene coordinates: where the camera is, and where it is going. */
  views: readonly Rect[];
  /** The larger zoom of the two: an artboard is small only if it is small in both. */
  zoom: number;
  /** True while the camera moves: only the artboards in view are mounted. */
  moving: boolean;
};

export type CullPlan = {
  mount: NodeId[];
  unmount: NodeId[];
  /** Work left for the next frame: what the budget did not cover. */
  pending: boolean;
  /** Work left for when the camera rests. */
  deferred: boolean;
};

/** `rect` grown by `margin` times its own size on each side. */
function grown(rect: Rect, margin: number): Rect {
  return {
    x: rect.x - rect.width * margin,
    y: rect.y - rect.height * margin,
    width: rect.width * (1 + 2 * margin),
    height: rect.height * (1 + 2 * margin),
  };
}

/** The squared distance from the center of `rect` to the nearest of `views`' centers. */
function distance(rect: Rect, views: readonly Rect[]): number {
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  let best = Number.POSITIVE_INFINITY;
  for (const view of views) {
    const dx = x - (view.x + view.width / 2);
    const dy = y - (view.y + view.height / 2);
    best = Math.min(best, dx * dx + dy * dy);
  }
  return best;
}

/**
 * What one frame mounts and unmounts. An artboard is wanted when it is pinned, when it was never
 * measured (it is mounted to be measured, as what shows if its estimate is in a view), or when it
 * shows: what it holds within the margin of a view and not too small. The margin and the size each have a hysteresis, so nothing flickers at an edge. Mounts
 * go first, the pinned ones, then by what is in view, nearest first, then what is only near, then
 * what is only measured; unmounts take what the budget leaves. While the camera moves, only the
 * pinned artboards and those in view are mounted, the rest is deferred.
 */
export function planCulling(artboards: readonly CullArtboard[], view: CullView): CullPlan {
  const near = view.views.map((rect) => grown(rect, MOUNT_MARGIN));
  const far = view.views.map((rect) => grown(rect, UNMOUNT_MARGIN));
  const shows = (box: Rect, mounted: boolean): boolean => {
    const side = Math.max(box.width, box.height) * view.zoom;
    if (side < (mounted ? ARTBOARD_LOD_PX : ARTBOARD_LOD_PX * LOD_HYSTERESIS)) return false;
    return (mounted ? far : near).some((rect) => intersects(rect, box));
  };

  /** Mounts, by priority: 0 pinned, 1 in a view, 2 in a margin, 3 to be measured. */
  const mounts: { artboard: CullArtboard; rank: number; distance: number }[] = [];
  const unmounts: CullArtboard[] = [];
  const inView = (area: Rect) => view.views.some((rect) => intersects(rect, area));
  for (const artboard of artboards) {
    const { mounted, pinned } = artboard;
    const area = artboard.box === null ? null : (artboard.extent ?? artboard.box);
    if (mounted) {
      if (!pinned && area !== undefined && (area === null || !shows(area, true))) {
        unmounts.push(artboard);
      }
      continue;
    }
    let rank: number;
    if (pinned) rank = 0;
    else if (area === undefined) rank = inView(artboard.estimate) ? 1 : 3;
    else if (area === null || !shows(area, false)) continue;
    else rank = inView(area) ? 1 : 2;
    mounts.push({ artboard, rank, distance: distance(area ?? artboard.estimate, view.views) });
  }
  mounts.sort((a, b) => a.rank - b.rank || a.distance - b.distance);

  const plan: CullPlan = { mount: [], unmount: [], pending: false, deferred: false };
  let left = view.moving ? MOVING_BUDGET_NODES : RESTING_BUDGET_NODES;
  let done = 0;
  const take = (artboard: CullArtboard, into: NodeId[]): boolean => {
    // Always one, however large: an artboard is never split.
    if (done > 0 && artboard.nodes > left) return false;
    into.push(artboard.id);
    left -= artboard.nodes;
    done++;
    return true;
  };
  for (const { artboard, rank } of mounts) {
    if (view.moving && rank > 1) {
      plan.deferred = true;
      break;
    }
    if (!take(artboard, plan.mount)) {
      plan.pending = true;
      break;
    }
  }
  if (view.moving) {
    if (unmounts.length > 0) plan.deferred = true;
  } else if (!plan.pending) {
    // What the mounts left: else the unmounts wait for the next frame, already pending.
    for (const artboard of unmounts) {
      if (!take(artboard, plan.unmount)) {
        plan.pending = true;
        break;
      }
    }
  }
  return plan;
}

/** A length style in pixels (`390px`), or `null` for anything else. */
function pixels(value: string | undefined): number | null {
  const match = value === undefined ? null : /^(\d+(?:\.\d+)?)px$/.exec(value);
  return match === null ? null : Number(match[1]);
}

/**
 * Where an artboard never measured should be: at its position, with the `width` and `height` its
 * styles give in pixels (0 otherwise). Only orders the artboards to measure, and frames a page
 * whose boxes are not all known yet.
 */
export function estimateBox(position: { x: number; y: number }, styles: Styles): Rect {
  return {
    x: position.x,
    y: position.y,
    width: pixels(styles.width) ?? 0,
    height: pixels(styles.height) ?? 0,
  };
}

/**
 * The LOD level at `zoom`: nodes whose size bucket (`sizeBucket`) is at most this hide, or `-1`
 * when none does. The zoom is taken down to a power of two first, so the level changes in steps,
 * not at every frame of a zoom.
 */
export function lodLevel(zoom: number): number {
  if (!(zoom > 0)) return -1;
  const step = 2 ** Math.floor(Math.log2(zoom));
  return Math.min(MAX_LOD_LEVEL, Math.floor(Math.log2(NODE_LOD_PX / step)));
}

/**
 * The size bucket of a box: `b` when its larger side is under 2^b scene pixels (0 under 1 px), or
 * `null` above every level, where it never hides.
 */
export function sizeBucket(box: Rect): number | null {
  const side = Math.max(box.width, box.height);
  const bucket = side < 1 ? 0 : Math.floor(Math.log2(side)) + 1;
  return bucket > MAX_LOD_LEVEL ? null : bucket;
}
