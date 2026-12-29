import {
  ARTBOARD_FALLBACK_WIDTH_PX,
  artboardMarkups,
  type Author,
  childrenIndex,
  type CommandName,
  createIdGenerator,
  type Document,
  documentInMode,
  executeCommand,
  exportArtboardsPage,
  fontFamilyKey,
  getDescendants,
  layoutModes,
  type MeasuredWidths,
  type Node,
  type NodeId,
  slotId,
  type Unmeasured,
} from "@opendesign/core";
import { type FontService, meantFamilies } from "./fonts.ts";
import type { DocumentHost, HostExecuteOptions, HostExecuteResult } from "./host.ts";
import type { CaptureFailure, Renderer } from "./renderer.ts";

/**
 * Commands that place artboards, for a host that can render (#8). `core` reads an artboard's width
 * in its styles; one it cannot read there (`auto`, a percentage…) it asks for, by refusing the
 * command, and it is measured here. Asked by the command itself, when its turn comes: an artboard
 * another call added meanwhile is asked for too.
 */

/** The box of an artboard once rendered, in px: `x` is from its position, where its slot starts. */
export type ArtboardBox = { x: number; width: number; height: number };

/** The box of a node of an artboard once rendered, in px from that artboard's top left corner. */
export type InnerBox = { x: number; y: number; width: number; height: number };

/**
 * The rendered border boxes of artboards `ids` of `doc`, in its first mode, from one render of them
 * all; `null` for one that has none (hidden). `inner`, the same of the nodes `inside` them, each
 * with its artboard.
 */
export async function artboardBoxes(
  doc: Document,
  ids: readonly NodeId[],
  renderer: Renderer,
  inside: ReadonlyMap<NodeId, NodeId> = new Map(),
): Promise<
  | {
      ok: true;
      boxes: Map<NodeId, ArtboardBox | null>;
      inner: Map<NodeId, InnerBox | null>;
    }
  | CaptureFailure
> {
  const nodeIds = [...ids, ...ids.map(slotId), ...inside.keys()];
  const page = exportArtboardsPage(doc, ids);
  const measured = await renderer.measure({ ...page, nodeIds, properties: [] });
  if (!measured.ok) return measured;
  const boxes = new Map<NodeId, ArtboardBox | null>();
  for (const [i, id] of ids.entries()) {
    const box = measured.elements[i]?.box;
    const slot = measured.elements[ids.length + i]?.box;
    boxes.set(
      id,
      box === undefined || slot === undefined
        ? null
        : { x: box.x - slot.x, width: box.width, height: box.height },
    );
  }
  const corners = new Map(ids.map((id, i) => [id, measured.elements[i]?.box]));
  const inner = new Map<NodeId, InnerBox | null>();
  for (const [i, [id, artboard]] of [...inside].entries()) {
    const box = measured.elements[2 * ids.length + i]?.box;
    const corner = corners.get(artboard);
    inner.set(
      id,
      box === undefined || corner === undefined
        ? null
        : { x: box.x - corner.x, y: box.y - corner.y, width: box.width, height: box.height },
    );
  }
  return { ok: true, boxes, inner };
}

/** `doc` with artboards `ids` shown: a hidden one is measured as it will show. */
export function asShown(doc: Document, ids: readonly NodeId[]): Document {
  const nodes = { ...doc.nodes };
  for (const id of ids) nodes[id] = { ...(doc.nodes[id] as Node), hidden: false };
  return { ...doc, nodes };
}

/** A length as reads give it: a hundredth of a pixel says enough. */
export const roundedPx = (px: number): number => Math.round(px * 100) / 100;

/** How many times one call measures: past it, artboards change faster than it can. */
const MAX_MEASURES = 3;

/** Artboards whose width was a guess: not measured, or before their font came. */
export type WidthDiagnostic = {
  reason: "width-not-measured";
  cause: CaptureFailure["reason"] | "no-renderer" | "font-downloading";
  message: string;
  nodeIds: NodeId[];
};

