import { type RunningMcpServer, startMcpServer } from "@opendesign/mcp";
import { BUILD_VERSION, SCHEMA_VERSION, SYNC_FEATURES, SYNC_PROTOCOLS } from "@opendesign/core";
import { createAgentActivity } from "./agent-activity.ts";
import { defaultAssetsFolder, defaultFontsFolder } from "./assets-folder.ts";
import { type ChromiumRenderer, createChromiumRenderer } from "./chromium.ts";
import { createDocumentActions } from "./document-actions.ts";
import { createExportFiles } from "./export-files.ts";
import type { ServedDocument } from "./document.ts";
import { openDesigns } from "./designs.ts";
import { serveFolder } from "./folder.ts";
import { handoverActions } from "./handover.ts";
import { createHostRoutes } from "./host-http.ts";
import { createHostLists } from "./host-lists.ts";
import { createImageImport } from "./image-import.ts";
import { readTextFile } from "./files.ts";
import { readPageFiles } from "./page-files.ts";
import { createSyncMount } from "./sync-http.ts";
import { createSyncHub } from "./sync-hub.ts";
import { writeDesignFile } from "./asset-usage.ts";
import type { WorkspaceOptions } from "./workspace.ts";

export type ServeOptions = {
  /** The one folder read and written. It must exist. */
  folder: string;
  /** `0` lets the system pick a free port. Defaults to the app's, 7431. */
  port?: number;
  /** The image library. Defaults to the app's on this machine. */
  assets?: string;
  /** The downloaded fonts, only read. Defaults to the app's on this machine. */
  fonts?: string;
  /** The page browsers open, built (`dist/renderer`). None unless given: only the MCP is served. */
  page?: string;
  /** Tests only: what captures, in place of a Chromium of the server's own. */
  renderer?: ChromiumRenderer;
  /** Tests only: how designs are read and written. */
  files?: Pick<WorkspaceOptions, "readFile" | "writeFile">;
};

export type RunningService = {
  /** The MCP endpoint, on 127.0.0.1. */
  url: string;
  /** Where a browser opens the designs; `null` with no page. */
  pageUrl: string | null;
  /** The folder served, symbolic links resolved. */
  folder: string;
  /** Stops taking calls, waits for the writes running, and ends the browser. Asked twice, once. */
  close(): Promise<void>;
};

/**
 * Serves the designs of a folder to MCP clients on this machine, with no window, and to the views
 * people open on them (`SYNC_PATH`, on the same port), in a browser with `page`.
 */
export async function serve(
  options: ServeOptions,
): Promise<({ ok: true } & RunningService) | { ok: false; message: string }> {
  const served = await serveFolder(options.folder);
  if (!served.ok) return served;
  const { folder } = served;
  const page = options.page === undefined ? null : await readPageFiles(options.page);
  if (page?.ok === false) return page;
  const opened = await openDesigns(folder, {
    version: BUILD_VERSION,
    assets: options.assets ?? defaultAssetsFolder(),
    // The app's own is opened as the app does, whatever its state.
    anyAssets: options.assets === undefined,
    fonts: options.fonts ?? defaultFontsFolder(),
    onWork: () => routes.changed("work"),
    ...options.files,
  });
  if (!opened.ok) return opened;
  const { designs } = opened;
  const { workspace, resources, library, usage } = designs;
  const { documents, transactions, app, service, view } = workspace;
  // A view may do what any program of this machine can through the MCP, on the same port, but for a
  // page in a browser, which only follows (`sync-http.ts`). Others than those are for `serveRemote`.
  const hub = createSyncHub({ service, viewFile: view, features: SYNC_FEATURES });
  const closeStore = async () => {
    hub.stop();
    await designs.close();
  };
  const renderer = options.renderer ?? createChromiumRenderer({ resources });
  const exportFiles = createExportFiles(folder);
  const activity = createAgentActivity({
    documentOf(on) {
      const document =
        typeof on === "string" ? service.at(on) : service.find((on as ServedDocument).documentId);
      if (document === undefined) return undefined;
      return { id: document.documentId, path: document.path, served: document };
    },
    onChange: () => routes.changed("agents"),
    onWork: () => routes.changed("work"),
  });
  const routes = createHostRoutes({
    identity: {
      name: "agentdesign",
      version: BUILD_VERSION,
      protocols: [...SYNC_PROTOCOLS],
      schema: SCHEMA_VERSION,
      environment: service.environmentId,
      kind: "folder",
      folder: folder.root,
    },
    actions: {
      ...createDocumentActions({
        workspace,
        folder,
        library,
        usage,
        images: createImageImport({ library, version: BUILD_VERSION }),
        exporting: { files: exportFiles, renderer, fonts: undefined },
        writeFile: async (path, text) =>
          usage.writeDesign(path, text, () => writeDesignFile(path, text)),
        owned: false,
        async onMoved(document) {
          activity.moved(document.documentId, document.path);
          routes.changed("files");
        },
      }),
      ...handoverActions({
        workspace,
        resources,
        record: (path, text) => usage.record(path, text),
      }),
    },
    addImage: (bytes) => library.add(bytes),
  });
  const lists = createHostLists({
    folder: folder.root,
    designs: workspace.designs,
    designAt: workspace.designAt,
    async readDesign(path) {
      const read = (await folder.stillLeadsTo(path)) ? await readTextFile(path) : null;
      return read?.ok === true ? read.text : null;
    },
    library,
    resources,
    renderer,
  });
  const server = await startMcpServer({
    mount: createSyncMount(hub, {
      resources,
      lists: {
        ...lists,
        agents: async () => ({
          agents: activity.agents(
            service.documents
              .list()
              .map(({ path, workingAgents }) => ({ path, agents: workingAgents })),
          ),
          calls: activity.calls(),
        }),
        work: async () => activity.work(service.documents.list()),
      },
      page: page?.files ?? null,
      host: routes,
    }),
    onCall: activity.observe,
    services: {
      documents,
      transactions,
      app,
      renderer,
      images: resources,
      files: exportFiles,
    },
    place: { kind: "folder", path: folder.root },
    ...(options.port === undefined ? {} : { port: options.port }),
  });
  if (!server.ok) {
    await closeStore();
    return { ok: false, message: server.message };
  }
  let stopping: Promise<void> | null = null;
  return {
    ok: true,
    url: server.url,
    pageUrl: page === null ? null : new URL("/", server.url).href,
    folder: folder.root,
    close: () => (stopping ??= stop(server, closeStore, renderer)),
  };
}

async function stop(
  server: RunningMcpServer,
  closeWorkspace: () => Promise<unknown>,
  renderer: ChromiumRenderer,
): Promise<void> {
  // The writes running first: none is cut short.
  await closeWorkspace();
  await server.close();
  await renderer.close();
}
