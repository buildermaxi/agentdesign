import type { NodeId } from "@opendesign/core";
import { type Rect, unionRect } from "./camera.ts";

/**
 * Measures where each element shows, in scene coordinates: its `getBoundingClientRect`, relative
 * to the camera container and divided by the zoom the container has at this frame. An Svg node is
 * its root `svg` element: no node lives inside its markup, so its CSS box is its box.
 */
export type Measure = (
  layer: HTMLElement,
  elements: ReadonlyMap<NodeId, Element>,
) => Map<NodeId, Rect>;

export const measureElements: Measure = (layer, elements) => {
  const origin = layer.getBoundingClientRect();
  const zoom = layerZoom(layer, origin);
  const boxes = new Map<NodeId, Rect>();
  for (const [id, element] of elements) {
    // Not rendered (`display: none`, a hidden node or inside one): no box, rather than a zero
    // rectangle at the window's corner. An empty node that renders still has one client rect.
    if (element.getClientRects().length === 0) continue;
    const rect = element.getBoundingClientRect();
    boxes.set(id, {
      x: (rect.left - origin.left) / zoom,
      y: (rect.top - origin.top) / zoom,
      width: rect.width / zoom,
      height: rect.height / zoom,
    });
  }
  return boxes;
};

/** The scale the container is drawn at now, animations included. */
function layerZoom(layer: HTMLElement, origin: DOMRect): number {
  const transform = layer.ownerDocument.defaultView?.getComputedStyle(layer).transform;
  if (transform !== undefined && transform !== "none" && typeof DOMMatrixReadOnly === "function") {
    const scale = new DOMMatrixReadOnly(transform).a;
    if (scale > 0) return scale;
  }
  // Without a transform to read: its drawn width over its laid out one.
  const width = layer.offsetWidth;
  return width > 0 && origin.width > 0 ? origin.width / width : 1;
}

/** What the box cache reads of the scene. */
export type BoxSource = {
  /** The artboards of the shown page, in order. */
  artboards(): readonly NodeId[];
  isMounted(id: NodeId): boolean;
  /** The artboard of the shown page holding node `id`, or `null`. */
  artboardOf(id: NodeId): NodeId | null;
  /** The mounted elements of artboard `id`'s nodes, by node ID. */
  elementsOf(id: NodeId): ReadonlyMap<NodeId, Element>;
};

/**
 * The cache of the boxes of the shown page, per artboard. Artboards are laid out apart (each in
 * its own absolutely placed slot), so a change marks stale only the artboards it touched; so does a
 * node whose size changes on its own (an image or a font that loads), seen by a `ResizeObserver`. A
 * stale artboard is measured again the next time the boxes are read, if it is mounted. One that is
 * not mounted (culled, see `culling.ts`) keeps the boxes it had when it was unmounted, until a
 * change touches it: its boxes are then unknown, until it is mounted and measured again.
 */
export type BoxCache = {
  /** Every box known: of the mounted artboards, measured now, and of the others, kept. */
  get(): ReadonlyMap<NodeId, Rect>;
  /**
   * True when artboard `id` was measured since it last changed, mounted or not: then `get` has
   * its box, or has none because it renders nothing.
   */
  known(id: NodeId): boolean;
  /**
   * The scene changed: the artboards holding `nodes` (before the change and now) are stale, all of
   * them without `nodes`. The elements to watch may have changed.
   */
  invalidate(nodes?: Iterable<NodeId>): void;
  /**
   * The union of the boxes of artboard `id` and of everything it holds that renders, kept with its
   * boxes: what may show of it, overflow included. `undefined` when it is not known.
   */
  extent(id: NodeId): Rect | undefined;
  /** Artboards were mounted (stale: measured once laid out) or unmounted (they keep their boxes). */
  mounted(ids: Iterable<NodeId>): void;
  destroy(): void;
};

