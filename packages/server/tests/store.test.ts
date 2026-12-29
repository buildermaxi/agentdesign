// The files behind `agentdesign serve` when things go wrong (#263): crashes, other programs, other
// processes of agentdesign, a disk that fails, images others clean up. Real files, a real MCP client.

import { getPages, openDocument } from "@opendesign/core";
import { type Agent, connectAgent, type ToolResult } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  openAssetUsage,
  recordingAccess,
  USAGE_FILE,
  writeDesignFile,
} from "../src/asset-usage.ts";
import { type AtomicWriteOps, createFileAtomic } from "../src/atomic-write.ts";
import { bundleTarget, exportBundle, openBundle } from "../src/bundle.ts";
import type { ChromiumRenderer } from "../src/chromium.ts";
import { draftPathFor, draftsOf, RECOVERY_FOLDER, writeDraft } from "../src/drafts.ts";
import { designLockFor } from "../src/file-lock.ts";
import { type ReadResult, readTextFile } from "../src/files.ts";
import { openImageLibrary } from "../src/image-library.ts";
import { createLibraryCleanup } from "../src/library-cleanup.ts";
import { moveFile } from "../src/move-file.ts";
import { newDocument } from "../src/new-document.ts";
import { type RunningService, serve, type ServeOptions } from "../src/serve.ts";
import { designWith, image } from "./library-fixtures.ts";

const NODE_OPS: AtomicWriteOps = { open: fs.open, rename: fs.rename, rm: fs.rm, stat: fs.stat };
const NO_RENDERER: ChromiumRenderer = {
  capture: async () => ({ ok: false, reason: "render-failed", message: "None here." }),
  measure: async () => ({ ok: true, elements: [] }),
  accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
  print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
  close: async () => undefined,
};

let base: string;
let designs: string;
let assets: string;
let path: string;
let cleanup: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-store-")));
  designs = join(base, "designs");
  assets = join(base, "assets");
  path = join(designs, "card.opendesign");
  await fs.mkdir(designs);
});
afterEach(async () => {
  // oxlint-disable-next-line no-await-in-loop -- the last started ends first
  for (const end of cleanup.toReversed()) await end();
  cleanup = [];
  await fs.rm(base, { recursive: true, force: true });
});

test("drafts of long names with the same truncated prefix stay separate", async () => {
  const stem = "界".repeat(75);
  const a = join(designs, stem + "A.opendesign");
  const b = join(designs, stem + "B.opendesign");
  const one = draftPathFor(a, new Date());
  const two = draftPathFor(b, new Date());
  expect(await writeDraft(a, one, "Only A")).toEqual({ ok: true });
  expect(await writeDraft(b, two, "Only B")).toEqual({ ok: true });
  expect(await draftsOf(a)).toEqual([one]);
  expect(await draftsOf(b)).toEqual([two]);
});

test("a legacy draft with a shortened name needs an unambiguous match", async () => {
  const suffix = ".2026-01-01T03-04-05-acde1234.opendesign";
  const prefix = "a".repeat(255 - suffix.length);
  const old = join(designs, RECOVERY_FOLDER, prefix + suffix);
  const long = join(designs, prefix + "A.opendesign");
  const short = join(designs, prefix + ".opendesign");
  await fs.mkdir(dirname(old));
  await fs.writeFile(long, "original");
  await fs.writeFile(old, "draft");
  expect(await draftsOf(long)).toEqual([old]);
  await fs.writeFile(short, "other");
  expect(await draftsOf(long)).toEqual([]);
  expect(await draftsOf(short)).toEqual([]);
  expect(await fs.readFile(old, "utf8")).toBe("draft");
});

test("drafts within one clock tick keep creation order alongside older drafts", async () => {
  const time = new Date("2026-01-02T03:04:05.001Z");
  const drafts = Array.from({ length: 12 }, () => draftPathFor(path, time));
  const old = join(designs, RECOVERY_FOLDER, "card.2026-01-01T03-04-05-acde1234.opendesign");
  await fs.mkdir(dirname(old));
  await Promise.all([...drafts, old].map((draft) => fs.writeFile(draft, "kept")));
  expect(await draftsOf(path)).toEqual([...drafts.toReversed(), old]);
});

