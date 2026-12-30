import {
  Client,
  InMemoryTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  type Author,
  createDocument,
  createSession,
  type Document,
  type Session,
  serializeDocument,
} from "@opendesign/core";
import { expect } from "bun:test";
import {
  type AppFile,
  type AppService,
  type KnownFile,
  type AssetStore,
  connectionOf,
  createMcpServer,
  createProjectsServer,
  TOOLS,
  type CaptureRequest,
  type CaptureResult,
  createChangeFeed,
  createMemoryAssetStore,
  createMemoryCanvas,
  createMemoryFontService,
  createMemoryHost,
  createTransactions,
  type DocumentHost,
  type CreatedFileResult,
  type FileResult,
  type OpenDocument,
  type OpenDocuments,
  singleDocument,
  type ExportFiles,
  type FontService,
  fileFailure,
  type Transactions,
  type HostFailureReason,
  type MeasureRequest,
  type MeasureResult,
  type PrintRequest,
  type PrintResult,
  type Renderer,
  type AccessibilityRequest,
  type AccessibilityResult,
  type RunningMcpServer,
  startMcpServer,
  type ToolError,
  type ToolServices,
} from "../src/index.ts";
import { connectAgent, type ProfileName, PROFILES, type ToolResult } from "../src/testing.ts";

