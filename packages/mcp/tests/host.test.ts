import {
  createDocument,
  createSession,
  MERGE_WINDOW_MS,
  serializeDocument,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { createMemoryHost } from "../src/index.ts";
import { manualClock } from "./helpers.ts";

const agent = { kind: "agent", id: "a" } as const;

describe("createMemoryHost", () => {
  test("`execute` runs the command on the session and returns its output, not its patches", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "h" });
    const host = createMemoryHost(session, () => 0);
    const result = await host.execute("createPage", { name: "P" }, agent);
    expect(result).toEqual({ ok: true, output: { pageId: expect.any(String) } });
    expect(Object.keys(session.document.pages)).toHaveLength(1);
    expect(session.canUndo).toBe(true);
  });

  test("`execute` passes a command failure on unchanged", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "h" });
    const host = createMemoryHost(session, () => 0);
    expect(await host.execute("createPage", { name: "" }, agent)).toEqual({
      ok: false,
      reason: "invalid-input",
      message: "`name` must be a non-empty string with no control character.",
    });
    expect(await host.execute("setText", { nodeId: "x", text: "" }, agent)).toMatchObject({
      ok: false,
      reason: "rejected",
    });
  });

  test("stamps each command with the clock's time", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "h" });
    const clock = manualClock();
    const host = createMemoryHost(session, clock.now);
    await host.execute("createPage", { name: "A" }, agent);
    clock.advance(MERGE_WINDOW_MS);
    await host.execute("createPage", { name: "B" }, agent);
    clock.advance(MERGE_WINDOW_MS + 1);
    await host.execute("createPage", { name: "C" }, agent);
    // A and B are one entry (within the window), C another.
    session.undo();
    expect(Object.values(session.document.pages).map((page) => page.name)).toEqual(["A", "B"]);
    session.undo();
    expect(session.canUndo).toBe(false);
  });

  test("`read` returns a copy: changing it does not touch the session's document", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "h" });
    const host = createMemoryHost(session, () => 0);
    await host.execute("createPage", { name: "P" }, agent);
    const before = serializeDocument(session.document);
    const read = await host.read();
    if (!read.ok) throw new Error(read.message);
    expect(read.document).not.toBe(session.document);
    expect(serializeDocument(read.document)).toBe(before);
    read.document.pages = {};
    expect(serializeDocument(session.document)).toBe(before);
  });

  test.each(["no-document-open", "renderer-unavailable"] as const)(
    "built in the `%s` state, every call returns that failure",
    async (reason) => {
      const host = createMemoryHost(reason, () => 0);
      const failure = { ok: false as const, reason, message: expect.any(String) };
      expect(await host.read()).toEqual(failure);
      expect(await host.execute("createPage", { name: "P" }, agent)).toEqual(failure);
    },
  );
});
