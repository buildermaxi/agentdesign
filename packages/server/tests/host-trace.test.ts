// The shared trace of the MCP's hosts (#259) on the document service (#262): the server's own
// workspace on a real folder, with what the window of the app adds to it, a view of each file and
// a save only when asked. The record is the memory host's (`packages/mcp/tests/host-trace.test.ts`).

import type { JsonValue } from "@opendesign/core";
import {
  createMemoryAssetStore,
  type FileResult,
  sha256,
  startMcpServer,
  type CreatedFileResult,
} from "@opendesign/mcp";
import {
  type BundleContents,
  type HostTrace,
  requestReached,
  runHostTrace,
  traceDifferences,
  type TraceHost,
} from "@opendesign/mcp/testing";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createAgentActivity } from "../src/agent-activity.ts";
import type { ServedDocument } from "../src/document.ts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openAssetUsage, USAGE_FILE } from "../src/asset-usage.ts";
import { createFileAtomic } from "../src/atomic-write.ts";
import {
  BUNDLE_DESIGN,
  BUNDLE_LIMITS,
  bundlePathFor,
  bundleTarget,
  exportBundle,
  openBundle,
} from "../src/bundle.ts";
import type { DocumentView } from "../src/document-service.ts";
import { serveFolder } from "../src/folder.ts";
import { openImageLibrary } from "../src/image-library.ts";
import { moveFile } from "../src/move-file.ts";
import { createWorkspace } from "../src/workspace.ts";
import { openZip } from "../src/zip.ts";

const RECORD = join(import.meta.dir, "../../mcp/tests/fixtures/host-trace.json");

const step = (result: { ok: true } | { ok: false; reason: string }) =>
  result.ok ? { ok: true as const } : { ok: false as const, reason: result.reason };

/** What the zip at `path` holds, each image under the hash of its actual bytes. */
async function readBundle(path: string): Promise<BundleContents> {
  const opened = await openZip(path, BUNDLE_LIMITS);
  if (!opened.ok) throw new Error(opened.message);
  const { zip } = opened;
  try {
    const files = await Promise.all(
      zip.entries.map(async (entry) => {
        const read = await zip.read(entry, BUNDLE_LIMITS.maxDesignBytes);
        if (!read.ok) throw new Error(`${entry.name} cannot be read`);
        return { name: entry.name, bytes: read.bytes };
      }),
    );
    const design = files.find(({ name }) => name === BUNDLE_DESIGN);
    const images = files.filter((file) => file !== design);
    for (const { name, bytes } of images) expect(name).toBe(`images/${sha256(bytes)}`);
    return {
      design: new TextDecoder().decode(design?.bytes),
      images: images.map(({ bytes }) => sha256(bytes)).toSorted(),
    };
  } finally {
    await zip.close();
  }
}

