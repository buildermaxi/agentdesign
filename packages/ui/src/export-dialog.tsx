/** @jsxImportSource preact */
import {
  type Document,
  EXPORT_FORMATS,
  type ExportFormat,
  getChildren,
  getDescendants,
  isExportFormat,
  MAX_EXPORT_NODES,
  type NodeId,
  type PageId,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { CircleAlert, Download } from "lucide-preact";
import { useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Dialog } from "./dialog.tsx";
import { Icon } from "./icon.tsx";
import { Segmented } from "./segmented.tsx";

/** What came of the export asked last. `busy`: it is being written, or the person picks where. */
export type ExportTried = { busy: boolean; problem: string | null };

export type ExportedNode = { id: NodeId; name: string };

export type ExportDialogProps = {
  /** One at least. */
  nodes: readonly ExportedNode[];
  /** They are the selection, not the artboards of the page. */
  selected: boolean;
  initial: { format: ExportFormat; scale: number };
  tried: ReadonlySignal<ExportTried>;
  run(format: ExportFormat, scale: number): void;
  close(): void;
};

const FORMAT_NAMES: Readonly<Record<ExportFormat, string>> = {
  png: "PNG",
  jpeg: "JPEG",
  webp: "WebP",
  pdf: "PDF",
};
const FORMATS = EXPORT_FORMATS.map((value) => ({ value, label: FORMAT_NAMES[value] }));
const SCALES = [0.5, 1, 2, 3, 4].map((scale) => ({ value: String(scale), label: `${scale}×` }));

/**
 * What File › Export… is for: the nodes selected, or with none, the artboards of page `page` that
 * are not hidden, in document order.
 */
export function exportedNodes(
  doc: Document,
  page: PageId | null,
  selection: readonly NodeId[],
): ExportedNode[] {
  if (page === null) return [];
  const chosen = new Set(selection);
  const ids =
    chosen.size > 0
      ? getDescendants(doc, page).filter((id) => chosen.has(id))
      : getChildren(doc, page).filter((id) => doc.nodes[id]?.hidden !== true);
  return ids.map((id) => ({ id, name: doc.nodes[id]?.name ?? "" }));
}

/** Asks for the format and the scale of an export; where it goes is asked next, by the system. */
export function ExportDialog(props: ExportDialogProps) {
  const { nodes, tried } = props;
  const { busy, problem } = tried.value;
  const [format, setFormat] = useState(props.initial.format);
  const [scale, setScale] = useState(props.initial.scale);
  const [first] = nodes;
  const kind = props.selected ? "layers" : "artboards";
  const what = nodes.length === 1 ? `“${first?.name}”` : `${nodes.length} ${kind}`;
  const many = nodes.length > MAX_EXPORT_NODES;
  const said = many
    ? `At most ${MAX_EXPORT_NODES} are exported at once: select those you want.`
    : problem;
  return (
    <Dialog
      title={`Export ${what}`}
      icon={Download}
      width={440}
      buttons={
        <>
          <Button onClick={props.close}>{busy ? "Close" : "Cancel"}</Button>
          <Button
            variant="primary"
            disabled={busy || many}
            onClick={() => props.run(format, scale)}
          >
            {busy ? "Exporting…" : "Export…"}
          </Button>
        </>
      }
      close={props.close}
    >
      <div class="od-dialog-fields">
        <div class="od-dialog-choice">
          <span aria-hidden="true">Format</span>
          <Segmented
            label="Format"
            value={format}
            segments={FORMATS}
            onPick={(value) => {
              if (isExportFormat(value)) setFormat(value);
            }}
          />
        </div>
        {format === "pdf" ? null : (
          <div class="od-dialog-choice">
            <span aria-hidden="true">Scale</span>
            <Segmented
              label="Scale"
              value={String(scale)}
              segments={SCALES}
              onPick={(value) => setScale(Number(value))}
            />
          </div>
        )}
        <p>{hint(format, nodes.length)}</p>
        <p class="od-dialog-problem" role="alert">
          {said === null ? null : (
            <>
              <Icon of={CircleAlert} />
              <span>{said}</span>
            </>
          )}
        </p>
      </div>
    </Dialog>
  );
}

function hint(format: ExportFormat, count: number): string {
  if (format === "pdf") {
    return count === 1 ? "One page, of its size." : "One file, with a page of its size for each.";
  }
  const background =
    format === "jpeg" ? "Transparent areas become white." : "Transparent areas stay transparent.";
  return count === 1 ? background : `One file each, in a folder you pick. ${background}`;
}