function output(result: ToolResult): Record<string, unknown> {
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent ?? {};
}

/** An agent of the server at `url`: `call` gives a tool's answer, `refused` its error. */
async function agentOf(url: string, name = "tester") {
  const agent: Agent = await connectAgent(url, name);
  cleanup.push(() => agent.close());
  return {
    call: async (tool: string, args?: Record<string, unknown>) =>
      output(await agent.call(tool, args)),
    async refused(tool: string, args?: Record<string, unknown>) {
      const result = await agent.call(tool, args);
      expect(result.isError).toBe(true);
      return (result.structuredContent as { error: { reason: string; message: string } }).error;
    },
  };
}

async function start(files: ServeOptions["files"] = {}) {
  const started = await serve({ folder: designs, assets, port: 0, renderer: NO_RENDERER, files });
  if (!started.ok) throw new Error(started.message);
  const service: RunningService = started;
  cleanup.push(() => service.close());
  return { service, ...(await agentOf(service.url)) };
}

const read = (file: string) => fs.readFile(file, "utf8");
function pagesIn(text: string) {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  return getPages(opened.document).map((id) => opened.document.pages[id]?.name);
}
function boardIn(text: string): string {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  const pages = new Set<string>(getPages(opened.document));
  const board = Object.entries(opened.document.relations).find(([, at]) => pages.has(at.parent));
  if (board === undefined) throw new Error("No artboard.");
  return board[0];
}
type Info = {
  lastSave: { ok: boolean; message?: string; warning?: string } | null;
  session: { id: string; openedAt: string; canUndo: boolean; checkpoints: number };
  drafts?: string[];
  pages: { id: string; name: string }[];
};
const infoOf = async ({ call }: Pick<Awaited<ReturnType<typeof start>>, "call">) =>
  (await call("get_document_info")).document as Info;
const NOTHING = async () => undefined;
const theirs = (name: string) => newDocument().text.replace("Page 1", name);

/** Writes with the operations of `ops`, once `failing` says so. */
function failingWrites(ops: Partial<AtomicWriteOps>) {
  const state = { failing: false };
  const writeFile: NonNullable<ServeOptions["files"]>["writeFile"] = (file, text, how) =>
    writeDesignFile(file, text, how, state.failing ? { ...NODE_OPS, ...ops } : NODE_OPS);
  return { state, writeFile };
}
const FULL_DISK: Partial<AtomicWriteOps> = {
  open: async () => {
    throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
  },
};

