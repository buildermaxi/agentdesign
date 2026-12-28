/** @jsxImportSource preact */
import type { LibraryImage, LibraryReport } from "@opendesign/core";
import type { ReadonlySignal, Signal } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import { Button } from "./controls.tsx";

/**
 * The Library screen (#71, #52): a view of the window, over the
 * document, that lists the image library and cleans it. Its confirmations are steps of the view,
 * each listing what will go; the main process deletes only what is still eligible then.
 */

/** What the view shows: the list, or one of its confirmations. */
export type LibraryStep = "list" | "delete" | "empty";

export type LibraryViewProps = {
  /** The main process's last report; `null` while it is read. */
  report: ReadonlySignal<LibraryReport | null>;
  /** What the last cleanup did, or why it was refused. */
  message: ReadonlySignal<string | null>;
  step: Signal<LibraryStep>;
  /** True from a confirmation until its outcome arrives: confirming again sends nothing. */
  pending: ReadonlySignal<boolean>;
  /** What cleans the library; `null` where the page only shows it (a browser, #266). */
  cleanup: LibraryCleanupActions | null;
  /** The address of an image, by its hash. */
  imageUrl(hash: string): string;
  close(): void;
};

export type LibraryCleanupActions = {
  /** The human confirmed "Delete unused": these images, and these vanished files to forget. */
  deleteUnused(hashes: string[], forget: string[]): void;
  /** The human confirmed "Empty all": these images. */
  empty(hashes: string[]): void;
};

/** What the screen says of the images it shows, where it shows only some of the library's. */
export const FOLDER_IMAGES_NOTE = "The images the designs of this folder use.";

/** What the screen says plainly (#71): a design out of the app's sight can lose its images. */
export const OUT_OF_SIGHT_WARNING =
  "An image counts as used only by the files this app knows: those it opened or saved. A design " +
  "moved, copied or renamed outside the app since is out of its sight, and can lose its images " +
  "after a cleanup.";

export const LOST_RECORD_WARNING =
  "The record of which files use which images is lost or unreadable: no image can be known to be " +
  "unused, so Delete unused is refused. Empty all still works.";

