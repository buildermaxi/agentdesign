import {
  checkProjectName,
  DESIGN_EXTENSION,
  isExportFormat,
  isExportScale,
  MAX_EXPORT_NODES,
  type ResolvedImage,
} from "@opendesign/core";
import {
  addImages,
  type AssetStore,
  type ExportDiagnostic,
  type ExportServices,
  exportToFile,
} from "@opendesign/mcp";
import { basename, dirname, join, parse } from "node:path";
import type { AssetUsage } from "./asset-usage.ts";
import { createFileAtomic, type CreateResult, type WriteResult } from "./atomic-write.ts";
import { bundleTarget, exportBundle, openBundle } from "./bundle.ts";
import type { ServedDocument } from "./document.ts";
import { withDesignLock } from "./file-lock.ts";
import type { ServedFolder } from "./folder.ts";
import type { ActionFailure, ActionHandlers, Done, HostDocument } from "./host-protocol.ts";
import type { ImageLibrary } from "./image-library.ts";
import { moveFile } from "./move-file.ts";
import { awayMessage, type Workspace } from "./workspace.ts";

/**
 * What a person does with the file of a document, from the menus of a window (#168, #71): the
 * document stays open meanwhile, for them and for the agents. A failure's `message` is the end of a
 * sentence that says what could not be done.
 */
export type DocumentActionsOptions = {
  workspace: Workspace;
  folder: ServedFolder;
  library: ImageLibrary;
  usage: AssetUsage;
  images: AssetStore;
  /** What writes nodes as images and PDFs. */
  exporting: ExportServices;
  /** Writes over what is there, and records the images it uses. */
  writeFile(path: string, text: string): Promise<WriteResult>;
  /**
   * True for the server of an app's window: what its person opened stays open until they leave it,
   * and it then closes for everyone. False for one that nobody's window owns: leaving it is only no
   * longer viewing it.
   */
  owned: boolean;
  /** The person opened the document. */
  onOpened?(document: ServedDocument): void;
  /** Its file is elsewhere. */
  onMoved?(document: ServedDocument, from: string): Promise<void>;
  /** Before a new file is created in the folder of new files. */
  prepareFolder?(): Promise<void>;
};

type DocumentAction =
  | "open"
  | "new"
  | "leave"
  | "save"
  | "rename"
  | "move"
  | "copy"
  | "export"
  | "export-nodes"
  | "extract"
  | "add-image"
  | "add-images";

const failed = (message: string, reason = "failed"): ActionFailure => ({
  ok: false,
  reason,
  message,
});
/** What is answered for a file that is there, and was not to be replaced. */
const isTaken = (outcome: object) => "reason" in outcome && outcome.reason === "already-exists";
/** The most files of one name side by side: `Home.png`, `Home 2.png`… */
const MAX_SAME_NAME = 1000;

/** What a person is told of a PDF that lacks some of what the canvas shows. */
function noticeOf(diagnostics: readonly ExportDiagnostic[]): string | null {
  const nodes = new Set(diagnostics.flatMap((d) => (d.reason === "not-in-pdf" ? d.nodeIds : [])));
  if (nodes.size === 0) return null;
  const layers = nodes.size === 1 ? "1 layer" : `${nodes.size} layers`;
  return (
    `Exported, but a PDF cannot hold the background blur or the blend mode of ${layers}: ` +
    "export an image to keep it."
  );
}

const CLOSED = failed("it is closed.", "closed");
const describe = ({ documentId: id, path }: ServedDocument): HostDocument => ({ id, path });