describe("a write that cannot be saved", () => {
  test("on a full disk: it is not made, kept as a draft, and no later write hides it", async () => {
    const { state, writeFile } = failingWrites(FULL_DISK);
    const server = await start({ writeFile });
    await server.call("create_file", { path });
    await server.call("create_page", { name: "Kept" });
    const before = await read(path);

    state.failing = true;
    const error = await server.refused("create_page", { name: "Lost" });
    expect(error.reason).toBe("save-failed");
    expect(error.message).toContain("ENOSPC");
    expect(await read(path)).toBe(before);
    const failed = await infoOf(server);
    expect(failed.lastSave).toEqual({ ok: false, message: error.message });
    expect(failed.pages.map(({ name }) => name)).toEqual(["Page 1", "Kept"]);
    const [draft] = failed.drafts ?? [];
    expect(error.message).toContain(`\`${draft}\``);
    expect(pagesIn(await read(draft as string))).toEqual(["Page 1", "Kept", "Lost"]);
    // Out of version control, and not among the designs.
    expect(await read(join(designs, RECOVERY_FOLDER, ".gitignore"))).toBe("*\n");
    expect(((await server.call("list_files")).files as unknown[]).length).toBe(1);

    state.failing = false;
    await server.call("create_page", { name: "After" });
    expect(await infoOf(server)).toMatchObject({ lastSave: { ok: true }, drafts: [draft] });
    // An agent opens it as any design.
    await server.call("open_file", { path: draft });
    const { pages } = (await server.call("get_document_info", { file: draft })).document as Info;
    expect(pages.map(({ name }) => name)).toEqual(["Page 1", "Kept", "Lost"]);
  });

  test("a commit made again once the disk is back needs its draft no more", async () => {
    const { state, writeFile } = failingWrites(FULL_DISK);
    const server = await start({ writeFile });
    await server.call("create_file", { path });
    const { transactionId } = await server.call("begin_transaction");
    await server.call("create_page", { name: "Staged", transactionId });
    state.failing = true;
    await server.refused("commit_transaction", { transactionId });
    // The same commit refused twice is one draft.
    await server.refused("commit_transaction", { transactionId });
    expect((await infoOf(server)).drafts).toHaveLength(1);
    state.failing = false;
    await server.call("commit_transaction", { transactionId });
    expect((await infoOf(server)).drafts).toBeUndefined();
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Staged"]);
  });

  test("a draft can be read by those who can read its design, no one else", async () => {
    const { state, writeFile } = failingWrites(FULL_DISK);
    const server = await start({ writeFile });
    await server.call("create_file", { path });
    await fs.chmod(path, 0o600);
    state.failing = true;
    await server.refused("create_page", { name: "Lost" });
    const { drafts = [] } = await infoOf(server);
    expect((await fs.stat(drafts[0] as string)).mode & 0o777).toBe(0o600);
  });

  // Root writes anywhere.
  test.skipIf(process.getuid?.() === 0)(
    "in a folder with no permission: the draft waits in memory, then is written",
    async () => {
      const server = await start();
      await server.call("create_file", { path });
      await fs.chmod(designs, 0o555);
      cleanup.push(() => fs.chmod(designs, 0o755));
      const error = await server.refused("create_page", { name: "Lost" });
      expect(error.reason).toBe("save-failed");
      expect(error.message).toContain("EACCES");
      expect(error.message).toContain("only in the server's memory");
      expect((await infoOf(server)).drafts).toBeUndefined();

      await fs.chmod(designs, 0o755);
      await server.call("create_page", { name: "After" });
      const { drafts = [] } = await infoOf(server);
      expect(drafts).toHaveLength(1);
      expect(error.message).toContain(drafts[0] as string);
      expect(pagesIn(await read(drafts[0] as string))).toEqual(["Page 1", "Lost"]);
      expect(pagesIn(await read(path))).toEqual(["Page 1", "After"]);
    },
  );

  test("a draft only in memory outlives a new opening of its file", async () => {
    const server = await start();
    await server.call("create_file", { path });
    // No draft can be written there.
    const blocked = join(designs, RECOVERY_FOLDER);
    await fs.writeFile(blocked, "");
    await fs.writeFile(path, theirs("Theirs"));
    const error = await server.refused("create_page", { name: "Lost" });
    expect(error.message).toContain("only in the server's memory");
    // As the message says to.
    await server.call("open_file", { path });
    await fs.rm(blocked);
    await server.call("create_page", { name: "After" });
    const { drafts = [] } = await infoOf(server);
    expect(drafts).toHaveLength(1);
    expect(error.message).toContain(drafts[0] as string);
    expect(pagesIn(await read(drafts[0] as string))).toEqual(["Page 1", "Lost"]);
  });

  test("a draft changed since, or open, stays when its commit is made again", async () => {
    const { state, writeFile } = failingWrites(FULL_DISK);
    const server = await start({ writeFile });
    await server.call("create_file", { path });
    const commitTwice = async (name: string, between: (draft: string) => Promise<unknown>) => {
      const { transactionId } = await server.call("begin_transaction", { file: path });
      await server.call("create_page", { name, transactionId, file: path });
      state.failing = true;
      const { message } = await server.refused("commit_transaction", { transactionId });
      state.failing = false;
      const draft = /kept in `(.+?)`/.exec(message)?.[1] as string;
      await between(draft);
      await server.call("commit_transaction", { transactionId });
      return pagesIn(await read(draft));
    };
    expect(
      await commitTwice("Staged", (draft) => fs.writeFile(draft, theirs("Edited elsewhere"))),
    ).toEqual(["Edited elsewhere"]);
    expect(
      await commitTwice("Again", (draft) => server.call("open_file", { path: draft })),
    ).toEqual(["Page 1", "Staged", "Again"]);
  });

  test("a link in place of the drafts' folder is not followed", async () => {
    const { state, writeFile } = failingWrites(FULL_DISK);
    const server = await start({ writeFile });
    await server.call("create_file", { path });
    const outside = join(base, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, join(designs, RECOVERY_FOLDER));
    state.failing = true;
    await server.refused("create_page", { name: "Lost" });
    expect(await fs.readdir(outside)).toEqual([]);
  });
});