type Guess = Pick<WidthDiagnostic, "cause" | "message">;

/** Runs command `name` on `host`, with the widths it asks for. `diagnostics`: those it had to guess. */
export async function executeMeasured<N extends CommandName>(
  host: DocumentHost,
  { renderer, fonts }: { renderer?: Renderer | undefined; fonts?: FontService | undefined },
  name: N,
  input: unknown,
  author: Author,
  options: HostExecuteOptions = {},
): Promise<{ result: HostExecuteResult<N>; diagnostics: WidthDiagnostic[] }> {
  const widths = new KnownWidths(input);
  const guesses = new Map<Guess, Unmeasured>();
  let { document } = options;
  const execute = () =>
    host.execute(name, input, author, {
      ...options,
      ...(document === undefined ? {} : { document }),
      widths: (doc) => widths.in(doc),
    });
  const first = await execute();
  if (askedBy(first) === undefined) return { result: first, diagnostics: [] };
  if (document === undefined) {
    // Measuring takes time: what was asked of one document is never done to the next one opened.
    const current = await host.current();
    if (!current.ok) return { result: current, diagnostics: [] };
    ({ document } = current);
  }
  const pinned = document;

  /** Measures what the last run asked for and runs again, until nothing is asked. */
  async function settle(last: HostExecuteResult<N>): Promise<HostExecuteResult<N>> {
    let result = last;
    for (let measures = 0; ; measures++) {
      const asked = askedBy(result);
      if (asked === undefined) return result;
      if (renderer === undefined) {
        const guess: Guess = { cause: "no-renderer", message: "Nothing here renders designs." };
        guesses.set(guess, asked);
        widths.settle(asked);
      } else if (measures >= MAX_MEASURES) {
        const guess: Guess = { cause: "busy", message: "They were changing all the while." };
        guesses.set(guess, asked);
        widths.settle(asked);
      } else {
        // oxlint-disable-next-line no-await-in-loop -- what is measured is the document as it is now
        const read = await host.read({ document: pinned });
        if (!read.ok) return read;
        const doc = read.document;
        const before = widths.sources(doc, asked);
        // oxlint-disable-next-line no-await-in-loop -- each run needs the widths of the measure before it
        const measured = await measureWidths(doc, name, input, author, asked, renderer, fonts);
        if ("cause" in measured) {
          guesses.set(measured, asked);
          widths.settle(asked);
        } else {
          widths.add(measured, before);
          if (measured.late !== undefined) guesses.set(measured.late.guess, measured.late.of);
        }
      }
      // oxlint-disable-next-line no-await-in-loop -- each run asks for what the one before lacked
      result = await execute();
    }
  }

  const result =
    renderer === undefined
      ? await settle(first)
      : await inTurn(renderer, pinned, async (waited) => settle(waited ? await execute() : first));
  if (!result.ok) return { result, diagnostics: [] };
  const { nodeIds = [] } = result.output as { nodeIds?: NodeId[] };
  const diagnostics: WidthDiagnostic[] = [];
  for (const [guess, { nodes, added }] of guesses) {
    const ids = [...nodes, ...added.flatMap((i) => nodeIds[i] ?? [])];
    diagnostics.push(widthNotMeasured(guess, ids));
  }
  return { result, diagnostics };
}

const askedBy = (result: HostExecuteResult<CommandName>): Unmeasured | undefined =>
  result.ok || !("unmeasured" in result) ? undefined : result.unmeasured;

/** The last call measuring for each document (`DocumentHost.current` token), by who renders it. */
const turns = new WeakMap<Renderer, Map<string, Promise<unknown>>>();

/**
 * Runs `work` once those before it on `document` are done, and tells it whether it waited: calls
 * sent at once would each measure while the others add artboards, and never see them all.
 */
