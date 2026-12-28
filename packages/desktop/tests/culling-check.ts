// What `bun run perf` and the smoke test share to check culling (#67) in real Electron: culling never
// changes a box. The canvas is read culled, then with culling off at the same camera, through the
// renderer's switch (`CULLING_HOOK` in `packages/ui/src/culling.ts`; `desktop` cannot import `ui`).

import type { WebContents } from "electron";

const CULLING_HOOK = "__opendesignCulling";

/** Culled from `nodes` nodes on the page; `Infinity` never; `null` the default. */
export const cullingFrom = (nodes: number | null): string =>
  `window[${JSON.stringify(CULLING_HOOK)}](${nodes === null ? "" : nodes === Infinity ? "Infinity" : nodes})`;

/**
 * From this size on screen (the larger side, in pixels) an artboard shows mounted: below, the level
 * of detail may leave it a placeholder (`ARTBOARD_LOD_PX × LOD_HYSTERESIS` in `culling.ts`).
 */
export const LOD_SHOWN_PX = 36;

/**
 * Resolves once the canvas is no longer busy mounting what it shows (culling), within a minute. The
 * editor's frame runs after the animation frame callbacks (from a `ResizeObserver`): a callback sees
 * the frame before's state, so the canvas must be quiet in two in a row.
 */
export const SETTLED = `(async () => {
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const deadline = performance.now() + 60000;
  let quiet = 0;
  while (quiet < 2) {
    if (performance.now() > deadline) throw new Error("the canvas stayed busy");
    await frame();
    quiet = document.querySelector(".od-viewport[aria-busy]") === null ? quiet + 1 : 0;
  }
  return true;
})()`;

const CAMERA_MATRIX = `getComputedStyle(document.querySelector(".od-camera")).transform`;

/**
 * The client box of every node of the scene that has one, by ID, and which of them show in the
 * canvas, in an artboard large enough on screen not to be left to the level of detail.
 */
const NODE_BOXES = `(() => {
  const boxes = {};
  const visible = [];
  const view = document.querySelector(".od-viewport").getBoundingClientRect();
  for (const slot of document.querySelector(".od-camera > div").children) {
    const outer = slot.getBoundingClientRect();
    const large = Math.max(outer.width, outer.height) >= ${LOD_SHOWN_PX};
    for (const element of slot.querySelectorAll("[data-od-id]")) {
      if (element.getClientRects().length === 0) continue;
      const box = element.getBoundingClientRect();
      const id = element.getAttribute("data-od-id");
      boxes[id] = [box.x, box.y, box.width, box.height];
      if (large && box.right > view.left && box.bottom > view.top && box.left < view.right &&
        box.top < view.bottom) visible.push(id);
    }
  }
  return { boxes, visible };
})()`;

type NodeBoxes = { boxes: Record<string, [number, number, number, number]>; visible: string[] };

/**
 * Throws unless culling changes no box: the canvas culled from `from` nodes (`null`: as the app
 * decides) and with culling off, at the same camera, show the same nodes in the canvas, each with
 * the very same box. Leaves culling as the app decides. Returns how many nodes it compared.
 */
export async function checkLayout(
  contents: WebContents,
  where: string,
  from: number | null = null,
): Promise<number> {
  // A wheel event of a move before may still land: compared only at one camera.
  for (let attempt = 0; attempt < 3; attempt++) {
    // oxlint-disable-next-line no-await-in-loop -- one comparison after the other
    const compared = await compareLayout(contents, where, from);
    if (compared !== null) return compared;
  }
  throw new Error(`${where}: the camera kept moving during the layout check.`);
}

/** One comparison, or `null` when the camera moved between the two reads. */
async function compareLayout(
  contents: WebContents,
  where: string,
  from: number | null,
): Promise<number | null> {
  if (from !== null) await contents.executeJavaScript(cullingFrom(from));
  await contents.executeJavaScript(SETTLED);
  const before = (await contents.executeJavaScript(CAMERA_MATRIX)) as string;
  const culled = (await contents.executeJavaScript(NODE_BOXES)) as NodeBoxes;
  await contents.executeJavaScript(cullingFrom(Infinity));
  await contents.executeJavaScript(SETTLED);
  const whole = (await contents.executeJavaScript(NODE_BOXES)) as NodeBoxes;
  const after = (await contents.executeJavaScript(CAMERA_MATRIX)) as string;
  await contents.executeJavaScript(cullingFrom(null));
  await contents.executeJavaScript(SETTLED);
  if (before !== after) return null;
  const missing = whole.visible.filter((id) => culled.boxes[id] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `${where}: ${missing.length} nodes in the canvas are not mounted (${missing[0]}…).`,
    );
  }
  for (const id of whole.visible) {
    const [a, b] = [culled.boxes[id], whole.boxes[id]];
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      throw new Error(
        `${where}: node ${id} is at ${JSON.stringify(a)} culled, ${JSON.stringify(b)} whole.`,
      );
    }
  }
  return whole.visible.length;
}
