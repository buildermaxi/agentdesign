import { exactKeys, isFields, readList } from "./message-fields.ts";
import { FORBIDDEN_NAME, hasControl } from "./projects.ts";

/**
 * What a design is exported to (#5): what the page asks for, the app's process and the server
 * write, and the tool of an agent takes. Pure: names and limits, no file.
 */

export const EXPORT_FORMATS = ["png", "jpeg", "webp", "pdf"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** The endings of a file of each format, in lower case, the first one given to a new file. */
export const EXPORT_EXTENSIONS: Readonly<Record<ExportFormat, readonly string[]>> = {
  png: [".png"],
  jpeg: [".jpg", ".jpeg"],
  webp: [".webp"],
  pdf: [".pdf"],
};

/** Image pixels per CSS pixel. A PDF has no scale: its page is the size of the node. */
export const MIN_EXPORT_SCALE = 0.5;
export const MAX_EXPORT_SCALE = 4;

/** The most nodes of one export: the pages of a PDF, or the images a person saves at once. */
export const MAX_EXPORT_NODES = 100;

/** What a person exports: each node is a page of the PDF, or an image of its own. */
export type ExportRequest = {
  /** In order, with the names their files are suggested from. */
  nodes: { id: string; name: string }[];
  format: ExportFormat;
  scale: number;
  /** The token mode the canvas shows. */
  mode: string;
};

/** `canceled`: the person closed the system's dialog. `failed`: `message` says why, a sentence. */
export type ExportOutcome =
  /** `notice`: what the file could not hold, a sentence. */
  | { ok: true; notice: string | null }
  | { ok: false; reason: "canceled" | "failed"; message: string };

export const isExportFormat = (value: unknown): value is ExportFormat =>
  EXPORT_FORMATS.some((format) => format === value);

export const isExportScale = (value: unknown): value is number =>
  typeof value === "number" && value >= MIN_EXPORT_SCALE && value <= MAX_EXPORT_SCALE;

/** Validates what a page asks to export; `undefined` when it is no such thing. */
export function readExportRequest(value: unknown): ExportRequest | undefined {
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["nodes", "format", "scale", "mode"]) !== undefined) return undefined;
  const { format, scale, mode } = value;
  const nodes = readList(value.nodes, MAX_EXPORT_NODES, (node) => {
    if (!isFields(node) || exactKeys(node, ["id", "name"]) !== undefined) return undefined;
    const { id, name } = node;
    return typeof id === "string" && typeof name === "string" ? { id, name } : undefined;
  });
  if (nodes === undefined || nodes.length === 0 || typeof mode !== "string") return undefined;
  return isExportFormat(format) && isExportScale(scale)
    ? { nodes, format, scale, mode }
    : undefined;
}

/** The same of what came of it. */
export function readExportOutcome(value: unknown): ExportOutcome | undefined {
  if (!isFields(value)) return undefined;
  if (value.ok === true) {
    const { notice } = value;
    if (exactKeys(value, ["ok", "notice"]) !== undefined) return undefined;
    return notice === null || typeof notice === "string" ? { ok: true, notice } : undefined;
  }
  const { ok, reason, message } = value;
  if (ok !== false || exactKeys(value, ["ok", "reason", "message"]) !== undefined) return undefined;
  return (reason === "canceled" || reason === "failed") && typeof message === "string"
    ? { ok, reason, message }
    : undefined;
}

/** Whether the name of the file at `path` ends as those of `format` do, with something before. */
export function hasExportExtension(path: string, format: ExportFormat): boolean {
  const file = (path.split(/[/\\]/).pop() ?? "").toLowerCase();
  return EXPORT_EXTENSIONS[format].some((end) => file.endsWith(end) && file.length > end.length);
}

/** The longest name given to a file, in characters: at most 4 bytes each, with room for an ending. */
const MAX_FILE_NAME_LENGTH = 60;

/** `name`, a layer's, as the name of a file every system takes, without its extension. */
export function exportFileName(name: string): string {
  const kept = Array.from(name, (character) =>
    FORBIDDEN_NAME.test(character) || hasControl(character) ? "-" : character,
  );
  const short = kept.slice(0, MAX_FILE_NAME_LENGTH).join("");
  return short.replace(/^[\s.]+|[\s.]+$/g, "") || "Untitled";
}
