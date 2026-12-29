import {
  ARTBOARD_FALLBACK_WIDTH_PX,
  type Author,
  type CommandName,
  createIdGenerator,
  type Document,
  documentInMode,
  executeCommand,
  exportArtboardsPage,
  type Node,
  type NodeId,
  type TokenType,
  type Unmeasured,
} from "@opendesign/core";
import type { DocumentHost, HostExecuteOptions, HostExecuteResult } from "./host.ts";
import type { CaptureFailure, Renderer } from "./renderer.ts";

/**
 * Commands that place artboards, for a host that can render (#8). `core` reads an artboard's width
 * in its styles; one it cannot read there (`auto`, a percentage…) it asks for, by refusing the
 * command, and it is measured here. Asked by the command itself, when its turn comes: an artboard
 * another call added meanwhile is asked for too.
 */

/** The size of an artboard's border box once rendered, in px. */
export type ArtboardSize = { width: number; height: number };

/**
 * The rendered sizes of artboards `ids` of `doc`, in its first mode, from one render of them all;
 * `null` for one that has no box (hidden).
 */
export async function artboardSizes(
  doc: Document,
  ids: readonly NodeId[],
  renderer: Renderer,
): Promise<{ ok: true; sizes: Map<NodeId, ArtboardSize | null> } | CaptureFailure> {
  const page = exportArtboardsPage(doc, ids);
  const measured = await renderer.measure({ ...page, nodeIds: [...ids], properties: [] });
  if (!measured.ok) return measured;
  const sizes = new Map<NodeId, ArtboardSize | null>();
  for (const [i, id] of ids.entries()) {
    const box = measured.elements[i]?.box;
    sizes.set(id, box === undefined ? null : { width: box.width, height: box.height });
  }
  return { ok: true, sizes };
}

/** How many times one call measures: past it, artboards are being added faster than it can. */
const MAX_MEASURES = 3;

/** An artboard counted `ARTBOARD_FALLBACK_WIDTH_PX` wide, since its render failed. */
export type WidthDiagnostic = {
  reason: "width-not-measured";
  cause: CaptureFailure["reason"] | "no-renderer";
  message: string;
  nodeIds: NodeId[];
};

/** Runs command `name` on `host`, with the widths it asks for. `diagnostics`: those it had to guess. */
export async function executeMeasured<N extends CommandName>(
  host: DocumentHost,
  renderer: Renderer | undefined,
  name: N,
  input: unknown,
  author: Author,
  options: HostExecuteOptions = {},
): Promise<{ result: HostExecuteResult<N>; diagnostics: WidthDiagnostic[] }> {
  const widths = {
    nodes: new Map<NodeId, number | null>(),
    added: new Map<number, number | null>(),
  };
  let failure: Pick<WidthDiagnostic, "cause" | "message"> | undefined;
  const guessed: Unmeasured = { nodes: [], added: [] };
  let { document } = options;
  for (let measures = 0; ; measures++) {
    const pinned = document === undefined ? options : { ...options, document };
    // oxlint-disable-next-line no-await-in-loop -- each run asks for what the one before lacked
    const result = await host.execute(name, input, author, { ...pinned, widths });
    const asked = result.ok || !("unmeasured" in result) ? undefined : result.unmeasured;
    if (asked === undefined) {
      if (!result.ok || failure === undefined) return { result, diagnostics: [] };
      const { nodeIds = [] } = result.output as { nodeIds?: NodeId[] };
      const ids = [...guessed.nodes, ...guessed.added.flatMap((i) => nodeIds[i] ?? [])];
      return { result, diagnostics: [widthNotMeasured(failure, ids)] };
    }
    if (document === undefined) {
      // Measuring takes time: what was asked of one document is never done to the next one opened.
      // oxlint-disable-next-line no-await-in-loop -- only once, before the first measure
      const current = await host.current();
      if (!current.ok) return { result: current, diagnostics: [] };
      ({ document } = current);
    }
    let measured: MeasuredWidths | WidthFailure;
    if (renderer === undefined) {
      measured = { cause: "no-renderer", message: "Nothing here renders designs." };
    } else if (measures >= MAX_MEASURES) {
      measured = { cause: "busy", message: "Artboards were being added all the while." };
    } else {
      // oxlint-disable-next-line no-await-in-loop -- what is measured is the document as it is now
      const read = await host.read({ document });
      if (!read.ok) return { result: read, diagnostics: [] };
      // oxlint-disable-next-line no-await-in-loop -- each run needs the widths of the measure before it
      measured = await measureWidths(read.document, name, input, author, asked, renderer);
    }
    if ("cause" in measured) {
      failure = measured;
      for (const id of asked.nodes) widths.nodes.set(id, null);
      for (const i of asked.added) widths.added.set(i, null);
      guessed.nodes.push(...asked.nodes);
      guessed.added.push(...asked.added);
      continue;
    }
    for (const [id, width] of measured.nodes) widths.nodes.set(id, width);
    for (const [i, width] of measured.added) widths.added.set(i, width);
  }
}

