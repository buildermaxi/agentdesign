import {
  artboardSize,
  childrenIndex,
  type Document,
  firstMode,
  fontFamilyKey,
  getPages,
  type Node,
  type NodeId,
  nodeName,
  type ParentId,
  type TokenType,
} from "@opendesign/core";
import { awaitFonts, type FontService, meantFamilies } from "./fonts.ts";
import { subtree } from "./lint.ts";
import { artboardBoxes, asShown, roundedPx } from "./placement.ts";
import type { CaptureFailure, Renderer } from "./renderer.ts";

/**
 * What `get_document_info` says of a document (#3): enough to know a design one did not write, and
 * never more than a bounded answer, whatever the document holds. What a list leaves out is flagged
 * and counted; get_tree lists the pages and artboards left out, with the same fields.
 */

/** Most pages, artboards (of all pages together), font families and token modes, of each. */
export const MAX_INFO_ENTRIES = 20;
/** Longest name given, in characters (code points). */
export const INFO_NAME_LIMIT = 80;

type CutName = { name: string; nameCut?: true };

/** An artboard's border box, in px, in the first token mode. */
type Size = {
  /** `null`: neither its styles nor a render told. */
  width: number | null;
  height: number | null;
  /** Those of the two its styles leave to its content: they come from a render. */
  measured?: ("width" | "height")[];
};

export type InfoArtboard = { id: NodeId; x: number; y: number } & CutName & Size;

export type InfoPage = {
  id: string;
  artboardCount: number;
  artboards: InfoArtboard[];
  /** Present when `artboards` leaves some out. */
  cut?: true;
} & CutName;

/** `null`: the host cannot tell, or could not list the installed fonts. */
export type FontStatus = "installed" | "cached" | "missing" | null;

/** Artboards whose size is `null`, and why they could not be measured. */
export type SizeDiagnostic = {
  reason: "size-not-measured";
  cause: CaptureFailure["reason"] | "no-renderer";
  message: string;
  nodeIds: NodeId[];
};

/** Artboards measured in a fallback font: one for all the families late, however many. */
export type LateFontsDiagnostic = {
  reason: "font-downloading";
  message: string;
  nodeIds: NodeId[];
};

export type InfoDiagnostic = SizeDiagnostic | LateFontsDiagnostic;

export type DocumentSummary = {
  pageCount: number;
  pages: InfoPage[];
  pagesCut?: true;
  fontCount: number;
  /** The families the styles mean, in any mode: the missing ones first, then by name. */
  fonts: ({ status: FontStatus } & CutName)[];
  fontsCut?: true;
  tokenCount: number;
  tokens: {
    types: Partial<Record<TokenType, number>>;
    modeCount: number;
    modes: string[];
    modesCut?: true;
  };
};

/**
 * `doc` summed up. Artboards whose styles do not tell their size are measured with `renderer`, in
 * one render of those listed, hidden ones as they will show. Without it, or when it fails, their
 * size is `null`, and `diagnostics` says why.
 */
export async function summarizeDocument(
  doc: Document,
  { renderer, fonts }: { renderer: Renderer | undefined; fonts: FontService | undefined },
): Promise<{ summary: DocumentSummary; diagnostics: InfoDiagnostic[] }> {
  const children = childrenIndex(doc);
  const allPages = getPages(doc);
  const pageIds = allPages.slice(0, MAX_INFO_ENTRIES);
  const boards = pageIds.map((id) => children.get(id) ?? []);
  const shares = evenShares(
    boards.map((each) => each.length),
    MAX_INFO_ENTRIES,
  );
  const listed = boards.map((each, i) => each.slice(0, shares[i]));
  const { sizes, diagnostics } = await sizesOf(doc, listed.flat(), children, renderer, fonts);
  const pages: InfoPage[] = [];
  for (const [i, id] of pageIds.entries()) {
    const artboards: InfoArtboard[] = [];
    for (const board of listed[i] as NodeId[]) {
      const { x, y } = doc.relations[board]?.position ?? { x: 0, y: 0 };
      const name = cutName(nodeName(doc.nodes[board] as Node, () => children.has(board)));
      artboards.push({ id: board, ...name, x, y, ...(sizes.get(board) as Size) });
    }
    const artboardCount = (boards[i] as NodeId[]).length;
    const page: InfoPage = {
      id,
      ...cutName(doc.pages[id]?.name ?? ""),
      artboardCount,
      artboards,
    };
    if (artboards.length < artboardCount) page.cut = true;
    pages.push(page);
  }
  const families = await fontsOf(doc, fonts);
  const types: Partial<Record<TokenType, number>> = {};
  const tokens = Object.values(doc.tokens.items);
  for (const { type } of tokens) types[type] = (types[type] ?? 0) + 1;
  const { modes } = doc.tokens;
  return {
    summary: {
      pageCount: allPages.length,
      pages,
      ...(allPages.length > pages.length ? { pagesCut: true } : {}),
      fontCount: families.length,
      fonts: families.slice(0, MAX_INFO_ENTRIES),
      ...(families.length > MAX_INFO_ENTRIES ? { fontsCut: true } : {}),
      tokenCount: tokens.length,
      tokens: {
        types,
        modeCount: modes.length,
        modes: modes.slice(0, MAX_INFO_ENTRIES),
        ...(modes.length > MAX_INFO_ENTRIES ? { modesCut: true } : {}),
      },
    },
    diagnostics,
  };
}