export function LibraryView(props: LibraryViewProps) {
  const { report: reportSignal, message, step, cleanup } = props;
  const report = reportSignal.value;
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => root.current?.focus(), []);

  const heading = (
    <div class="od-library-bar">
      <h1 class="od-library-title">Image library</h1>
      <Button onClick={props.close}>Close</Button>
    </div>
  );
  if (report === null) {
    return (
      <div class="od-library" ref={root} tabIndex={-1} aria-label="Image library">
        {heading}
        <p class="od-library-note">Reading the library…</p>
      </div>
    );
  }
  const total = report.images.reduce((sum, image) => sum + image.bytes, 0);
  const vanished = report.files.filter((file) => file.vanished).map((file) => file.path);
  const unused = new Set(report.unused);
  const toDelete = report.images.filter((image) => unused.has(image.hash));
  const canDelete = report.known && (toDelete.length > 0 || vanished.length > 0);
  const shown = step.value;
  const pending = props.pending.value;
  const back = () => (step.value = "list");

  return (
    <div class="od-library" ref={root} tabIndex={-1} aria-label="Image library">
      {heading}
      <p class="od-library-summary">
        {count(report.images.length, "image")}, {formatBytes(total)}
        {report.known && cleanup !== null ? ` · ${report.unused.length} unused` : ""}
      </p>
      <p class="od-library-note">{cleanup === null ? FOLDER_IMAGES_NOTE : OUT_OF_SIGHT_WARNING}</p>
      {report.known ? null : (
        <p class="od-library-warning" role="alert">
          {LOST_RECORD_WARNING}
        </p>
      )}
      {message.value === null ? null : (
        <p class="od-library-message" role="status">
          {message.value}
        </p>
      )}
      {shown === "list" && cleanup !== null ? (
        <div class="od-library-actions">
          <Button disabled={!canDelete} onClick={() => (step.value = "delete")}>
            Delete unused…
          </Button>
          <Button disabled={report.images.length === 0} onClick={() => (step.value = "empty")}>
            Empty all…
          </Button>
        </div>
      ) : null}
      {shown === "delete" && !canDelete ? (
        <NothingToConfirm back={back}>
          {report.known
            ? "Nothing to delete: no image is unused, and no known file is missing."
            : "Nothing can be deleted while the record is lost."}
        </NothingToConfirm>
      ) : null}
      {shown === "empty" && report.images.length === 0 ? (
        <NothingToConfirm back={back}>Nothing to delete.</NothingToConfirm>
      ) : null}
      {shown === "delete" && canDelete && cleanup !== null ? (
        <ConfirmDelete
          pending={pending}
          images={toDelete}
          vanished={vanished}
          confirm={() =>
            cleanup.deleteUnused(
              toDelete.map((image) => image.hash),
              vanished,
            )
          }
          cancel={back}
        />
      ) : null}
      {shown === "empty" && report.images.length > 0 && cleanup !== null ? (
        <ConfirmEmpty
          pending={pending}
          images={report.images}
          files={report.files.length}
          confirm={() => cleanup.empty(report.images.map((image) => image.hash))}
          cancel={back}
        />
      ) : null}
      {report.images.length === 0 ? (
        <p class="od-library-note">
          {cleanup === null ? "No design here uses an image." : "The library holds no image."}
        </p>
      ) : (
        <ul class="od-library-list" aria-label="Images">
          {report.images.map((image) => (
            <ImageRow
              key={image.hash}
              image={image}
              url={props.imageUrl(image.hash)}
              unused={unused.has(image.hash)}
              vanished={vanished}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

/** A confirmation step with nothing to confirm: what it would have done, and the way back. */
function NothingToConfirm(props: { children: string; back(): void }) {
  return (
    <section class="od-library-nothing">
      <p>{props.children}</p>
      <div class="od-library-actions">
        <Button onClick={props.back}>Back</Button>
      </div>
    </section>
  );
}

function ConfirmDelete(props: {
  pending: boolean;
  images: LibraryImage[];
  vanished: string[];
  confirm(): void;
  cancel(): void;
}) {
  const { images, vanished } = props;
  const bytes = images.reduce((sum, image) => sum + image.bytes, 0);
  return (
    <section class="od-library-confirm" aria-label="Delete unused images">
      <p>
        {images.length === 0
          ? "No image will be deleted."
          : `${images.length === 1 ? "This image" : `These ${count(images.length, "image")}`} (${formatBytes(bytes)}) will be deleted:`}
      </p>
      {images.length === 0 ? null : (
        <ul class="od-library-confirm-list" aria-label="Images to delete">
          {images.map((image) => (
            <li key={image.hash}>
              {shortHash(image.hash)} · {image.width}×{image.height} · {formatBytes(image.bytes)}
              {image.usedBy.length > 0 ? ` · only used by missing files` : ""}
            </li>
          ))}
        </ul>
      )}
      {vanished.length === 0 ? null : (
        <>
          <p>
            {vanished.length === 1
              ? "This known file no longer exists where it was: it is forgotten, and its images count as unused."
              : `These ${count(vanished.length, "known file")} no longer exist where they were: they are forgotten, and their images count as unused.`}
          </p>
          <ul class="od-library-confirm-list" aria-label="Missing files">
            {vanished.map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </>
      )}
      <div class="od-library-actions">
        <Button variant="danger" disabled={props.pending} onClick={props.confirm}>
          {images.length === 0
            ? `Forget ${count(vanished.length, "file")}`
            : `Delete ${count(images.length, "image")}`}
        </Button>
        <Button onClick={props.cancel}>Cancel</Button>
      </div>
    </section>
  );
}

function ConfirmEmpty(props: {
  pending: boolean;
  images: LibraryImage[];
  files: number;
  confirm(): void;
  cancel(): void;
}) {
  const { images } = props;
  const bytes = images.reduce((sum, image) => sum + image.bytes, 0);
  const inWindow = images.filter((image) => image.inWindow).length;
  const used = images.filter((image) => image.usedBy.length > 0 || image.inWindow).length;
  return (
    <section class="od-library-confirm" aria-label="Empty the library">
      <p>
        Every image will be deleted: {count(images.length, "image")}, {formatBytes(bytes)}.
        {used > 0
          ? ` ${count(used, "image")} ${used === 1 ? "is" : "are"} used` +
            (inWindow > 0 ? `, ${inWindow} by the open document` : "") +
            ": designs using them will show missing images until those images are added again."
          : ""}
      </p>
      <div class="od-library-actions">
        <Button variant="danger" disabled={props.pending} onClick={props.confirm}>
          Delete all {count(images.length, "image")}
        </Button>
        <Button onClick={props.cancel}>Cancel</Button>
      </div>
    </section>
  );
}

function ImageRow(props: {
  image: LibraryImage;
  url: string;
  unused: boolean;
  vanished: string[];
}) {
  const { image, unused, vanished } = props;
  const users = image.usedBy.map((path) =>
    vanished.includes(path) ? `${fileName(path)} (missing)` : fileName(path),
  );
  if (image.inWindow) users.unshift("the open document");
  return (
    <li class="od-library-row" data-unused={unused ? "" : undefined}>
      <img
        class="od-library-thumb"
        src={props.url}
        alt=""
        loading="lazy"
        decoding="async"
        width={64}
        height={64}
      />
      <div class="od-library-details">
        <div>
          {image.width}×{image.height} · {formatBytes(image.bytes)} · {formatDate(image.added)}
        </div>
        <div class="od-library-users" title={image.usedBy.join("\n")}>
          {users.length === 0 ? "Used by no known file" : `Used by ${users.join(", ")}`}
        </div>
      </div>
    </li>
  );
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(iso: string): string {
  return iso.slice(0, 10);
}

function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

/** The last segment of a path, `/` or `\` separated: the renderer has no `node:path`. */
function fileName(path: string): string {
  return path.split(/[/\\]/).pop() ?? path;
}