type WidthFailure = Pick<WidthDiagnostic, "cause" | "message">;
type MeasuredWidths = { nodes: [NodeId, number | null][]; added: [number, number | null][] };

/**
 * The widths `asked`, the largest in any token mode, as they are once the command ran: on `doc`, a
 * copy of the document, where a node moved out of a frame is an artboard and those added exist.
 */
async function measureWidths(
  doc: Document,
  name: CommandName,
  input: unknown,
  author: Author,
  asked: Unmeasured,
  renderer: Renderer,
): Promise<MeasuredWidths | WidthFailure> {
  const ran = executeCommand(doc, name, input, {
    ids: createIdGenerator("measure"),
    author,
    time: 0,
  });
  // The document changed since it asked: the next run says what of it.
  if (!ran.ok) return { nodes: [], added: [] };
  const { nodeIds = [] } = ran.output as { nodeIds?: NodeId[] };
  const added = asked.added.flatMap((i): [number, NodeId][] => {
    const id = nodeIds[i];
    return id === undefined ? [] : [[i, id]];
  });
  const ids = [
    ...asked.nodes.filter((id) => Object.hasOwn(doc.nodes, id)),
    ...added.map(([, id]) => id),
  ];
  if (ids.length === 0) return { nodes: [], added: [] };
  // A hidden artboard is measured as it will show.
  for (const id of ids) (doc.nodes[id] as Node).hidden = false;
  const widest = new Map<NodeId, number>();
  for (const mode of layoutModes(doc)) {
    const shown = documentInMode(doc, mode) as Document;
    // oxlint-disable-next-line no-await-in-loop -- the render window measures one page at a time
    const measured = await artboardSizes(shown, ids, renderer);
    if (!measured.ok) return { cause: measured.reason, message: measured.message };
    for (const [id, size] of measured.sizes) {
      widest.set(id, Math.max(widest.get(id) ?? 0, Math.ceil(size?.width ?? 0)));
    }
  }
  // One that shows nothing yet keeps the room of `ARTBOARD_FALLBACK_WIDTH_PX` for what comes.
  const widthOf = (id: NodeId) => widest.get(id) || null;
  return {
    nodes: asked.nodes.map((id) => [id, widthOf(id)]),
    added: added.map(([i, id]) => [i, widthOf(id)]),
  };
}

/** The token types that change no size. */
const PAINT_TOKENS: ReadonlySet<TokenType> = new Set(["color", "shadow", "gradient"]);

/** The modes of `doc`, one of each group that lays out the same: light and dark most often do. */
function layoutModes(doc: Document): string[] {
  const sizing = Object.values(doc.tokens.items).filter(({ type }) => !PAINT_TOKENS.has(type));
  const seen = new Set<string>();
  return doc.tokens.modes.filter((mode) => {
    const values = JSON.stringify(sizing.map((token) => token.values[mode]));
    if (seen.has(values)) return false;
    seen.add(values);
    return true;
  });
}

function widthNotMeasured({ cause, message }: WidthFailure, nodeIds: NodeId[]): WidthDiagnostic {
  return {
    reason: "width-not-measured",
    cause,
    message:
      `Artboards may overlap: the width of those in \`nodeIds\` could not be measured (${message}) ` +
      `and was counted as ${ARTBOARD_FALLBACK_WIDTH_PX} px. A \`width\` in px on an artboard needs ` +
      "no measure.",
    nodeIds,
  };
}
