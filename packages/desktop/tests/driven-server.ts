// The app's server as the smoke test and the measurements start it: the real one (`app-main.ts`),
// which also answers what they ask of its inside, over the channel the app talks to it on. Bundled
// as `dist/driven-server.mjs`.

import { type Author, type CommandName, WORKING_MARK_TTL_MS } from "@opendesign/core";
import { type OutstandingRequest, requestReached } from "@opendesign/mcp/testing";
import { type AppHost, type ChannelPort, parentPort, runAppProcess } from "@opendesign/server";

type Answers = ReturnType<typeof answers>;
/** What may be asked, and what it is given. */
export type Inside = {
  [K in keyof Answers]: (
    ...args: Parameters<Answers[K]>
  ) => Promise<Awaited<ReturnType<Answers[K]>>>;
};
/** A message of the tests' own, among those of the app. */
export type InsideRequest = { type: "inside"; id: number; what: keyof Inside; args: unknown[] };
export type InsideAnswer = { type: "inside-answer"; id: number } & (
  | { value: unknown }
  | { error: string }
);

/** The time of the server, when a test sets it. */
let time: number | null = null;
let markMs: number | null = null;
const setTimer = globalThis.setTimeout;
globalThis.setTimeout = ((run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
  setTimer(run, ms === WORKING_MARK_TTL_MS ? (markMs ?? ms) : ms, ...args)) as typeof setTimeout;

function answers(host: AppHost) {
  const { service } = host.workspace;
  const at = (path: string) => {
    const document = service.at(path);
    if (document === undefined) throw new Error(`${path} is not open on the server.`);
    return document;
  };
  return {
    read: (path: string) => at(path).host.read(),
    selection: (path: string) => at(path).host.selection(),
    execute: (path: string, name: CommandName, input: unknown, author: Author) =>
      at(path).host.execute(name, input, author),
    human: (path: string, name: CommandName, input: unknown) => at(path).human.execute(name, input),
    undo: (path: string) => at(path).human.undo(),
    redo: (path: string) => at(path).human.redo(),
    save: (path: string) => at(path).save(),
    revision: (path: string) => at(path).revision,
    requestReached: (path: string, request: OutstandingRequest) =>
      requestReached(at(path).host, request),
    setTime: (ms: number | null) => void (time = ms),
    /** How long the marks of who works, and the claims, last from now on: as usual for `null`. */
    shortenMarks: (ms: number | null) => void (markMs = ms),
    addImage: (bytes: Uint8Array) => host.library.add(bytes),
    readImage: (hash: string) => host.library.read(hash),
    images: () => [...host.library.entries().keys()],
    /** Waits for what is written beside the designs: the library's index, who uses its images. */
    settled: async () => void (await Promise.all([host.library.settled(), host.usage.settled()])),
    usedBy: (path: string) => host.usage.files().get(path) ?? null,
    projects: () => host.projects.list({ thumbnails: false }),
    projectsFolder: () => host.projects.folder(),
    setProjectsFolder: (path: string) => host.projects.setFolder(path),
    async renders() {
      await host.thumbnails.settled();
      return host.thumbnails.renders;
    },
    font: (family: string) => host.fonts.find(family) ?? null,
    heap: () => process.memoryUsage().heapUsed,
    fontsSettled: () => host.fonts.settled(),
  };
}

const port = parentPort();
if (port === null) throw new Error("This is started by the tests' Electron.");
let host: AppHost | null = null;
/** The rest is the app's. */
const own: ChannelPort = {
  postMessage: port.postMessage,
  onMessage: (listener) =>
    port.onMessage((message) => {
      if ((message as { type?: unknown }).type === "inside") void answer(message as InsideRequest);
      else listener(message);
    }),
};

const post = (message: InsideAnswer) => port.postMessage(message);

async function answer({ id, what, args }: InsideRequest): Promise<void> {
  try {
    if (host === null) throw new Error("The server did not start.");
    const run = answers(host)[what] as (...given: unknown[]) => unknown;
    post({ type: "inside-answer", id, value: await run(...args) });
  } catch (error) {
    post({
      type: "inside-answer",
      id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

runAppProcess(own, {
  tests: { clock: () => time ?? Date.now() },
  started: (started) => (host = started),
  exit: () => process.exit(),
});
