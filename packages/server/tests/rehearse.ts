// `bun run rehearse <design> [--assets <folder>] [--fonts <folder>]`: takes a copy of a design from the
// app's server to `agentdesign serve`, in a process of its own, and back (#268), checking at each step
// what a design could lose. The design, the app's image library and its fonts are only read.

import {
  assetHash,
  type Document,
  getPages,
  listAssetReferences,
  openDocument,
} from "@opendesign/core";
import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type NativeSide, startAppHost } from "../src/app-host.ts";
import { defaultAssetsFolder, defaultFontsFolder } from "../src/assets-folder.ts";
import { createHostClient, type HostClient } from "../src/host-client.ts";
import type { HandoverManifest } from "../src/host-protocol.ts";
import { serve } from "../src/serve.ts";

export type Rehearsal = {
  design: string;
  assets: string;
  fonts: string;
  /** Tells of a step that went as it must. */
  passed(step: string): void;
};

/** Throws at the first thing that is not as it must be. The folder it works in is then kept. */
export async function rehearse({ design, assets, fonts, passed }: Rehearsal): Promise<void> {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-rehearsal-")));
  const at = (name: string) => join(base, name);
  const path = join(at("designs"), basename(design));
  const before = await copied({ design, assets, fonts }, { path, base });

  const app = await startAppHost(
    {
      version: "0.1.0",
      port: 0,
      assets: at("assets"),
      fonts: at("fonts"),
      thumbnails: at("thumbnails"),
      record: at("projects.json"),
      folder: at("designs"),
    },
    NO_WINDOW,
  );
  const here = createHostClient(app.origin);
  const other = await startServe(at("designs"), at("assets"), at("fonts"));
  const agents: Agent[] = [];
  const agentOf = async (client: HostClient) => {
    const agent = await connectAgent(`${client.address}/mcp`, "rehearsal");
    agents.push(agent);
    return agent;
  };
  let done = false;
  try {
    const [mine, theirs] = [await agentOf(here), await agentOf(other.client)];
    must(await here.act("open", { path }), "the app does not open the copy");
    await works(mine, "create_page", { name: "Rehearsal: in the app", file: path });
    const staged = await works(mine, "begin_transaction", { file: path });
    const { transactionId } = staged as { transactionId: string };
    await works(mine, "create_page", { name: "Never committed", file: path, transactionId });

    const manifest = await release(here, path, "the app");
    await refused(mine, "commit_transaction", { transactionId });
    await refused(mine, "create_page", { name: "Late", file: path });
    passed("the app let go of it: saved, its open transaction ended, written no more");
    passed(
      `what it shows: ${count(manifest.images, "image")}, ${count(manifest.fonts, "font file")}`,
    );

    // What a program that ignores the servers would do in between.
    const text = await fs.readFile(path, "utf8");
    await fs.appendFile(path, "\n");
    const late = await other.client.act("take", { manifest });
    if (late?.ok !== false) throw new Error("A file changed in between was taken.");
    if ((await fs.readFile(manifest.copy, "utf8")) !== text) throw new Error("The copy differs.");
    await fs.writeFile(path, text);
    passed("changed in between, it is not taken, and both versions are there");

    must(await other.client.act("take", { manifest }), "agentdesign serve does not take it");
    await works(theirs, "create_page", { name: "Rehearsal: elsewhere", file: path });
    await refused(mine, "open_file", { path });
    passed("agentdesign serve took it: an agent writes it there, and there alone");

    const back = await release(other.client, path, "agentdesign serve");
    same(back.images, manifest.images, "the images");
    same(back.fonts, manifest.fonts, "the fonts");
    must(await here.act("take", { manifest: back }), "the app does not take it back");
    await refused(theirs, "create_page", { name: "Late", file: path });
    must(await here.act("open", { path }), "the app does not open it again");
    await works(mine, "create_page", { name: "Rehearsal: home again", file: path });
    passed("the app has it back, with the same images and fonts, and writes it again");

    const ended = await app.quit([]);
    if (!ended.ok) throw new Error(`The app could not save it: ${JSON.stringify(ended.unsaved)}`);
    const after = opened(await fs.readFile(path, "utf8"));
    const names = getPages(after)
      .slice(getPages(before).length)
      .map((id) => after.pages[id]?.name);
    const expected = ["in the app", "elsewhere", "home again"].map((name) => `Rehearsal: ${name}`);
    same(names, expected, "the pages made on the way");
    same(after.nodes, before.nodes, "its elements");
    passed(
      "every change is in the file, once and in order, and the rest of the design is the same",
    );
    done = true;
  } finally {
    await Promise.all(agents.map((agent) => agent.close()));
    await other.stop();
    if (!done) await app.quit([]);
    if (done) await fs.rm(base, { recursive: true, force: true });
    else console.error(`Everything is kept in ${base}.`);
  }
}