export function createBoxCache({
  layer,
  scene,
  measure = measureElements,
  onStale,
  onMeasured,
}: {
  layer: HTMLElement;
  scene: BoxSource;
  measure?: Measure;
  /** Called when the boxes become stale on their own: the HUD redraws. */
  onStale: () => void;
  /** Called after artboard `id` was measured, with all the boxes. */
  onMeasured?: (id: NodeId, boxes: ReadonlyMap<NodeId, Rect>) => void;
}): BoxCache {
  /** Every box known, and the artboard each one was measured in. */
  const boxes = new Map<NodeId, Rect>();
  const owner = new Map<NodeId, NodeId>();
  /** The nodes of each artboard measured, mounted or not. */
  const measured = new Map<NodeId, NodeId[]>();
  /** The union of each measured artboard's boxes. */
  const extents = new Map<NodeId, Rect>();
  /** Artboards to measure again, or to forget when unmounted. */
  const stale = new Set<NodeId>();
  /** True when every artboard is stale. */
  let allStale = true;
  const view = layer.ownerDocument.defaultView;
  /** The elements observed, per artboard, and the artboard each node's element is observed in. */
  const observed = new Map<NodeId, Map<NodeId, Element>>();
  const watchedIn = new Map<NodeId, NodeId>();
  const observer =
    view !== null && typeof view.ResizeObserver === "function"
      ? new view.ResizeObserver((entries) => {
          if (allStale) return;
          let changed = false;
          for (const entry of entries) {
            const id = entry.target.getAttribute("data-od-id");
            const artboard = id === null ? null : (watchedIn.get(id) ?? scene.artboardOf(id));
            if (artboard === null || stale.has(artboard)) continue;
            if (!measured.has(artboard)) continue;
            stale.add(artboard);
            changed = true;
          }
          if (changed) onStale();
        })
      : null;

  /**
   * Watches the mounted elements of `artboards` (every artboard without): the new ones are
   * observed, the ones gone no longer. Never from this observer's callback.
   */
  function watch(artboards?: Iterable<NodeId>): void {
    if (observer === null) return;
    const ids = new Set(artboards ?? [...observed.keys(), ...scene.artboards()]);
    const before = new Set<Element>();
    const now = new Set<Element>();
    for (const id of ids) {
      for (const [nodeId, element] of observed.get(id) ?? []) {
        before.add(element);
        if (watchedIn.get(nodeId) === id) watchedIn.delete(nodeId);
      }
      const elements = scene.isMounted(id) ? scene.elementsOf(id) : new Map<NodeId, Element>();
      for (const [nodeId, element] of elements) {
        now.add(element);
        watchedIn.set(nodeId, id);
      }
      if (elements.size === 0) observed.delete(id);
      else observed.set(id, new Map(elements));
    }
    // Diffed as a whole: an element that moved between two of these artboards stays observed.
    for (const element of before) if (!now.has(element)) observer.unobserve(element);
    for (const element of now) if (!before.has(element)) observer.observe(element);
  }

  function forget(id: NodeId): void {
    for (const nodeId of measured.get(id) ?? []) {
      if (owner.get(nodeId) !== id) continue;
      boxes.delete(nodeId);
      owner.delete(nodeId);
    }
    measured.delete(id);
    extents.delete(id);
  }

  function refresh(): void {
    const artboards = scene.artboards();
    if (allStale) {
      for (const id of measured.keys()) stale.add(id);
      for (const id of artboards) stale.add(id);
      allStale = false;
    }
    if (stale.size === 0) return;
    const shown = new Set(artboards);
    for (const id of stale) {
      forget(id);
      if (!shown.has(id) || !scene.isMounted(id)) continue;
      const found = measure(layer, scene.elementsOf(id));
      const ids: NodeId[] = [];
      for (const [nodeId, box] of found) {
        boxes.set(nodeId, box);
        owner.set(nodeId, id);
        ids.push(nodeId);
      }
      measured.set(id, ids);
      const extent = unionRect(found.values());
      if (extent !== null) extents.set(id, extent);
    }
    const done = [...stale];
    stale.clear();
    if (onMeasured !== undefined) {
      for (const id of done) if (measured.has(id)) onMeasured(id, boxes);
    }
  }

  watch();

  return {
    get() {
      refresh();
      return boxes;
    },
    extent(id) {
      return extents.get(id);
    },
    known(id) {
      return !allStale && !stale.has(id) && measured.has(id);
    },
    invalidate(nodes) {
      if (nodes === undefined) {
        allStale = true;
        watch();
        return;
      }
      const touched = new Set<NodeId>();
      for (const id of nodes) {
        // Where it was measured, and where it was watched: a node that renders nothing (hidden)
        // has no box, but its element is watched.
        for (const before of [owner.get(id), watchedIn.get(id)]) {
          if (before !== undefined) touched.add(before);
        }
        const now = scene.artboardOf(id);
        if (now !== null) touched.add(now);
      }
      for (const id of touched) stale.add(id);
      // An element observed moves with its node: one that changed artboard was watched in one of
      // these.
      watch(touched);
    },
    mounted(ids) {
      const changed = [...ids];
      for (const id of changed) if (scene.isMounted(id)) stale.add(id);
      watch(changed);
    },
    destroy() {
      observer?.disconnect();
      observed.clear();
      watchedIn.clear();
      boxes.clear();
      extents.clear();
    },
  };
}