async function inTurn<T>(
  renderer: Renderer,
  document: string,
  work: (waited: boolean) => Promise<T>,
): Promise<T> {
  let last = turns.get(renderer);
  if (last === undefined) turns.set(renderer, (last = new Map()));
  const before = last.get(document);
  const turn = before === undefined ? work(false) : before.then(() => work(true));
  const done = turn.catch(() => undefined);
  last.set(document, done);
  try {
    return await turn;
  } finally {
    if (last.get(document) === done) last.delete(document);
  }
}

/** What was rendered to know some widths: the tokens, and the markup of each node by its ID. */
type Sources = { tokens: string; markups: ReadonlyMap<NodeId, string> };

/**
 * The widths measured for one command. Someone may change an artboard while it is measured: its
 * width holds only as long as what was rendered is the same, and is asked for again after that.
 */
class KnownWidths {
  private readonly nodes = new Map<NodeId, { width: number | null; from: Sources | null }>();
  private readonly added = new Map<number, { width: number | null; from: Sources | null }>();
  /** The words of the input: the nodes it names are among them. */
  private words: ReadonlySet<string> | undefined;

  constructor(private readonly input: unknown) {}

  /** What measuring `asked` in `doc` renders of it: those nodes, and what the added ones copy. */
  sources(doc: Document, asked: Unmeasured): Sources {
    const ids = new Set(asked.nodes);
    if (asked.added.length > 0) {
      this.words ??= new Set(JSON.stringify(this.input).match(/[A-Za-z0-9-]+/g));
      for (const word of this.words) ids.add(word);
    }
    return sourcesIn(
      doc,
      [...ids].filter((id) => Object.hasOwn(doc.nodes, id)),
    );
  }

  add({ nodes, added }: Pick<Measured, "nodes" | "added">, from: Sources): void {
    for (const [id, width] of nodes) this.nodes.set(id, { width, from });
    for (const [i, width] of added) this.added.set(i, { width, from });
  }

  /** Counts `asked` as last measured, or as unknown, whatever changes. */
  settle(asked: Unmeasured): void {
    for (const id of asked.nodes) {
      this.nodes.set(id, { width: this.nodes.get(id)?.width ?? null, from: null });
    }
    for (const i of asked.added) {
      this.added.set(i, { width: this.added.get(i)?.width ?? null, from: null });
    }
  }

  /** Those that hold in `doc`. */
  in(doc: Document): MeasuredWidths {
    const rendered = new Set<NodeId>();
    for (const { from } of [...this.nodes.values(), ...this.added.values()]) {
      for (const id of from?.markups.keys() ?? []) rendered.add(id);
    }
    const now = sourcesIn(
      doc,
      [...rendered].filter((id) => Object.hasOwn(doc.nodes, id)),
    );
    const same = (from: Sources, id: NodeId) => now.markups.get(id) === from.markups.get(id);
    const nodes = new Map<NodeId, number | null>();
    for (const [id, { width, from }] of this.nodes) {
      if (from === null || (from.tokens === now.tokens && same(from, id))) nodes.set(id, width);
    }
    const added = new Map<number, number | null>();
    for (const [i, { width, from }] of this.added) {
      const holds =
        from === null ||
        (from.tokens === now.tokens && [...from.markups.keys()].every((id) => same(from, id)));
      if (holds) added.set(i, width);
    }
    return { nodes, added };
  }
}

function sourcesIn(doc: Document, ids: readonly NodeId[]): Sources {
  if (ids.length === 0) return { tokens: JSON.stringify(doc.tokens), markups: new Map() };
  return { tokens: JSON.stringify(doc.tokens), markups: artboardMarkups(doc, ids) };
}

