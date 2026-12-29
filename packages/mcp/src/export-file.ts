import {
  type Document,
  EXPORT_EXTENSIONS,
  type ExportFormat,
  exportPrintPage,
  exportRenderPage,
  firstMode,
  hasExportExtension,
  type NodeId,
  notInPdf,
} from "@opendesign/core";
import { parse } from "node:path";
import { checkAbsolute, type FileFailure, fileFailure } from "./app.ts";
import { awaitFonts, type FontDiagnostic, type FontService } from "./fonts.ts";
import { artboardNodes } from "./lint.ts";
import type { CaptureFailure, Renderer } from "./renderer.ts";

/**
 * Nodes written to a file, as an image or a PDF (#5): the same for `export_file` and for a person's
 * File › Export.
 */

/** The disk, for who may write on it: a host whose clients are on its own machine. */
export type ExportFiles = {
  /**
   * Where a file asked for at `path` goes, links followed. A failure when it may not be there
   * (`invalid-path`), or when something is and is not to be replaced (`already-exists`).
   */
  place(path: string, overwrite: boolean): Promise<{ ok: true; path: string } | FileFailure>;
  /**
   * Writes the file at `path`, which `place` gave, its missing folders created: whole, or not at
   * all. What is there since is still not replaced without `overwrite`.
   */
  write(path: string, bytes: Uint8Array, overwrite: boolean): Promise<{ ok: true } | FileFailure>;
};

/** A JPEG or a WebP to keep is less compressed than one an agent only looks at. */
const EXPORT_QUALITY = 90;

export type ExportToFile = {
  document: Document;
  /** Several for a PDF alone. */
  nodeIds: readonly string[];
  path: string;
  format: ExportFormat;
  scale: number;
  /** Default: the first. */
  mode?: string | undefined;
  overwrite: boolean;
};

export type ExportServices = {
  files: ExportFiles;
  renderer: Renderer;
  fonts: FontService | undefined;
};

/** Nodes a PDF does not show as the canvas does: Chrome leaves `property` out of it. */
export type PdfDiagnostic = {
  reason: "not-in-pdf";
  property: string;
  nodeIds: NodeId[];
  message: string;
};

export type ExportDiagnostic = FontDiagnostic | PdfDiagnostic;

/** The file written, with the size of the image in pixels, or that of each page in CSS pixels. */
export type ExportedFile = {
  path: string;
  bytes: number;
  diagnostics: ExportDiagnostic[];
} & ({ width: number; height: number } | { pages: { width: number; height: number }[] });

export type ExportFailure =
  | ({ kind: "file" } & FileFailure)
  | ({ kind: "render" } & CaptureFailure)
  | { kind: "read"; ok: false; reason: string; message: string; unknownIds?: string[] };

/** `undefined` for an absolute path whose name ends as the files of `format` do. */
export function checkExportPath(path: string, format: ExportFormat): FileFailure | undefined {
  const relative = checkAbsolute(path);
  if (relative !== undefined || hasExportExtension(path, format)) return relative;
  const endings = EXPORT_EXTENSIONS[format].map((end) => `\`${end}\``).join(" or ");
  return fileFailure(
    "invalid-path",
    `\`${path}\` is not the path of a ${format}: end it in ${endings}.`,
  );
}

/** Renders the nodes, then writes them. What fails before the write touches no file. */
export async function exportToFile(
  asked: ExportToFile,
  { files, renderer, fonts }: ExportServices,
): Promise<({ ok: true } & ExportedFile) | ExportFailure> {
  const { format, overwrite } = asked;
  const refused = checkExportPath(asked.path, format);
  if (refused !== undefined) return { kind: "file", ...refused };
  // Before the time a render takes, and asked again by the write.
  const placed = await files.place(asked.path, overwrite);
  if (!placed.ok) return { kind: "file", ...placed };
  // A link may lead to a file of another kind, which is no export to replace.
  const led = checkExportPath(placed.path, format);
  if (led !== undefined) return { kind: "file", ...led };
  const rendered = await render(asked, renderer, fonts);
  if (!rendered.ok) return rendered;
  const { bytes, size, diagnostics } = rendered;
  const written = await files.write(placed.path, bytes, overwrite);
  if (!written.ok) return { kind: "file", ...written };
  return { ok: true, path: placed.path, bytes: bytes.byteLength, diagnostics, ...size };
}

type Rendered = {
  ok: true;
  bytes: Uint8Array;
  size: { width: number; height: number } | { pages: { width: number; height: number }[] };
  diagnostics: ExportDiagnostic[];
};

const pdfDiagnostics = (document: Document, exported: readonly NodeId[]): PdfDiagnostic[] =>
  notInPdf(document, exported).map(({ property, nodeIds }) => ({
    reason: "not-in-pdf",
    property,
    nodeIds,
    message:
      `Chrome leaves \`${property}\` out of a PDF: what is behind these nodes shows as if they had ` +
      "none. An image of the node keeps it.",
  }));

/** The name of a file, without its ending. */
const titleOf = (path: string) => parse(path).name;

async function render(
  { document, nodeIds, path, format, scale, mode }: ExportToFile,
  renderer: Renderer,
  fonts: FontService | undefined,
): Promise<Rendered | ExportFailure> {
  const shown = mode ?? firstMode(document.tokens);
  const fontsReady = () => awaitFonts(document, artboardNodes(document, nodeIds), fonts, shown);
  const options = mode === undefined ? {} : { mode };
  if (format === "pdf") {
    const page = exportPrintPage(document, nodeIds, { ...options, title: titleOf(path) });
    if (!page.ok) return { kind: "read", ...page };
    const diagnostics = [...(await fontsReady()), ...pdfDiagnostics(document, nodeIds)];
    const { html, assets, sheets } = page;
    const printed = await renderer.print({ html, assets, sheets });
    if (!printed.ok) return { kind: "render", ...printed };
    return { ok: true, bytes: printed.bytes, size: { pages: printed.pages }, diagnostics };
  }
  const [nodeId, ...others] = nodeIds;
  if (nodeId === undefined || others.length > 0) {
    const message = `A \`${format}\` holds one node: export each to its own file, or all as a \`pdf\`.`;
    return { kind: "read", ok: false, reason: "one-node", message };
  }
  const page = exportRenderPage(document, nodeId, { ...options, alone: true });
  if (!page.ok) return { kind: "read", ...page };
  const diagnostics = await fontsReady();
  const { html, assets } = page;
  const captured = await renderer.capture({
    html,
    assets,
    nodeId,
    scale,
    format,
    // Not where the format has no transparency.
    background: format === "jpeg" ? "white" : "transparent",
    ...(format === "png" ? {} : { quality: EXPORT_QUALITY }),
  });
  if (!captured.ok) return { kind: "render", ...captured };
  const { bytes, width, height } = captured;
  return { ok: true, bytes, size: { width, height }, diagnostics };
}