const count = ({ length }: readonly unknown[], what: string) =>
  `${length} ${what}${length === 1 ? "" : "s"}`;

/** The design, its images and the fonts, in a folder of their own. */
async function copied(
  from: { design: string; assets: string; fonts: string },
  to: { path: string; base: string },
): Promise<Document> {
  const text = await fs.readFile(from.design, "utf8");
  const document = opened(text);
  const [assets, fonts] = [join(to.base, "assets"), join(to.base, "fonts")];
  await fs.mkdir(join(to.base, "designs"));
  await fs.mkdir(assets);
  await fs.writeFile(to.path, text);
  const hashes = new Set(listAssetReferences(document).flatMap((src) => assetHash(src) ?? []));
  await Promise.all([...hashes].map((hash) => copyOf(join(from.assets, hash), join(assets, hash))));
  await copyOf(from.fonts, fonts);
  return document;
}

/** What is there of it: an image or fonts that are missing stay so. */
async function copyOf(given: string, into: string): Promise<void> {
  try {
    await fs.cp(given, into, { recursive: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function opened(text: string): Document {
  const read = openDocument(text);
  if (!read.ok) throw new Error(read.message);
  return read.document;
}

async function release(from: HostClient, path: string, who: string): Promise<HandoverManifest> {
  const released = await from.act("release", { path });
  if (released?.ok !== true) throw new Error(`${who} does not let go of it: ${released?.message}`);
  return released.manifest;
}

function must(answer: { ok: boolean; message?: string } | null, what: string): void {
  if (answer?.ok !== true) throw new Error(`${what}: ${answer?.message ?? "no such action"}`);
}
function same(got: unknown, expected: unknown, what: string): void {
  if (!Bun.deepEquals(got, expected)) throw new Error(`${what} are not the same.`);
}

async function works(agent: Agent, tool: string, args: Record<string, unknown>): Promise<unknown> {
  const { isError, structuredContent } = await agent.call(tool, args);
  if (isError === true) throw new Error(`${tool} failed: ${JSON.stringify(structuredContent)}`);
  return structuredContent;
}
async function refused(agent: Agent, tool: string, args: Record<string, unknown>): Promise<void> {
  const { isError } = await agent.call(tool, args);
  if (isError !== true) throw new Error(`${tool} went through on the server that let go of it.`);
}

/** The server of `agentdesign serve`, in a process of its own: this file with `--serve`. */
async function startServe(folder: string, assets: string, fonts: string) {
  const args = [folder, "--serve", "--assets", assets, "--fonts", fonts];
  const child = Bun.spawn([process.execPath, import.meta.path, ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  let said = "";
  for await (const chunk of child.stdout) {
    said += new TextDecoder().decode(chunk);
    if (said.includes("\n")) break;
  }
  const url = /(http:\S+)\n/.exec(said)?.[1];
  if (url === undefined) throw new Error(`agentdesign serve did not start: ${said}`);
  return {
    client: createHostClient(new URL(url).origin),
    async stop(): Promise<void> {
      child.kill("SIGTERM");
      await child.exited;
    },
  };
}

async function serveUntilStopped(folder: string, assets: string, fonts: string): Promise<void> {
  const renderer = { ...NO_WINDOW.renderer, close: async () => undefined };
  const service = await serve({ folder, port: 0, assets, fonts, renderer });
  if (!service.ok) throw new Error(service.message);
  process.on("SIGTERM", () => void service.close().then(() => process.exit()));
  console.log(service.url);
}

/** Nothing here is drawn, nor asked of a person. */
const NO_WINDOW: NativeSide = {
  renderer: {
    capture: async () => ({ ok: false, reason: "render-failed", message: "No window." }),
    measure: async () => ({ ok: false, reason: "render-failed", message: "No window." }),
    accessibility: async () => ({ ok: false, reason: "render-failed", message: "No window." }),
    print: async () => ({ ok: false, reason: "render-failed", message: "No window." }),
  },
  shrink: async () => null,
  trash: async () => undefined,
  agentOpened: async () => undefined,
  settle: async () => null,
  resume: () => undefined,
  closed: () => undefined,
  report: (message) => console.error(message),
};

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      assets: { type: "string" },
      fonts: { type: "string" },
      serve: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const [design] = positionals;
  if (design === undefined || positionals.length > 1) {
    console.error("Usage: bun run rehearse <design> [--assets <folder>] [--fonts <folder>]");
    process.exit(2);
  }
  const { assets = defaultAssetsFolder(), fonts = defaultFontsFolder() } = values;
  if (values.serve) await serveUntilStopped(design, assets, fonts);
  else {
    await rehearse({
      // `bun run` starts scripts at the repository root: a relative path is the caller's.
      design: resolve(process.env.INIT_CWD ?? process.cwd(), design),
      assets,
      fonts,
      passed: (step) => console.log(`✓ ${step}`),
    });
  }
}
