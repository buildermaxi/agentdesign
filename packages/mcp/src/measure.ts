import {
  artboardOf,
  type Document,
  exportRenderPage,
  isMvpProperty,
  missingNodes,
  MVP_PROPERTIES,
  type NodeId,
  type UnknownIdsFailure,
} from "@opendesign/core";
import { type MeasuredBox, OFFSET_PROPERTIES, type OffsetBox, offsetBoxOf } from "./offset-box.ts";
import type { CaptureFailure, MeasuredElement, Renderer } from "./renderer.ts";

/**
 * `get_computed_styles`: what Chrome computed for nodes, measured in the hidden render window. The
 * document is read once; each artboard that holds an asked node is rendered once, with structured
 * requests only (node IDs and property names), never a script.
 */

/** Most nodes one call measures. */
export const MAX_MEASURE_NODES = 200;

/**
 * The inherited text properties of the supported list: read for every node when no `properties`
 * are given, since a node shows them without setting them.
 */
export const INHERITED_TEXT_PROPERTIES = [
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "line-height",
  "letter-spacing",
  "text-align",
  "white-space",
  "text-transform",
  "overflow-wrap",
  "word-break",
  "font-variant-numeric",
  "text-shadow",
] as const;

/**
 * The other inherited text properties: read by default only where the node or an ancestor sets
 * them, since few designs do and each would lengthen every answer.
 */
export const RARE_TEXT_PROPERTIES = [
  "text-wrap-style",
  "text-underline-offset",
  "text-indent",
  "word-spacing",
  "-webkit-text-stroke-width",
  "-webkit-text-stroke-color",
] as const;

/** Why one node got no measurement; the other nodes of the call are still answered. */
export type MeasureNodeReason = "unknown-node" | "not-rendered";

export type MeasuredNode =
  | ({
      id: string;
      /** Relative to the top left corner of the node's artboard. */
      box: MeasuredBox;
      /** True when its content is larger than its box, in either direction. */
      overflows: boolean;
      /** The computed value of each property, in the supported list's order. */
      styles: Record<string, string>;
      // An artboard has neither: it is placed on the canvas, not by offsets.
    } & Partial<OffsetBox>)
  | { id: string; error: { reason: MeasureNodeReason; message: string } };

export type MeasureOutcome =
  | { ok: true; nodes: MeasuredNode[] }
  | { ok: false; kind: "read"; reason: "unsupported-property"; message: string }
  | ({ kind: "render" } & CaptureFailure);

/**
 * `undefined` when every name is a property of the supported list; else the failure naming each
 * one that is not. Checked before anything is rendered.
 */
export function checkProperties(
  properties: readonly string[],
): { ok: false; kind: "read"; reason: "unsupported-property"; message: string } | undefined {
  const unsupported = [...new Set(properties.filter((property) => !isMvpProperty(property)))];
  if (unsupported.length === 0) return undefined;
  const names = unsupported.map((property) => `\`${property}\``).join(", ");
  return {
    ok: false,
    kind: "read",
    reason: "unsupported-property",
    message:
      `Not in the supported CSS: ${names}. Ask for longhands of the supported list ` +
      "(get_guide lists them), e.g. `padding-top` rather than `padding`.",
  };
}

/**
 * The properties read for a node when none are asked: those it sets, the inherited text ones, and
 * the rare ones an ancestor sets.
 */
function defaultProperties(doc: Document, nodeId: NodeId): Set<string> {
  const read = new Set<string>([
    ...Object.keys(doc.nodes[nodeId]?.styles ?? {}),
    ...INHERITED_TEXT_PROPERTIES,
  ]);
  let id = doc.relations[nodeId]?.parent;
  for (let node = doc.nodes[id ?? ""]; node !== undefined; node = doc.nodes[id ?? ""]) {
    for (const property of RARE_TEXT_PROPERTIES) {
      if (Object.hasOwn(node.styles, property)) read.add(property);
    }
    id = doc.relations[id ?? ""]?.parent;
  }
  return read;
}

/** In the supported list's order. */
function ordered(properties: ReadonlySet<string>): string[] {
  return MVP_PROPERTIES.filter((property) => properties.has(property));
}

const NOT_RENDERED = (id: string): MeasuredNode => ({
  id,
  error: {
    reason: "not-rendered",
    message: `\`${id}\` has no box: it or one of its ancestors is hidden.`,
  },
});