/** A clock the test moves by hand. Starts far from 0 so merges only happen when a test wants them. */
export function manualClock() {
  let now = 1_000_000;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

/**
 * A session on an empty document, its memory host, and a clock that moves 1 s per command. `canvas`
 * is the renderer's state the host shows: a test sets the selection there and reads the marks.
 * `feed` holds the changes the host made, for `wait_for_changes`.
 */
export function memoryFixture(
  document: Document = createDocument(),
  expiry: Parameters<typeof createMemoryHost>[4] = {},
) {
  const session = createSession({ document, sessionSuffix: "m" });
  let now = 1_000_000;
  const canvas = createMemoryCanvas();
  const feed = createChangeFeed({ id: "memory" });
  // 1 s apart: no two commands share a history entry unless a test controls the clock.
  const host = createMemoryHost(session, () => (now += 1000), canvas, feed, expiry);
  return { session, host, canvas, feed };
}

export type { ToolResult };

export type Connection = {
  client: Client;
  server: RunningMcpServer;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
};

/**
 * Starts the real HTTP server on a free port with `host` as the only open document (or the
 * `OpenDocuments` given), and connects the SDK's client to it.
 * `era: "modern"` negotiates the 2026-07-28 revision, whose requests carry the client's name;
 * `"legacy"` connects as a 2025-era client, whose requests do not.
 */
export async function connect(
  host: DocumentHost | OpenDocuments,
  {
    name = "test-agent",
    era = "modern",
    assets,
    images,
    renderer,
    app,
    fonts,
    transactions,
    files,
  }: {
    name?: string;
    era?: "modern" | "legacy";
    assets?: AssetStore;
    images?: Pick<AssetStore, "has">;
    renderer?: Renderer;
    app?: AppService;
    fonts?: FontService;
    transactions?: Transactions;
    files?: ExportFiles;
  } = {},
): Promise<Connection> {
  const services = {
    documents: "list" in host ? host : singleDocument(host),
    ...(assets === undefined ? {} : { assets }),
    ...(images === undefined ? {} : { images }),
    ...(renderer === undefined ? {} : { renderer }),
    ...(app === undefined ? {} : { app }),
    ...(fonts === undefined ? {} : { fonts }),
    ...(transactions === undefined ? {} : { transactions }),
    ...(files === undefined ? {} : { files }),
  };
  const started = await startMcpServer({ services, port: 0 });
  if (!started.ok) throw new Error(started.message);
  const client = await connectClient(started.url, name, era);
  return {
    client,
    server: started,
    async call(tool, args = {}) {
      return (await client.callTool({ name: tool, arguments: args })) as ToolResult;
    },
    async close() {
      await client.close();
      await started.close();
    },
  };
}

export async function connectClient(
  url: string,
  name: string,
  era: "modern" | "legacy" = "modern",
): Promise<Client> {
  if (era === "modern") return (await connectAgent(url, name)).client;
  const client = new Client({ name, version: "1.0.0" }, {});
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

/** The structured output of a successful call. Fails the test on an error result. */
export function output<T = Record<string, unknown>>(result: ToolResult): T {
  if (result.isError) throw new Error(`Unexpected tool error: ${JSON.stringify(result.content)}`);
  expect(result.structuredContent).toBeDefined();
  // The same JSON as text, for clients that do not read structured content.
  expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual(result.structuredContent);
  return result.structuredContent as T;
}

/** The error of a failed call past the schema check. Fails the test on a success. */
export function toolError(result: ToolResult): ToolError {
  expect(result.isError).toBe(true);
  const error = (result.structuredContent as { error?: ToolError } | undefined)?.error;
  if (error === undefined) throw new Error(`No structured error: ${JSON.stringify(result)}`);
  expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual({ error });
  return error;
}

/** Checks that the SDK's schema refused the arguments: an error with no structured content. */
export function expectSchemaRefusal(result: ToolResult): void {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content[0]?.text).toContain("Input validation error");
}

export function canonical(session: Session): string {
  return serializeDocument(session.document);
}

/**
 * A host that records the author of every `execute` (by command name) and `undoAuthor` (as
 * `undoAuthor`), around another host.
 */
export function recordingHost(inner: DocumentHost) {
  const authors: { name: string; author: Author }[] = [];
  const host: DocumentHost = {
    execute(name, input, author, options) {
      authors.push({ name, author: structuredClone(author) });
      return inner.execute(name, input, author, options);
    },
    undoAuthor(author, to) {
      authors.push({ name: "undoAuthor", author: structuredClone(author) });
      return inner.undoAuthor(author, to);
    },
    undoComment: (author, id) => inner.undoComment(author, id),
    checkpoint: (author, name) => inner.checkpoint(author, name),
    checkpoints: (author) => inner.checkpoints(author),
    read: (options) => inner.read(options),
    tree: (nodeId, depth) => inner.tree(nodeId, depth),
    describe: (ids, compact) => inner.describe(ids, compact),
    holds: (ids) => inner.holds(ids),
    current: () => inner.current(),
    selection: () => inner.selection(),
    setWorking: (agent, nodeIds) => inner.setWorking(agent, nodeIds),
    claimComment: (agent, id) => inner.claimComment(agent, id),
    releaseComment: (agent, id) => inner.releaseComment(agent, id),
    claims: () => inner.claims(),
    waitForChanges: (request) => inner.waitForChanges(request),
    applyBlock: (author, base, patches, options) =>
      inner.applyBlock(author, base, patches, options),
    agentActive: (author) => inner.agentActive(author),
  };
  return { host, authors };
}

export function failingHost(reason: HostFailureReason): DocumentHost {
  return createMemoryHost(reason, () => 0);
}

/** A PNG signature and IHDR chunk header: enough bytes for a fake capture to be recognizable. */
export const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

export const FAKE_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]);

/**
 * A renderer that renders nothing: it records each request and answers with `answer(request)`,
 * by default a `FAKE_PNG` of 390×844 times the scale asked (nothing fitted or clipped), each measurement with `measure`, by
 * default no element for any node, and each accessibility tree with `accessibility`, by default
 * an empty one, and each PDF with `print`, by default `FAKE_PDF` with a page of 390×844 for each node.
 */