type Measured = {
  nodes: [NodeId, number | null][];
  added: [number, number | null][];
  /** Those measured in a fallback font, theirs still on its way. */
  late?: { guess: Guess; of: Unmeasured };
};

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
  fonts: FontService | undefined,
): Promise<Measured | Guess> {
  const ran = executeCommand(doc, name, input, {
    ids: createIdGenerator("measure"),
    author,
    time: 0,
  });
  // The document changed since it asked: the next run says what of it.
  if (!ran.ok) return { nodes: [], added: [] };
  const { nodeIds = [] } = ran.output as { nodeIds?: NodeId[] };
  const nodes = asked.nodes.filter((id) => Object.hasOwn(doc.nodes, id));
  const added = asked.added.flatMap((i): [number, NodeId][] => {
    const id = nodeIds[i];
    return id === undefined ? [] : [[i, id]];
  });
  const ids = [...nodes, ...added.map(([, id]) => id)];
  if (ids.length === 0) return { nodes: [], added: [] };
  // A hidden artboard is measured as it will show.
  for (const id of ids) (doc.nodes[id] as Node).hidden = false;
  const late = await lateFonts(doc, ids, fonts);
  const widest = new Map<NodeId, number>();
  for (const mode of layoutModes(doc.tokens)) {
    const shown = documentInMode(doc, mode) as Document;
    // oxlint-disable-next-line no-await-in-loop -- the render window measures one page at a time
    const measured = await artboardBoxes(shown, ids, renderer);
    if (!measured.ok) return { cause: measured.reason, message: measured.message };
    for (const [id, box] of measured.boxes) {
      const right = box === null || box.width === 0 ? 0 : Math.ceil(box.x + box.width);
      widest.set(id, Math.max(widest.get(id) ?? 0, right));
    }
  }
  // One that shows nothing yet keeps the room of `ARTBOARD_FALLBACK_WIDTH_PX` for what comes.
  const widthOf = (id: NodeId) => widest.get(id) || null;
  const widths: Measured = {
    nodes: nodes.map((id) => [id, widthOf(id)]),
    added: added.map(([i, id]) => [i, widthOf(id)]),
  };
  if (late.families.length > 0) {
    widths.late = {
      guess: {
        cause: "font-downloading",
        message: `${late.families.map((family) => `\`${family}\``).join(", ")} was still being downloaded.`,
      },
      of: {
        nodes: nodes.filter((id) => late.ids.has(id)),
        added: added.flatMap(([i, id]) => (late.ids.has(id) ? [i] : [])),
      },
    };
  }
  return widths;
}

/**
 * Waits for the Google Fonts families artboards `ids` of `doc` use, after it starts the download of
 * those the write would start. Those still on their way (`awaitDownloads`), and who uses them.
 */
async function lateFonts(
  doc: Document,
  ids: readonly NodeId[],
  fonts: FontService | undefined,
): Promise<{ families: string[]; ids: ReadonlySet<NodeId> }> {
  if (fonts === undefined) return { families: [], ids: new Set() };
  const children = childrenIndex(doc);
  const used = new Map(
    ids.map((id) => [id, meantFamilies(doc, [id, ...getDescendants(doc, id, children)])]),
  );
  const missing = await fonts.missing([...new Set([...used.values()].flat())]);
  if (missing.length === 0) return { families: [], ids: new Set() };
  await fonts.fetch(missing);
  const families = await fonts.awaitDownloads(missing);
  const late = new Set(families.map(fontFamilyKey));
  return {
    families,
    ids: new Set(ids.filter((id) => used.get(id)?.some((each) => late.has(fontFamilyKey(each))))),
  };
}

function widthNotMeasured({ cause, message }: Guess, nodeIds: NodeId[]): WidthDiagnostic {
  return {
    reason: "width-not-measured",
    cause,
    message:
      `Artboards may overlap: the width of those in \`nodeIds\` is a guess (${message}): as last ` +
      `measured, or ${ARTBOARD_FALLBACK_WIDTH_PX} px. A \`width\` in px on an artboard needs no ` +
      "measure.",
    nodeIds,
  };
}