/** A disk that makes the replacement, answers with an error, then cannot be read. */
async function lostDisk() {
  const state = { failing: false, unreadable: false };
  const server = await start({
    readFile: async (file): Promise<ReadResult> =>
      state.unreadable ? { ok: false, message: "EIO: i/o error" } : readTextFile(file),
    writeFile: (file, text, how) =>
      writeDesignFile(file, text, how, {
        ...NODE_OPS,
        async rename(from, to) {
          await fs.rename(from, to);
          if (!state.failing || to !== file) return;
          state.unreadable = true;
          throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
        },
      }),
  });
  await server.call("create_file", { path });
  return { state, server };
}

describe("a write whose outcome is unknown", () => {
  test("is said as such, and open_file tells which it was", async () => {
    const { state, server } = await lostDisk();
    const before = (await infoOf(server)).session.id;
    state.failing = true;
    const error = await server.refused("create_page", { name: "Maybe" });
    expect(error.reason).toBe("save-unknown");
    expect(error.message).toContain("may or may not");
    expect(error.message).toContain("open_file");
    expect((await server.refused("open_file", { path })).reason).toBe("read-failed");

    Object.assign(state, { failing: false, unreadable: false });
    // Not made a second time over the first.
    const blind = await server.refused("create_page", { name: "Maybe" });
    expect(blind.reason).toBe("save-failed");
    expect(blind.message).toContain("did reach the file");
    await server.call("open_file", { path });
    const after = await infoOf(server);
    expect(after.pages.map(({ name }) => name)).toEqual(["Page 1", "Maybe"]);
    expect(after.session.id).not.toBe(before);
  });

  test("a commit asked again finds its own text there: made once", async () => {
    const { state, server } = await lostDisk();
    const { transactionId } = await server.call("begin_transaction");
    await server.call("create_page", { name: "Staged", transactionId });
    state.failing = true;
    expect((await server.refused("commit_transaction", { transactionId })).reason).toBe(
      "save-unknown",
    );
    Object.assign(state, { failing: false, unreadable: false });
    await server.call("commit_transaction", { transactionId });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Staged"]);
    await server.call("create_page", { name: "Next" });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Staged", "Next"]);
  });
});

describe("another program, or another process of agentdesign", () => {
  test("two servers on one file: neither writes over the other, and both versions stay", async () => {
    const [one, two] = [await start(), await start()];
    await one.call("create_file", { path });
    await two.call("open_file", { path });
    const writes = await Promise.all(
      [one, two].map((server, i) =>
        server.call("create_page", { name: `Server ${i}` }).then(
          () => null,
          (error: Error) => error.message,
        ),
      ),
    );
    const won = writes.indexOf(null);
    expect(writes.filter((refused) => refused === null)).toHaveLength(1);
    expect(pagesIn(await read(path))).toEqual(["Page 1", `Server ${won}`]);
    const loser = won === 0 ? two : one;
    const { drafts = [] } = await infoOf(loser);
    expect(drafts.map((draft) => dirname(draft))).toEqual([join(designs, RECOVERY_FOLDER)]);
    expect(pagesIn(await read(drafts[0] as string))).toEqual(["Page 1", `Server ${1 - won}`]);

    await loser.call("open_file", { path });
    await loser.call("create_page", { name: "Then" });
    expect(pagesIn(await read(path))).toEqual(["Page 1", `Server ${won}`, "Then"]);
    expect((await fs.readdir(designs)).toSorted()).toEqual([RECOVERY_FOLDER, basename(path)]);
  });

  test("an outside edit stays, the server's version beside it, after a restart too", async () => {
    const server = await start();
    await server.call("create_file", { path });
    await server.call("create_page", { name: "Mine" });
    const edited = theirs("Theirs");
    await fs.writeFile(path, edited);
    const error = await server.refused("create_page", { name: "Late" });
    expect(error.message).toContain("another program changed the file");
    expect(await read(path)).toBe(edited);
    await server.service.close();

    const again = await start();
    await again.call("open_file", { path });
    const { drafts = [], pages } = await infoOf(again);
    expect(pages.map(({ name }) => name)).toEqual(["Theirs"]);
    expect(drafts).toHaveLength(1);
    expect(pagesIn(await read(drafts[0] as string))).toEqual(["Page 1", "Mine", "Late"]);
  });

  test("a file opened through a link: the target is locked and replaced, the link stays", async () => {
    const link = join(designs, "link.opendesign");
    await fs.writeFile(path, newDocument().text);
    await fs.symlink(path, link);
    const [one, two] = [await start(), await start()];
    await one.call("open_file", { path: link });
    await two.call("open_file", { path });
    await one.call("create_page", { name: "Through" });
    expect((await two.refused("create_page", { name: "Direct" })).reason).toBe("save-failed");
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(pagesIn(await read(path))).toEqual(["Page 1", "Through"]);
  });

  test("a file the app renames meanwhile: written again where it was, the renamed one as it is", async () => {
    const server = await start();
    await server.call("create_file", { path });
    const renamed = join(designs, "renamed.opendesign");
    expect(await moveFile(path, renamed)).toEqual({ ok: true });
    await server.call("create_page", { name: "After" });
    expect(pagesIn(await read(path))).toEqual(["Page 1", "After"]);
    expect(pagesIn(await read(renamed))).toEqual(["Page 1"]);
  });
});