export function fakeRenderer(
  answer: (request: CaptureRequest) => CaptureResult = (request) => ({
    ok: true,
    bytes: FAKE_PNG,
    type: `image/${request.format ?? "png"}`,
    width: 390 * request.scale,
    height: 844 * request.scale,
    scale: request.scale,
  }),
  measure: (request: MeasureRequest) => MeasureResult = (request) => ({
    ok: true,
    elements: request.nodeIds.map(() => null),
  }),
  accessibility: (request: AccessibilityRequest) => AccessibilityResult = () => ({
    ok: true,
    rendered: true,
    nodes: [],
  }),
  print: (request: PrintRequest) => PrintResult = (request) => ({
    ok: true,
    bytes: FAKE_PDF,
    pages: request.sheets.map(() => ({ width: 390, height: 844 })),
  }),
) {
  const prints: PrintRequest[] = [];
  const requests: CaptureRequest[] = [];
  const measures: MeasureRequest[] = [];
  const trees: AccessibilityRequest[] = [];
  const renderer: Renderer = {
    async capture(request) {
      requests.push(structuredClone(request));
      return answer(request);
    },
    async measure(request) {
      measures.push(structuredClone(request));
      return measure(request);
    },
    async accessibility(request) {
      trees.push(structuredClone(request));
      return accessibility(request);
    },
    async print(request) {
      prints.push(structuredClone(request));
      return print(request);
    },
  };
  return { renderer, requests, measures, trees, prints };
}

/**
 * Open documents for the tools, in tab order: each a host and its file. `state.active` is the index
 * of the tab shown, `null` for Home; `state.open` may change while a test runs.
 */
export function openDocuments(files: readonly { host: DocumentHost; file: AppFile }[]) {
  const all: OpenDocument[] = files.map(({ host, file }) => ({
    path: file.path,
    host,
    file: async () => structuredClone(file),
  }));
  const state: { active: number | null; open: OpenDocument[] } = { active: 0, open: all };
  const documents: OpenDocuments = {
    list: () => state.open,
    active: () => (state.active === null ? null : (state.open[state.active] ?? null)),
    resolvePath: async (path) => path.replace("/link/", "/work/"),
  };
  return { documents, state, all };
}

/**
 * An app service: it records each call and answers `open`, `create` and `createNew` (its projects
 * folder is `/projects`) with `answer`, by default a success at the path asked. The page of a file
 * created is `page-1`.
 */
export function fakeApp(
  answer: (call: "open" | "create", path: string) => FileResult = (_call, path) => ({
    ok: true,
    path,
  }),
  known: readonly KnownFile[] = [],
) {
  const created = (path: string): CreatedFileResult => {
    const result = answer("create", path);
    return result.ok ? { ...result, pageId: "page-1" } : result;
  };
  const calls: { call: "open" | "create" | "createNew" | "files"; path?: string; name?: string }[] =
    [];
  const app: AppService = {
    version: "1.2.3",
    async open(path) {
      calls.push({ call: "open", path });
      return answer("open", path);
    },
    async create(path) {
      calls.push({ call: "create", path });
      return created(path);
    },
    async createNew(name) {
      calls.push({ call: "createNew", ...(name === undefined ? {} : { name }) });
      return created(`/projects/${name ?? "Untitled"}.opendesign`);
    },
    async files() {
      calls.push({ call: "files" });
      return structuredClone(known);
    },
  };
  return { app, calls };
}

/** Every service, as the app gives them: what a client is served then is `FULL_CONNECTION`'s. */
export const everyService = () => ({
  assets: createMemoryAssetStore().store,
  renderer: fakeRenderer().renderer,
  app: fakeApp().app,
  fonts: createMemoryFontService([]),
  transactions: createTransactions(),
  files: fakeFiles().files,
});

