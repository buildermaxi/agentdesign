import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDocument, createSession, serializeDocument } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssetUsage, openAssetUsage } from "../src/asset-usage.ts";
import type { AtomicWriteOps } from "../src/atomic-write.ts";

const NODE_OPS: AtomicWriteOps = { open: fs.open, rename: fs.rename, rm: fs.rm, stat: fs.stat };
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

/** A document whose one artboard holds an Image of each hash. */
function documentWith(...hashes: string[]): string {
  const doc = createDocument();
  const session = createSession({ document: doc, sessionSuffix: "u" });
  const run = (name: string, input: unknown) => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "P" });
  const board = run("createArtboard", { pageId, name: "B", width: 100, height: 100 }).nodeId;
  run("insertHtml", {
    parent: board,
    html: hashes.map((hash) => `<img src="asset://${hash}">`).join(""),
  });
  return serializeDocument(doc);
}

let folder: string;
let usagePath: string;
const opened: AssetUsage[] = [];
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-usage-"));
  usagePath = join(folder, "usage.json");
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((usage) => usage.settled()));
  await fs.rm(folder, { recursive: true, force: true });
});

async function open(libraryEmpty: boolean): Promise<AssetUsage> {
  const usage = await openAssetUsage(usagePath, { libraryEmpty, warn: () => {} });
  opened.push(usage);
  return usage;
}

const sorted = (hashes: ReadonlySet<string>) => [...hashes].toSorted();