export function createDocumentActions(
  options: DocumentActionsOptions,
): Required<Pick<ActionHandlers, DocumentAction>> {
  const { workspace, folder, library, usage, images, owned, onOpened, onMoved } = options;
  const { service } = workspace;

  function opened(document: ServedDocument): { ok: true; document: HostDocument } {
    if (owned) service.open(document);
    onOpened?.(document);
    return { ok: true, document: describe(document) };
  }

  /** Creates a file, never over another, its images recorded under the path it is opened by. */
  const createRecorded = (path: string, text: string): Promise<CreateResult> =>
    usage.writeDesign(path, text, () => createFileAtomic(path, text));

  /** Why nothing may be put at `target`, `own` being the document whose file goes there. */
  function inTheWay(target: string, own: ServedDocument | null): string | null {
    if (workspace.isAway(target)) return awayMessage(target);
    const taker = service.taker(target);
    if (taker === undefined || taker.document === own || taker.how === "former") return null;
    return taker.how === "here"
      ? `${basename(target)} is open in a tab.`
      : `it needs a folder where ${basename(taker.document.path)}, open in a tab, is saved.`;
  }

  async function relocate(
    id: string,
    to: (from: string) => Promise<{ path: string; replace: boolean }>,
  ): Promise<Done> {
    const done = await workspace.exclusive(async (): Promise<Done> => {
      const document = service.find(id);
      if (document === undefined) return CLOSED;
      const from = document.path;
      const asked = await to(from);
      const target = await folder.resolve(asked.path);
      if (!target.ok) return target;
      const { path } = target;
      if (path === from) return { ok: true };
      const refused = inTheWay(path, document);
      if (refused !== null) return failed(refused);
      let moving = false;
      const moved = await document.move(path, async () => {
        moving = true;
        const outcome = await moveFile(from, path, { replace: asked.replace });
        if (outcome.ok) return outcome;
        const taken = outcome.reason === "taken";
        return {
          ok: false,
          message: taken ? `${basename(path)} already exists.` : outcome.message,
        };
      });
      if (!moved.ok) {
        const why = moving ? moved.message : `its last changes are not on disk (${moved.message}).`;
        return failed(why);
      }
      await onMoved?.(document, from);
      return { ok: true };
    });
    return done;
  }

  return {
    async open({ path }) {
      const found = await workspace.documentFor(path);
      if (!found.ok) return found;
      const { document } = found;
      // A page asks for its text next: it is made while that page loads.
      setImmediate(() => void document.snapshot());
      return opened(document);
    },
    async new() {
      await options.prepareFolder?.();
      const created = await workspace.newDocument();
      return created.ok ? opened(created.document) : created;
    },
    async leave({ document: id, discard }) {
      const document = service.find(id);
      if (document === undefined || !owned) return { ok: true };
      if (await service.close(document)) return { ok: true };
      const { change } = document;
      if (discard === change && (await service.close(document, { discard: true }))) {
        return { ok: true };
      }
      const why = document.state().saveError ?? "it could not be saved.";
      return { ...failed(why, "unsaved"), change };
    },
    async save({ document: id }) {
      const document = service.find(id);
      if (document === undefined) return CLOSED;
      const saved = await document.save();
      return saved.ok
        ? { ok: true, path: document.path }
        : failed(`the last changes are not on disk (${saved.message}).`, "unsaved");
    },
    async rename({ document, name }) {
      const refused = checkProjectName(name);
      if (refused !== undefined) return failed(refused);
      return relocate(document, async (from) => ({
        path: join(dirname(from), `${name}${DESIGN_EXTENSION}`),
        replace: false,
      }));
    },
    move: ({ document, to, replace }) => relocate(document, async () => ({ path: to, replace })),
    copy: ({ document: id, to, replace }) =>
      // Alone, so that no file opens at the copy's path before it is there.
      workspace.exclusive(async (): Promise<Done> => {
        const document = service.find(id);
        if (document === undefined) return CLOSED;
        const target = await folder.resolve(to);
        if (!target.ok) return target;
        const { path } = target;
        const refused = inTheWay(path, null);
        if (refused !== null) return failed(refused);
        // The text of the document (#237), not its file's, which may lack changes that do not fit
        // on its disk: a copy elsewhere is how the person keeps them.
        const now = await document.snapshot();
        if (now === null) return CLOSED;
        if (replace) {
          // Over the design of another process too, but never in the middle of its save.
          const written = await withDesignLock(path, () => options.writeFile(path, now.text));
          return written.ok ? written : failed(written.message);
        }
        const created = await createRecorded(path, now.text);
        if (created.ok) return { ok: true };
        return failed(created.exists ? `${basename(path)} already exists.` : created.message);
      }),
    async export({ document: id, to }) {
      const document = service.find(id);
      if (document === undefined) return CLOSED;
      // By the name the person gave: whether they agreed to replace it is not for a link to say.
      const chosen = bundleTarget(to);
      const target = await folder.resolve(chosen.path);
      if (!target.ok) return target;
      const now = await document.snapshot();
      if (now === null) return CLOSED;
      // What the bundle holds is on disk too: a change made while the dialog was open is.
      const saved = await document.save();
      if (!saved.ok) return failed(`the last changes are not on disk (${saved.message}).`);
      const outcome = await exportBundle(now.text, library, { ...chosen, path: target.path });
      return outcome.ok
        ? { ok: true, path: outcome.path, missing: outcome.missing }
        : failed(outcome.message);
    },
    async "export-nodes"({ document: id, nodes, to, names, format, scale, mode, replace }) {
      if (!isExportFormat(format) || !isExportScale(scale)) return failed("it is no known format.");
      if (nodes.length === 0 || nodes.length > MAX_EXPORT_NODES) {
        return failed(`from 1 to ${MAX_EXPORT_NODES} nodes are exported at once.`);
      }
      if (names.length > 0 && names.length !== nodes.length) return failed("each node has a name.");
      const now = await service.find(id)?.host.read();
      if (now === undefined) return CLOSED;
      if (!now.ok) return failed(now.message, now.reason);
      // Read once: what is changed while the files are rendered is in none of them.
      const { document } = now;
      const write = (nodeIds: string[], path: string, overwrite: boolean) =>
        exportToFile(
          { document, nodeIds, path, format, scale, mode, overwrite },
          options.exporting,
        );
      if (names.length === 0) {
        const outcome = await write(nodes, to, replace);
        if (!outcome.ok) return failed(outcome.message, outcome.reason);
        return { ok: true, notice: noticeOf(outcome.diagnostics) };
      }
      for (const [done, name] of names.entries()) {
        const { name: stem, ext } = parse(name);
        const node = nodes[done] as string;
        let outcome: Awaited<ReturnType<typeof write>> | undefined;
        for (let n = 1; n <= MAX_SAME_NAME && (outcome === undefined || isTaken(outcome)); n++) {
          const path = join(to, n === 1 ? name : `${stem} ${n}${ext}`);
          // oxlint-disable-next-line no-await-in-loop -- each name once the last is taken
          outcome = await write([node], path, false);
        }
        if (outcome?.ok !== true) {
          const why =
            outcome === undefined || isTaken(outcome)
              ? "every name for it is taken."
              : outcome.message;
          const before = done === 0 ? "" : ` ${done} of ${names.length} were exported before it.`;
          return failed(`“${name}” was not exported: ${why}${before}`, outcome?.reason);
        }
      }
      return { ok: true, notice: null };
    },
    async extract({ bundle, to }) {
      // Before anything is written: nothing is created that could not be opened.
      const full = workspace.full();
      if (full !== undefined) return full;
      let asked: { suggested: string; problem: string } | null = null;
      let given = to;
      const extracted = await openBundle(bundle, {
        library,
        async createFile(target, text) {
          const resolved = await folder.resolve(target);
          if (!resolved.ok) return { ok: false, exists: false, message: resolved.message };
          // Nothing is put where an open document is saved, its file there or not.
          const refused = inTheWay(resolved.path, null);
          if (refused !== null) return { ok: false, exists: true, message: refused };
          return createRecorded(resolved.path, text);
        },
        async chooseDestination(suggested, problem) {
          const place = given;
          given = null;
          if (place === null) asked = { suggested, problem };
          return place;
        },
      });
      if (extracted.ok) return extracted;
      if (asked === null) return failed(extracted.message, extracted.reason);
      // Set by the callback, which the compiler cannot see.
      const { suggested, problem } = asked as { suggested: string; problem: string };
      return { ok: false, reason: "taken", suggested, problem, message: extracted.message };
    },
    async "add-image"({ path }) {
      const added = await images.add(path, { origin: "request" });
      return added.ok
        ? { ok: true, src: added.src, width: added.width, height: added.height }
        : { ok: false, message: added.message };
    },
    async "add-images"({ sources }) {
      // As those of an agent's HTML (#171): same trust, same limits.
      const { replacements, failures } = await addImages(sources, images, "paste");
      return {
        images: sources.map((source): ResolvedImage => {
          const src = replacements.get(source);
          return src === undefined
            ? { ok: false, message: failures.get(source)?.message ?? "It was not added." }
            : { ok: true, src };
        }),
      };
    },
  };
}