/**
 * Measures `nodeIds` of `doc`: each node's box relative to its artboard and to its containing
 * block (`offsetBoxOf`), whether its content overflows it, and the computed value of `properties` (default: per node, see
 * `defaultProperties`). An ID that is not a node (a page's, say) is answered as `unknown-node`. A
 * render that fails fails the whole call.
 */
export async function measureNodes(
  doc: Document,
  nodeIds: readonly string[],
  properties: readonly string[] | undefined,
  renderer: Renderer,
): Promise<MeasureOutcome> {
  if (properties !== undefined) {
    const refused = checkProperties(properties);
    if (refused !== undefined) return refused;
  }
  const asked = properties === undefined ? undefined : new Set(properties);
  /** The nodes to measure, grouped by artboard, in the order first asked. */
  const byArtboard = new Map<NodeId, NodeId[]>();
  for (const id of nodeIds) {
    if (!Object.hasOwn(doc.nodes, id)) continue;
    const artboard = artboardOf(doc, id);
    const group = byArtboard.get(artboard);
    if (group === undefined) byArtboard.set(artboard, [id]);
    else if (!group.includes(id)) group.push(id);
  }
  const measured = new Map<NodeId, MeasuredNode>();
  for (const [artboard, ids] of byArtboard) {
    const page = exportRenderPage(doc, artboard);
    // An artboard is a node of `doc`: its page always exports.
    if (!page.ok)
      return { kind: "render", ok: false, reason: "render-failed", message: page.message };
    const wanted = new Map(ids.map((id) => [id, asked ?? defaultProperties(doc, id)]));
    const union = new Set<string>();
    for (const each of wanted.values()) for (const property of each) union.add(property);
    for (const property of OFFSET_PROPERTIES) union.add(property);
    // The artboard first, once: every box is relative to it. Then the nodes, and the ancestors
    // their containing blocks are among.
    const asking = [...new Set([artboard, ...ids, ...ids.flatMap((id) => ancestorsOf(doc, id))])];
    const { html, assets } = page;
    const request = { html, assets, nodeIds: asking, properties: ordered(union) };
    // oxlint-disable-next-line no-await-in-loop -- the render window measures one page at a time
    const result = await renderer.measure(request);
    if (!result.ok) return { kind: "render", ...result };
    const elementOf = new Map(asking.map((id, index) => [id, result.elements[index] ?? null]));
    const origin = elementOf.get(artboard) ?? null;
    for (const id of ids) {
      const element = elementOf.get(id) ?? null;
      measured.set(
        id,
        origin === null || element === null
          ? NOT_RENDERED(id)
          : {
              ...describe(id, element, origin, ordered(wanted.get(id) ?? new Set())),
              ...offsetBoxOf(
                [id, ...ancestorsOf(doc, id)].flatMap((each) => {
                  const laidOut = elementOf.get(each) ?? null;
                  const type = doc.nodes[each]?.type;
                  if (laidOut === null || type === undefined) return [];
                  return [{ id: each, type, element: laidOut }];
                }),
              ),
            },
      );
    }
  }
  const nodes = nodeIds.map((id): MeasuredNode => {
    const found = measured.get(id);
    if (found !== undefined) return found;
    // Not measured: `doc` has no such node.
    const { message } = missingNodes(doc, [{ id }]) as UnknownIdsFailure;
    return { id, error: { reason: "unknown-node", message } };
  });
  return { ok: true, nodes };
}

/** The ancestors of node `id`, nearest first, up to its artboard. */
function ancestorsOf(doc: Document, id: NodeId): NodeId[] {
  const found: NodeId[] = [];
  let parent = doc.relations[id]?.parent;
  while (parent !== undefined && Object.hasOwn(doc.nodes, parent)) {
    found.push(parent);
    parent = doc.relations[parent]?.parent;
  }
  return found;
}

function describe(
  id: string,
  element: MeasuredElement,
  origin: MeasuredElement,
  properties: readonly string[],
): MeasuredNode {
  const styles: Record<string, string> = {};
  for (const property of properties) {
    const value = element.styles[property];
    if (value !== undefined) styles[property] = value;
  }
  return {
    id,
    box: {
      x: element.box.x - origin.box.x,
      y: element.box.y - origin.box.y,
      width: element.box.width,
      height: element.box.height,
    },
    overflows:
      element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight,
    styles,
  };
}
