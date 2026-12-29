import {
  artboardOf,
  childrenIndex,
  type Document,
  firstMode,
  type NodeId,
  summarizeTree,
} from "@opendesign/core";
import { awaitFonts, type FontDiagnostic, type FontService } from "./fonts.ts";
import { subtree } from "./lint.ts";
import { artboardBoxes, asShown, type InnerBox, roundedPx } from "./placement.ts";
import type { ReadFailure, TreeEntry } from "./read.ts";
import type { CaptureFailure, Renderer } from "./renderer.ts";

/** Most artboards one `get_tree` with `measure` renders. */
export const MAX_MEASURED_ARTBOARDS = 20;

/** A `get_tree` entry with `box`, where Chrome lays the node out: `null` for one not rendered. */
export type MeasuredEntry = Omit<TreeEntry, "children"> & {
  box?: InnerBox | null;
  children?: MeasuredEntry[];
};

export type MeasuredTree =
  | {
      ok: true;
      tree: { pages: MeasuredEntry[] } | { node: MeasuredEntry };
      diagnostics: FontDiagnostic[];
    }
  | ({ kind: "read" } & (
      | ReadFailure
      | { ok: false; reason: "too-many-artboards"; message: string }
    ))
  | ({ kind: "render" } & CaptureFailure);

/**
 * `summarizeTree` with what Chrome lays out, in the first token mode, from one render of the
 * artboards read: the size of each, hidden or not, and the `box` of each node listed in one.
 */
export async function measureTree(
  doc: Document,
  nodeId: string | undefined,
  depth: number,
  renderer: Renderer,
  fonts: FontService | undefined,
): Promise<MeasuredTree> {
  const read = summarizeTree(doc, nodeId, depth);
  if (!read.ok) return { kind: "read", ...read };
  const tree: { pages: MeasuredEntry[] } | { node: MeasuredEntry } =
    "pages" in read ? { pages: read.pages } : { node: read.node };
  const artboards = new Map<NodeId, MeasuredEntry | null>();
  const nodes = new Map<NodeId, { entry: MeasuredEntry; artboard: NodeId }>();
  // Iterative, as the tree may be deep.
  const stack: [MeasuredEntry, artboard: NodeId | undefined][] = (
    "pages" in tree ? tree.pages : [tree.node]
  ).map((entry) => [entry, undefined]);
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const [entry, above] = item;
    let artboard = above;
    if (entry.type !== "Page") {
      // `artboardOf` walks the whole document: only for a root inside an artboard.
      artboard ??= entry.x === undefined ? artboardOf(doc, entry.id) : entry.id;
      if (artboard === entry.id) artboards.set(artboard, entry);
      else {
        nodes.set(entry.id, { entry, artboard });
        if (!artboards.has(artboard)) artboards.set(artboard, null);
      }
    }
    for (const child of entry.children ?? []) stack.push([child, artboard]);
  }
  const ids = [...artboards.keys()];
  if (ids.length > MAX_MEASURED_ARTBOARDS) {
    return {
      kind: "read",
      ok: false,
      reason: "too-many-artboards",
      message:
        `\`measure\` renders at most ${MAX_MEASURED_ARTBOARDS} artboards, and these are ` +
        `${ids.length}: give one of them, or a page with fewer, as \`nodeId\`.`,
    };
  }
  if (ids.length === 0) return { ok: true, tree, diagnostics: [] };
  const children = childrenIndex(doc);
  const rendered = ids.flatMap((id) => subtree(doc, id, children));
  const diagnostics = await awaitFonts(doc, rendered, fonts, firstMode(doc.tokens));
  const inside = new Map([...nodes].map(([id, { artboard }]) => [id, artboard]));
  const measured = await artboardBoxes(asShown(doc, ids), ids, renderer, inside);
  if (!measured.ok) return { kind: "render", ...measured };
  for (const [id, box] of measured.boxes) {
    const entry = artboards.get(id);
    if (entry === null || entry === undefined || box === null) continue;
    entry.width = roundedPx(box.width);
    entry.height = roundedPx(box.height);
  }
  for (const [id, box] of measured.inner) {
    const { entry } = nodes.get(id) as { entry: MeasuredEntry };
    entry.box = box === null ? null : rounded(box);
  }
  return { ok: true, tree, diagnostics };
}

const rounded = ({ x, y, width, height }: InnerBox): InnerBox => ({
  x: roundedPx(x),
  y: roundedPx(y),
  width: roundedPx(width),
  height: roundedPx(height),
});