test("a file replaced as it is created: the design created is the one open, theirs stays", async () => {
  const [server, other] = [await start(), await start()];
  const lock = designLockFor(path);
  await fs.writeFile(lock, "another process");
  const refresh = setInterval(() => void fs.utimes(lock, new Date(), new Date()), 100);
  const creating = server.call("create_file", { path });
  await Bun.sleep(300);
  const early = await fs.readFile(path, "utf8").catch(() => null);
  if (early !== null) await fs.writeFile(path, theirs("Theirs"));
  clearInterval(refresh);
  await fs.rm(lock);
  const { pageId } = await creating;
  const { pages } = await infoOf(server);
  expect(pages.map(({ id }) => id)).toEqual([pageId as string]);
  await other.call("open_file", { path });
});

describe("a crash", () => {
  /** What the file must hold after a crash at each moment: the save landed once renamed. */
  const MOMENTS: [string, string[]][] = [
    ["before-rename", ["Page 1", "Kept"]],
    ["after-rename", ["Page 1", "Kept", "Crash"]],
    ["before-reply", ["Page 1", "Kept", "Crash"]],
  ];

  test.each(MOMENTS)(
    "%s: the file is whole, and nothing is made twice",
    async (moment, pages) => {
      const fixture = join(import.meta.dir, "fixtures/crashing-server.ts");
      const child = Bun.spawn([process.execPath, fixture, designs, assets, moment, "Crash"], {
        stdout: "pipe",
        stderr: "inherit",
      });
      const { value } = await child.stdout.getReader().read();
      const url = new TextDecoder().decode(value).trim();
      const crashing = await agentOf(url);
      await crashing.call("create_file", { path });
      await crashing.call("create_page", { name: "Kept" });
      const { session } = await infoOf(crashing);
      expect(session.canUndo).toBe(true);
      const { transactionId } = await crashing.call("begin_transaction");
      await crashing.call("create_page", { name: "Crash", transactionId });
      // No answer: the connection is lost.
      await expect(crashing.call("commit_transaction", { transactionId })).rejects.toThrow();
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(pagesIn(await read(path))).toEqual(pages);

      const server = await start();
      // The commit asked again blindly: refused, with what to do.
      const blind = await server.refused("commit_transaction", { transactionId });
      expect(blind.reason).toBe("unknown-transaction");
      expect(blind.message).toContain("before the server restarted");
      // The lock the crash left does not hold up the file for long: waited for once, then aged.
      if (moment !== "before-rename") await fs.utimes(designLockFor(path), 0, 0);
      await server.call("open_file", { path });
      const fresh = await infoOf(server);
      expect(fresh.pages.map(({ name }) => name)).toEqual(pages);
      expect(fresh.session).toMatchObject({ canUndo: false, checkpoints: 0 });
      expect(fresh.session.id).not.toBe(session.id);
      await server.call("create_page", { name: "Next" });
      expect(pagesIn(await read(path))).toEqual([...pages, "Next"]);
    },
    60_000,
  );
});