describe("the usage record", () => {
  test("records each file's images, and keeps them across a restart", async () => {
    const usage = await open(true);
    expect(usage.inUse(null)).toEqual({ known: true, hashes: new Set() });
    await usage.record("/designs/one.opendesign", documentWith(A, B, A));
    await usage.record("/designs/two.opendesign", documentWith(C));
    expect(sorted(usage.inUse(null).hashes)).toEqual([A, B, C]);
    await usage.settled();

    const again = await open(false);
    expect(again.inUse(null).known).toBe(true);
    expect(Object.fromEntries(again.files())).toEqual({
      "/designs/one.opendesign": [A, B],
      "/designs/two.opendesign": [C],
    });
    await again.record("/designs/one.opendesign", documentWith());
    expect(sorted(again.inUse(null).hashes)).toEqual([C]);
  });

  test("the open document's images not on disk yet count as in use", async () => {
    const usage = await open(true);
    await usage.record("/designs/one.opendesign", documentWith(A));
    expect(sorted(usage.inUse(documentWith(B)).hashes)).toEqual([A, B]);
  });

  test("a lost record reads as unknown, not as empty, and stays so", async () => {
    const first = await open(true);
    await first.record("/designs/one.opendesign", documentWith(A));
    await first.settled();
    await fs.rm(usagePath);

    // The library holds images: something used them.
    const lost = await open(false);
    expect(lost.inUse(null)).toEqual({ known: false, hashes: new Set() });
    await lost.record("/designs/two.opendesign", documentWith(B));
    await lost.settled();
    const reopened = await open(false);
    expect(reopened.inUse(null)).toEqual({ known: false, hashes: new Set([B]) });
  });

  test("an unreadable record reads as unknown", async () => {
    for (const text of ["{ nope", '{"version":1,"complete":true,"files":{"/a":["xyz"]}}', "[]"]) {
      // oxlint-disable-next-line no-await-in-loop -- each damaged record on its own
      await fs.writeFile(usagePath, text);
      // oxlint-disable-next-line no-await-in-loop -- each damaged record on its own
      expect((await open(true)).inUse(null).known).toBe(false);
    }
  });

  test("a hash that is not a string makes the record unreadable, never a crash", async () => {
    for (const hash of [[A], { toString: 1 }]) {
      // oxlint-disable-next-line no-await-in-loop -- each damaged record on its own
      await fs.writeFile(
        usagePath,
        JSON.stringify({ version: 1, complete: true, files: { "/a": [hash] } }),
      );
      // oxlint-disable-next-line no-await-in-loop -- each damaged record on its own
      expect((await open(true)).inUse(null)).toEqual({ known: false, hashes: new Set() });
    }
  });

  test("a failed write is written again by the next record or flush, even with no change", async () => {
    let fail = true;
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      rename: (async (from: string, to: string) => {
        if (fail) throw new Error("EIO");
        return fs.rename(from, to);
      }) as AtomicWriteOps["rename"],
    };
    const usage = await openAssetUsage(usagePath, { libraryEmpty: true, ops, warn: () => {} });
    opened.push(usage);
    await usage.record("/designs/one.opendesign", documentWith(A));
    fail = false;
    // Same references: still written, since the last write failed.
    await usage.record("/designs/one.opendesign", documentWith(A));
    await usage.settled();
    expect(Object.fromEntries((await open(false)).files())).toEqual({
      "/designs/one.opendesign": [A],
    });

    fail = true;
    await usage.record("/designs/two.opendesign", documentWith(B));
    fail = false;
    await usage.flush();
    expect(Object.fromEntries((await open(false)).files())).toEqual({
      "/designs/one.opendesign": [A],
      "/designs/two.opendesign": [B],
    });
  });

  test("two instances of the app keep each other's files", async () => {
    const first = await open(true);
    const second = await open(true);
    await first.record("/designs/one.opendesign", documentWith(A));
    await second.record("/designs/two.opendesign", documentWith(B));
    await first.record("/designs/one.opendesign", documentWith(C));
    await Promise.all([first.settled(), second.settled()]);
    const reopened = await open(false);
    expect(reopened.inUse(null).known).toBe(true);
    expect(Object.fromEntries(reopened.files())).toEqual({
      "/designs/one.opendesign": [C],
      "/designs/two.opendesign": [B],
    });
  });

  test("two instances writing at the same time keep each other's files", async () => {
    // Each write waits before its rename until the other reaches its own, or 200 ms: both read the
    // record before either replaces it, unless the writes are taken in turn.
    let arrived = 0;
    const { promise: both, resolve: bothArrived } = Promise.withResolvers<void>();
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      rename: (async (from: string, to: string) => {
        arrived++;
        if (arrived === 2) bothArrived();
        await Promise.race([both, Bun.sleep(200)]);
        return fs.rename(from, to);
      }) as AtomicWriteOps["rename"],
    };
    const first = await openAssetUsage(usagePath, { libraryEmpty: true, ops, warn: () => {} });
    const second = await openAssetUsage(usagePath, { libraryEmpty: true, ops, warn: () => {} });
    opened.push(first, second);
    arrived = 0;
    await Promise.all([
      first.record("/designs/one.opendesign", documentWith(A)),
      second.record("/designs/two.opendesign", documentWith(B)),
    ]);
    await Promise.all([first.flush(), second.flush()]);
    expect(Object.fromEntries((await open(false)).files())).toEqual({
      "/designs/one.opendesign": [A],
      "/designs/two.opendesign": [B],
    });
  });

  test("a file another instance recorded since is not written back with older references", async () => {
    const first = await open(true);
    const second = await open(true);
    await first.record("/designs/one.opendesign", documentWith(A));
    await second.record("/designs/one.opendesign", documentWith(B));
    await first.record("/designs/two.opendesign", documentWith(C));
    await Promise.all([first.settled(), second.settled()]);
    expect(Object.fromEntries((await open(false)).files())).toEqual({
      "/designs/one.opendesign": [B],
      "/designs/two.opendesign": [C],
    });
  });

  test("a record that cannot be written at quit is removed, so it reads as lost", async () => {
    let fail = false;
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      rename: (async (from: string, to: string) => {
        if (fail) throw new Error("EIO");
        return fs.rename(from, to);
      }) as AtomicWriteOps["rename"],
    };
    const usage = await openAssetUsage(usagePath, { libraryEmpty: true, ops, warn: () => {} });
    opened.push(usage);
    await usage.record("/designs/one.opendesign", documentWith(A));
    fail = true;
    await usage.record("/designs/two.opendesign", documentWith(B));
    await usage.flush();
    expect((await open(false)).inUse(null).known).toBe(false);
  });

  test("a record deleted while the app runs is lost from then on", async () => {
    const usage = await open(true);
    await usage.record("/designs/one.opendesign", documentWith(A));
    await usage.settled();
    await fs.rm(usagePath);
    await usage.record("/designs/two.opendesign", documentWith(B));
    expect(usage.inUse(null).known).toBe(false);
    expect((await open(false)).inUse(null).known).toBe(false);
  });

  test("text that is no document records nothing", async () => {
    const usage = await open(true);
    await usage.record("/designs/one.opendesign", documentWith(A));
    await usage.record("/designs/one.opendesign", "not json");
    expect(sorted(usage.inUse(null).hashes)).toEqual([A]);
  });
});
