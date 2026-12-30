import type { Camera, Rect, Size } from "./camera.ts";
import { rectToScreen } from "./camera.ts";

/** Between the layer and its card, and between the card and the edges of the free canvas. */
const GAP_PX = 10;

/** A place over the canvas that stays beside one layer, whatever the camera does. */
export type LayerCard = {
  readonly element: HTMLElement;
  /** Puts it beside `box` (scene coordinates), within `area`; away when the layer is not in sight. */
  place(camera: Camera, box: Rect | undefined, area: Rect): void;
};

/** The canvas never sees what happens in it: no marquee, no pan, no zoom, and no key of its own. */
export function createLayerCard(viewport: HTMLElement): LayerCard {
  const element = viewport.ownerDocument.createElement("div");
  element.className = "od-layer-card";
  element.hidden = true;
  for (const type of ["pointerdown", "mousedown", "dblclick", "wheel"]) {
    element.addEventListener(type, (event) => event.stopPropagation());
  }
  element.addEventListener("keydown", (event) => {
    // A shortcut of the window, as Undo, still goes there.
    if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
  });
  viewport.append(element);
  return {
    element,
    place(camera, box, area) {
      const at = box === undefined ? null : rectToScreen(camera, box);
      const isInSight =
        at !== null &&
        at.x < area.x + area.width &&
        at.x + at.width > area.x &&
        at.y < area.y + area.height &&
        at.y + at.height > area.y;
      // Hidden, it would lose the keys: they stay with it as the camera goes.
      if (!isInSight && !element.contains(element.ownerDocument.activeElement)) {
        element.hidden = true;
        return;
      }
      if (at === null) return;
      element.hidden = false;
      const { x, y } = cardPlace(
        at,
        { width: element.offsetWidth, height: element.offsetHeight },
        area,
      );
      element.style.left = `${Math.round(x)}px`;
      element.style.top = `${Math.round(y)}px`;
    },
  };
}

/** Under the layer; above it when there is no room; over it, at the bottom, when there is none at all. */
export function cardPlace(layer: Rect, card: Size, area: Rect): { x: number; y: number } {
  const [left, top] = [area.x + GAP_PX, area.y + GAP_PX];
  const right = area.x + area.width - GAP_PX - card.width;
  const bottom = area.y + area.height - GAP_PX - card.height;
  const under = layer.y + layer.height + GAP_PX;
  const above = layer.y - GAP_PX - card.height;
  const y = under <= bottom ? under : above >= top ? above : bottom;
  return { x: Math.max(left, Math.min(layer.x, right)), y: Math.max(top, y) };
}