test("a session says what can be undone, and its checkpoints: none of it survives a new opening", async () => {
  const server = await start();
  await server.call("create_file", { path });
  const fresh = await infoOf(server);
  expect(fresh.session).toMatchObject({ canUndo: false, checkpoints: 0 });
  expect(Number.isNaN(Date.parse(fresh.session.openedAt))).toBe(false);
  await server.call("create_page", { name: "One" });
  const { checkpointId } = await server.call("checkpoint", { name: "One made" });
  expect((await infoOf(server)).session).toEqual({
    ...fresh.session,
    canUndo: true,
    checkpoints: 1,
  });

  await fs.writeFile(path, `${await read(path)}\n`);
  await server.call("open_file", { path });
  const reopened = await infoOf(server);
  expect(reopened.pages).toHaveLength(2);
  expect(reopened.session).toMatchObject({ canUndo: false, checkpoints: 0 });
  expect(reopened.session.id).not.toBe(fresh.session.id);
  expect((await server.refused("undo_my_changes", { to: checkpointId })).reason).toBe(
    "unknown-checkpoint",
  );
});

/** The app, another process on the same library: its record, and its Library screen. */
async function appLibrary(staged: () => readonly string[] = () => []) {
  const library = await openImageLibrary(assets);
  const usage = await openAssetUsage(join(assets, USAGE_FILE), {
    libraryEmpty: library.entries().size === 0,
    lost: (hashes) => library.lost(hashes),
    warn: () => {},
  });
  const app = createLibraryCleanup({
    library,
    usage,
    window: async () => ({ documents: [], staged: staged() }),
  });
  const clean = async () => app.deleteUnused((await app.report()).unused, []);
  return { library, usage, clean };
}

const held = (hash: string) =>
  fs.stat(join(assets, hash)).then(
    () => true,
    () => false,
  );

const insert = (parent: string, hash: string) => ({
  parent,
  html: `<img src="asset://${hash}" style="width: 10px; height: 10px">`,
});