/** The SDK's client, connected to a server that is given what the host of `name` gives its own. */
export async function connectProfile(name: ProfileName) {
  const { connection } = PROFILES[name];
  const { session, host } = memoryFixture();
  const { assets, renderer, app, fonts, transactions, files } = everyService();
  const has = (need: Parameters<typeof connection.services.has>[0]) =>
    connection.services.has(need);
  const services: ToolServices = {
    documents: singleDocument(
      host,
      connection.references ? `opendesign://0123456789abcdef/1` : null,
    ),
    images: assets,
    ...(has("assets") ? { assets } : {}),
    ...(has("renderer") ? { renderer } : {}),
    ...(has("app") ? { app } : {}),
    ...(has("fonts") ? { fonts } : {}),
    ...(has("transactions") ? { transactions } : {}),
    ...(has("files") ? { files } : {}),
    ...(connection.references ? { references: { check: () => undefined } } : {}),
  };
  const { caller: id, notes, place } = connection;
  let server: ReturnType<typeof createMcpServer>;
  let within: Record<string, string> = {};
  if (place?.kind === "server" && id !== undefined) {
    // Its one project, which every call is for unless it says another.
    const [project] = place.projects;
    if (project === undefined) throw new Error("No project.");
    const { writes } = project;
    within = { file: `opendesign://${project.id}/1`, project: project.id };
    server = createProjectsServer(
      {
        serves: connection.services,
        list: () => place.projects,
        idOf: () => project.id,
        reach: async () => ({
          services,
          caller: { id, writes, allowed: () => true },
          onCall: () => ({ reached() {}, ended() {} }),
        }),
        designs: async () => [],
        heard: () => () => ({ reached() {}, ended() {} }),
      },
      { id, allowed: () => true, notes: () => notes ?? "" },
    );
  } else {
    expect(connectionOf(services, undefined, { place, notes })).toEqual({
      ...connection,
      caller: undefined,
      notes,
    });
    server = createMcpServer(services, place === undefined ? {} : { place });
  }
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  const { tools } = await client.listTools();
  return {
    client,
    session,
    tools: tools as ListedTool[],
    call: async (tool: string, args: Record<string, unknown> = {}) => {
      const { namedBy } = TOOLS.find(({ name: each }) => each === tool) ?? {};
      const own = namedBy === undefined ? undefined : within[namedBy];
      const said = own === undefined ? args : { [namedBy as string]: own, ...args };
      return (await client.callTool({ name: tool, arguments: said })) as ToolResult;
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

const refuse = (path: string) => fileFailure("already-exists", `\`${path}\` already exists.`);

/** A disk that is a map. `taken` are the paths something is at already. */
export function fakeFiles(taken: readonly string[] = []) {
  const written = new Map<string, Uint8Array>(taken.map((path) => [path, new Uint8Array()]));
  const files: ExportFiles = {
    place: async (path, overwrite) =>
      written.has(path) && !overwrite
        ? refuse(path)
        : { ok: true, path: path.replace("/link/", "/work/") },
    async write(path, bytes, overwrite) {
      if (written.has(path) && !overwrite) return refuse(path);
      written.set(path, bytes);
      return { ok: true };
    },
  };
  return { files, written };
}

export { encodePng } from "../src/testing/png.ts";

/**
 * What every agent reads of the tools at every session (#204): the descriptions and the parameters'
 * texts, all together. Past it, shorten a text or move a detail to a topic of the guide; raise it
 * only in a PR that says what the new text is worth to an agent that does not use the tool.
 */
export const TEXT_BUDGET = 25_650;

export type ListedTool = { name: string; description?: string | undefined; inputSchema: unknown };

/** Every `description` inside a JSON schema. A property named `description` is a schema, not one. */
function parameterTexts(schema: unknown): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    key === "description" && typeof value === "string" ? [value] : parameterTexts(value),
  );
}

export const textsOf = (tool: ListedTool) => [
  tool.description ?? "",
  ...parameterTexts(tool.inputSchema),
];

export const sizeOf = (tools: readonly ListedTool[]) =>
  tools.flatMap(textsOf).reduce((total, text) => total + text.length, 0);

/** The topics a tool's texts send to, in the form `see` writes. */
export const pointersOf = (tool: ListedTool) =>
  textsOf(tool).flatMap((text) =>
    [...text.matchAll(/get_guide `([^`]*)`/g)].map((match) => match[1] as string),
  );