/** The service as the trace's host. `root` exists and is empty, `library` is outside it. */
async function serviceHost(
  root: string,
  assets: string,
): Promise<TraceHost & { close(): Promise<void> }> {
  const served = await serveFolder(root);
  if (!served.ok) throw new Error(served.message);
  let now = 0;
  const library = await openImageLibrary(assets);
  const usage = await openAssetUsage(join(assets, USAGE_FILE), {
    libraryEmpty: true,
    lost: (hashes) => library.lost(hashes),
  });
  const workspace = createWorkspace(served.folder, {
    version: "trace",
    usage,
    savesFirst: false,
    clock: () => now,
  });
  const { service, app } = workspace;
  const images = createMemoryAssetStore();
  /** The window: a view of each file it was given, as the app's tabs. */
  const tabs = new Map<string, DocumentView>();
  /** The files whose close was refused once: the next one discards their last changes. */
  const warned = new Set<string>();

  /** The tab of the file, made behind what the window shows if there is none. */
  async function tabOf(path: string): Promise<DocumentView> {
    const there = tabs.get(service.at(path)?.documentId ?? "");
    if (there !== undefined) return there;
    const looked = await workspace.view(path, { focus: false });
    if (!looked.ok) throw new Error(looked.message);
    tabs.set(looked.view.document?.documentId ?? "", looked.view);
    return looked.view;
  }
  async function goTo(path: string): Promise<void> {
    const tab = await tabOf(path);
    for (const other of tabs.values()) if (other !== tab) other.focus(false);
    tab.focus();
  }
  async function behind<R extends FileResult | CreatedFileResult>(result: Promise<R>): Promise<R> {
    const answer = await result;
    if (answer.ok) await tabOf(answer.path);
    return answer;
  }
  function opened(path: string) {
    const document = service.at(path);
    if (document === undefined) throw new Error(`${path} is not open.`);
    return document;
  }

  const server = await startMcpServer({
    services: {
      documents: workspace.documents,
      transactions: workspace.transactions,
      assets: images.store,
      app: {
        version: app.version,
        open: (path) => behind(app.open(path)),
        create: (path) => behind(app.create(path)),
        createNew: (name) => behind(app.createNew(name)),
        files: () => app.files(),
      },
    },
    port: 0,
    // As every real host: what is told of a call must change nothing of what it does.
    onCall: createAgentActivity({
      documentOf(on) {
        const document =
          typeof on === "string" ? service.at(on) : service.find((on as ServedDocument).documentId);
        return document && { id: document.documentId, path: document.path, served: document };
      },
      onChange: () => undefined,
    }).observe,
  });
  if (!server.ok) throw new Error(server.message);

  return {
    url: server.url,
    folder: join(root, "work"),
    projectsFolder: root,
    async setTime(ms) {
      now = ms;
    },
    async text(path) {
      const started = await opened(path).follow({ changed() {}, ended() {} });
      started?.stop();
      return started?.text ?? "";
    },
    save: async (path) => (await opened(path).save()).ok,
    requestReached: (path, request) => requestReached(opened(path).host, request),
    human: {
      goTo,
      run: (path, command, input) => opened(path).human.execute(command, input),
      undo: async (path) => step(await opened(path).human.undo()),
      redo: async (path) => step(await opened(path).human.redo()),
      async rename(path, name) {
        const document = opened(path);
        const to = join(dirname(path), `${name}.opendesign`);
        const moved = await document.move(to, () => moveFile(path, to));
        if (!moved.ok) throw new Error(moved.message);
      },
      async close(path) {
        const closed = await service.close(opened(path), { discard: warned.has(path) });
        if (!closed) warned.add(path);
        return closed;
      },
      async exportBundle(path) {
        const document = opened(path);
        expect((await document.save()).ok).toBe(true);
        const design = await fs.readFile(path, "utf8");
        // `add_image` is the app's: what it added here goes to the library as the app puts it.
        for (const bytes of images.images.values()) {
          // oxlint-disable-next-line no-await-in-loop -- one image after the other
          await library.add(bytes);
        }
        const exported = await exportBundle(design, library, bundleTarget(bundlePathFor(path)));
        if (!exported.ok) throw new Error(exported.message);
        return exported.path;
      },
      async openBundle(path) {
        const opening = await openBundle(path, {
          library,
          createFile: createFileAtomic,
          chooseDestination: async () => null,
        });
        if (!opening.ok) throw new Error(opening.message);
        await goTo(opening.path);
        return opening.path;
      },
    },
    readBundle,
    disk: {
      read: (path) => fs.readFile(path, "utf8").catch(() => null),
      write: (path, text) => fs.writeFile(path, text),
      async copy(from, to) {
        await fs.mkdir(dirname(to), { recursive: true });
        await fs.copyFile(from, to);
      },
    },
    async close() {
      await workspace.close();
      await server.close();
      await Promise.all([usage.settled(), library.settled()]);
    },
  };
}

test("the shared trace gives the memory host's record", async () => {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-trace-")));
  const assets = await fs.mkdtemp(join(tmpdir(), "opendesign-trace-assets-"));
  const host = await serviceHost(root, assets);
  try {
    const recorded = (await Bun.file(RECORD).json()) as HostTrace;
    const trace = await runHostTrace(host);
    expect(traceDifferences(recorded, trace)).toEqual([]);
    expect(trace as unknown as JsonValue).toEqual(recorded as unknown as JsonValue);
  } finally {
    await host.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(assets, { recursive: true, force: true });
  }
}, 60_000);