describe("the images of a design served", () => {
  test("a cleanup in the app keeps those of a file it never opened, of a save and of a draft", async () => {
    const app = await appLibrary();
    const used = await image("image.png");
    const written = await image("image.jpg");
    const drafted = await image("image.webp");
    const unused = await image("image.gif");
    for (const { bytes } of [used, written, unused]) {
      // oxlint-disable-next-line no-await-in-loop -- one image after the other
      await app.library.add(bytes);
    }
    await app.library.settled();
    await fs.writeFile(path, designWith([used.hash]));
    const { state, writeFile } = failingWrites(FULL_DISK);
    let duringSave: () => Promise<unknown> = NOTHING;
    const server = await start({
      async writeFile(file, text, how) {
        await duringSave();
        return writeFile(file, text, how);
      },
    });
    await server.call("open_file", { path });
    const board = boardIn(await read(path));

    // In the middle of the save: the design does not hold the image on disk yet.
    duringSave = app.clean;
    await server.call("insert_html", insert(board, written.hash));
    duringSave = NOTHING;
    await app.library.add(drafted.bytes);
    state.failing = true;
    await server.refused("insert_html", insert(board, drafted.hash));
    await server.service.close();
    await app.clean();
    expect(
      await Promise.all([used, written, drafted, unused].map(({ hash }) => held(hash))),
    ).toEqual([true, true, true, false]);
  });

  test("one deleted while a transaction holds it: the commit is saved, and says it is missing", async () => {
    const app = await appLibrary();
    const { bytes, hash } = await image("image.png");
    await app.library.add(bytes);
    await fs.writeFile(path, designWith([]));
    const server = await start();
    await server.call("open_file", { path });
    const board = boardIn(await read(path));
    const { transactionId } = await server.call("begin_transaction");
    await server.call("insert_html", { ...insert(board, hash), transactionId });
    // The app knows nothing of the server's transactions.
    await app.clean();
    expect(await held(hash)).toBe(false);
    await server.call("commit_transaction", { transactionId });
    expect((await infoOf(server)).lastSave).toMatchObject({
      ok: true,
      warning: expect.stringContaining(hash.slice(0, 12)),
    });
  });

  test("nor is one the app added since the server started missing in silence", async () => {
    await fs.writeFile(path, designWith([]));
    const server = await start();
    const app = await appLibrary();
    const { bytes, hash } = await image("image.png");
    await app.library.add(bytes);
    await server.call("open_file", { path });
    const { transactionId } = await server.call("begin_transaction");
    await server.call("insert_html", { ...insert(boardIn(await read(path)), hash), transactionId });
    await app.clean();
    expect(await held(hash)).toBe(false);
    await server.call("commit_transaction", { transactionId });
    expect((await infoOf(server)).lastSave).toMatchObject({
      ok: true,
      warning: expect.stringContaining(hash.slice(0, 12)),
    });
  });

  test("a file opened by another process during its save: the save's image is still kept", async () => {
    const app = await appLibrary();
    const { bytes, hash } = await image("image.png");
    await app.library.add(bytes);
    await fs.writeFile(path, designWith([]));
    let duringSave: () => Promise<unknown> = NOTHING;
    const saving = await start({
      async writeFile(file, text, how) {
        await duringSave();
        return writeDesignFile(file, text, how);
      },
    });
    await saving.call("open_file", { path });
    const other = await start();
    const app2 = recordingAccess({ readFile: readTextFile, writeFile: writeDesignFile }, app.usage);
    let opened: Promise<unknown> = Promise.resolve();
    // The image is reserved for the design, whose file does not hold it yet.
    duringSave = async () => {
      opened = Promise.all([other.call("open_file", { path }), app2.readFile(path)]);
      await Bun.sleep(200);
      await app.clean();
    };
    await saving.call("insert_html", insert(boardIn(await read(path)), hash));
    await opened;
    expect(await held(hash)).toBe(true);
    await app.clean();
    expect(await held(hash)).toBe(true);
  });

  test("nor does a save too long to wait for lose its image to who opens the file", async () => {
    const app = await appLibrary();
    const { bytes, hash } = await image("image.png");
    await app.library.add(bytes);
    await fs.writeFile(path, designWith([]));
    let duringSave: () => Promise<unknown> = NOTHING;
    const saving = await start({
      async writeFile(file, text, how) {
        await duringSave();
        return writeDesignFile(file, text, how);
      },
    });
    await saving.call("open_file", { path });
    const other = await start();
    duringSave = async () => {
      expect(await other.refused("open_file", { path })).toMatchObject({
        reason: "read-failed",
        message: expect.stringContaining("being saved"),
      });
      await app.clean();
    };
    await saving.call("insert_html", insert(boardIn(await read(path)), hash));
    expect(await held(hash)).toBe(true);
    await other.call("open_file", { path });
  }, 60_000);

  test("a bundle holds the version served, says what is missing, and opens elsewhere", async () => {
    const app = await appLibrary();
    const present = await image("image.png");
    const missing = "f".repeat(64);
    await app.library.add(present.bytes);
    await fs.writeFile(path, designWith([present.hash, missing]));
    const server = await start();
    await server.call("open_file", { path });
    await fs.writeFile(path, theirs("Outside"));
    await server.refused("create_page", { name: "Shown" });
    const [draft] = (await infoOf(server)).drafts ?? [];
    const shown = await read(draft as string);

    const target = join(base, "card.opendesign.zip");
    // By a process that opened the library before the image was there.
    expect(await exportBundle(shown, app.library, bundleTarget(target))).toEqual({
      ok: true,
      path: target,
      images: 1,
      missing: [missing],
    });
    const elsewhere = await openImageLibrary(join(base, "elsewhere"));
    const opened = await openBundle(target, {
      library: elsewhere,
      createFile: createFileAtomic,
      chooseDestination: async () => null,
    });
    expect(opened).toEqual({ ok: true, path: join(base, "card.opendesign") });
    expect(await read(join(base, "card.opendesign"))).toBe(shown);
    expect(await elsewhere.read(present.hash)).toEqual(present.bytes);
  });
});