/** `limit` shared among `counts`, one each in turn: a page full of artboards hides no other. */
function evenShares(counts: readonly number[], limit: number): number[] {
  const shares = counts.map(() => 0);
  let left = Math.min(
    limit,
    counts.reduce((total, count) => total + count, 0),
  );
  while (left > 0) {
    for (const [i, count] of counts.entries()) {
      if (left === 0 || (shares[i] as number) >= count) continue;
      shares[i] = (shares[i] as number) + 1;
      left--;
    }
  }
  return shares;
}

function cutName(name: string): CutName {
  const codePoints = Array.from(name);
  if (codePoints.length <= INFO_NAME_LIMIT) return { name };
  return { name: codePoints.slice(0, INFO_NAME_LIMIT).join(""), nameCut: true };
}

/** The size of each of `ids`: told by its styles, else measured, else `null`. */
async function sizesOf(
  doc: Document,
  ids: readonly NodeId[],
  children: ReadonlyMap<ParentId, readonly NodeId[]>,
  renderer: Renderer | undefined,
  fonts: FontService | undefined,
): Promise<{ sizes: Map<NodeId, Size>; diagnostics: InfoDiagnostic[] }> {
  const mode = firstMode(doc.tokens);
  const sizes = new Map<NodeId, Size>();
  const untold: NodeId[] = [];
  for (const id of ids) {
    const { width, height } = artboardSize(doc.nodes[id] as Node, doc.tokens, mode);
    sizes.set(id, {
      width: width === null ? null : roundedPx(width),
      height: height === null ? null : roundedPx(height),
    });
    if (width === null || height === null) untold.push(id);
  }
  if (untold.length === 0) return { sizes, diagnostics: [] };
  const notMeasured = ({
    reason,
    message,
  }: Pick<SizeDiagnostic, "message"> & {
    reason: SizeDiagnostic["cause"];
  }): SizeDiagnostic => ({
    reason: "size-not-measured",
    cause: reason,
    message: `The size of the artboards in \`nodeIds\` is not known in full: ${message}`,
    nodeIds: untold,
  });
  if (renderer === undefined) {
    const failure = { reason: "no-renderer", message: "nothing here renders designs." } as const;
    return { sizes, diagnostics: [notMeasured(failure)] };
  }
  const nodes = untold.flatMap((id) => subtree(doc, id, children));
  const { length: late } = await awaitFonts(doc, nodes, fonts, mode);
  const rendered = await artboardBoxes(asShown(doc, untold), untold, renderer);
  if (!rendered.ok) return { sizes, diagnostics: [notMeasured(rendered)] };
  for (const [id, box] of rendered.boxes) {
    const size = sizes.get(id) as Size;
    // `display: none` in its own styles: it has no size.
    if (box === null) continue;
    size.measured = [];
    for (const axis of ["width", "height"] as const) {
      if (size[axis] !== null) continue;
      size[axis] = roundedPx(box[axis]);
      size.measured.push(axis);
    }
  }
  if (late === 0) return { sizes, diagnostics: [] };
  const message =
    `Font families still downloading: ${late}. The artboards in \`nodeIds\` were measured with a ` +
    "fallback font where they use them. Read again later.";
  return { sizes, diagnostics: [{ reason: "font-downloading", message, nodeIds: untold }] };
}

const familyKeys = (known: readonly { family: string }[]) =>
  new Set(known.map(({ family }) => fontFamilyKey(family)));

/** The families the document means, in any mode, and whether each is there: the missing first. */
async function fontsOf(
  doc: Document,
  fonts: FontService | undefined,
): Promise<DocumentSummary["fonts"]> {
  const families = meantFamilies(doc, Object.keys(doc.nodes));
  if (families.length === 0) return [];
  const list = await fonts?.list();
  const installed = familyKeys(list?.installed ?? []);
  const cached = familyKeys(list?.cached ?? []);
  const absent: FontStatus = list === undefined || list.installed === null ? null : "missing";
  const found = families.map((family): DocumentSummary["fonts"][number] => {
    const key = fontFamilyKey(family);
    const status: FontStatus = installed.has(key)
      ? "installed"
      : cached.has(key)
        ? "cached"
        : absent;
    return Object.assign(cutName(family), { status });
  });
  const rank = (status: FontStatus) => (status === "missing" ? 0 : status === null ? 1 : 2);
  return found.toSorted(
    (a, b) => rank(a.status) - rank(b.status) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
}
