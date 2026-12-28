import { type Author, createDocument, createSession, HISTORY_LIMIT } from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryHost } from "../src/index.ts";
import {
  canonical,
  connect,
  type Connection,
  expectSchemaRefusal,
  manualClock,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const human: Author = { kind: "human" };

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

type Listed = { id: string; name: string; time: string; entries: number; expired?: true };

const page = async (agent: Connection, name: string) =>
  output<{ pageId: string }>(await agent.call("create_page", { name })).pageId;
const point = async (agent: Connection, name = "point") =>
  output<{ checkpointId: string }>(await agent.call("checkpoint", { name })).checkpointId;
const listed = async (agent: Connection) =>
  output<{ checkpoints: Listed[] }>(await agent.call("list_checkpoints")).checkpoints;

/** Two agents, `claude` and `codex`, on one empty document. */
async function fixture() {
  const f = memoryFixture();
  const claude = await connect(f.host, { name: "claude" });
  const codex = await connect(f.host, { name: "codex" });
  open.push(claude, codex);
  const pages = () => Object.values(f.session.document.pages).map(({ name }) => name);
  return { ...f, claude, codex, pages };
}

describe("checkpoint, undo_my_changes { to }, list_checkpoints", () => {
  test("goes back to the point, keeps what came before and the user's change since", async () => {
    const f = await fixture();
    await page(f.claude, "1");
    await page(f.claude, "2");
    const to = await point(f.claude, "Two pages");
    const third = await page(f.claude, "3");
    const fourth = await page(f.claude, "4");
    const made = await f.host.execute("createPage", { name: "User's" }, human);
    expect(made.ok).toBe(true);
    expect(output(await f.claude.call("undo_my_changes", { to }))).toEqual({
      entries: 2,
      changes: [
        { kind: "page", id: fourth, change: "removed" },
        { kind: "page", id: third, change: "removed" },
      ],
      changeCount: 2,
      olderDropped: false,
    });
    expect(f.pages()).toEqual(["1", "2", "User's"]);
    // Asked again: nothing to do.
    expect(output(await f.claude.call("undo_my_changes", { to }))).toMatchObject({ entries: 0 });
  });

  test("a write at the same moment as the checkpoint lands after it", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "m" });
    const clock = manualClock();
    const agent = await connect(createMemoryHost(session, clock.now));
    open.push(agent);
    output(await agent.call("create_page", { name: "1" }));
    const { checkpointId } = output<{ checkpointId: string }>(
      await agent.call("checkpoint", { name: "x" }),
    );
    output(await agent.call("create_page", { name: "2" }));
    output(await agent.call("undo_my_changes", { to: checkpointId }));
    expect(Object.values(session.document.pages).map(({ name }) => name)).toEqual(["1"]);
  });

  test("a later change of the user on the same thing is a conflict: nothing is undone", async () => {
    const f = await fixture();
    const pageId = await page(f.claude, "1");
    const to = await point(f.claude);
    output(await f.claude.call("rename_page", { pageId, name: "1b" }));
    await f.host.execute("renamePage", { pageId, name: "User's" }, human);
    const before = canonical(f.session);
    expect(toolError(await f.claude.call("undo_my_changes", { to }))).toMatchObject({
      kind: "undo",
      reason: "conflict",
      conflicts: [{ kind: "page", id: pageId, by: [human] }],
    });
    expect(canonical(f.session)).toBe(before);
  });

  test("an unknown, another agent's or an expired checkpoint is refused, saying why", async () => {
    const f = await fixture();
    await page(f.claude, "1");
    const to = await point(f.claude, "Old");
    const theirs = await point(f.codex);
    const refusal = async (id: string) => {
      const before = canonical(f.session);
      const error = toolError(await f.claude.call("undo_my_changes", { to: id }));
      expect(canonical(f.session)).toBe(before);
      expect(error.kind).toBe("undo");
      expect(error.message).toContain(id);
      return error.reason;
    };
    expect(await refusal("checkpoint-9-m")).toBe("unknown-checkpoint");
    expect(await refusal(theirs)).toBe("foreign-checkpoint");
    for (let i = 0; i < HISTORY_LIMIT; i++) {
      f.session.execute("createPage", { name: "x" }, { author: human, time: i * 1000 });
    }
    expect(await refusal(to)).toBe("expired");
    expect(await listed(f.claude)).toMatchObject([{ id: to, name: "Old", expired: true }]);
  });

  test("lists the caller's points, with how many of its changes follow each", async () => {
    const f = await fixture();
    expect(await listed(f.claude)).toEqual([]);
    await page(f.claude, "1");
    const first = await point(f.claude, "First");
    await page(f.claude, "2");
    await page(f.codex, "codex's");
    await point(f.codex, "codex's");
    const second = await point(f.claude, "Second");
    await page(f.claude, "3");
    const points = await listed(f.claude);
    expect(points).toEqual([
      { id: first, name: "First", time: expect.any(String), entries: 2 },
      { id: second, name: "Second", time: expect.any(String), entries: 1 },
    ]);
    for (const { time } of points) expect(new Date(time).toISOString()).toBe(time);
  });

  test("listing leaves the host's own list as it is", async () => {
    const { host } = memoryFixture();
    const points = [{ id: "checkpoint-1-m", name: "x", time: 5, entries: 0 }];
    const agent = await connect({
      ...host,
      checkpoints: async () => ({ ok: true, checkpoints: points }),
    });
    open.push(agent);
    const time = new Date(5).toISOString();
    expect(await listed(agent)).toMatchObject([{ time }]);
    expect(await listed(agent)).toMatchObject([{ time }]);
    expect(points[0]?.time).toBe(5);
  });

  test("`olderDropped` is about what the call was to undo: never with `to`", async () => {
    const f = await fixture();
    for (let i = 0; i <= HISTORY_LIMIT; i++) {
      f.session.execute(
        "createPage",
        { name: "x" },
        { author: { kind: "agent", id: "claude" }, time: i * 1000 },
      );
    }
    const to = await point(f.claude);
    expect(output(await f.claude.call("undo_my_changes", { to }))).toMatchObject({
      entries: 0,
      olderDropped: false,
    });
    expect(output(await f.claude.call("undo_my_changes"))).toMatchObject({ olderDropped: true });
    const { tools } = await f.claude.client.listTools();
    const { description } = tools.find(({ name }) => name === "undo_my_changes") ?? {};
    expect(description).toContain("without `to`");
  });

  test("setting one changes neither the document nor what others wait for", async () => {
    const f = await fixture();
    await page(f.claude, "1");
    const before = canonical(f.session);
    const { cursor } = output<{ cursor: string }>(
      await f.codex.call("wait_for_changes", { timeoutMs: 0 }),
    );
    await point(f.claude);
    expect(canonical(f.session)).toBe(before);
    expect(
      output(
        await f.codex.call("wait_for_changes", { since: cursor, authors: "all", timeoutMs: 0 }),
      ),
    ).toMatchObject({ changes: [] });
  });

  test("the schema refuses a missing, blank or too long name, and other arguments", async () => {
    const f = await fixture();
    for (const [tool, args] of [
      ["checkpoint", {}],
      ["checkpoint", { name: "" }],
      ["checkpoint", { name: "  " }],
      ["checkpoint", { name: "x".repeat(65) }],
      ["undo_my_changes", { to: 1 }],
      ["list_checkpoints", { to: "x" }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      expectSchemaRefusal(await f.claude.call(tool, args));
    }
    expect(await listed(f.claude)).toEqual([]);
  });
});
