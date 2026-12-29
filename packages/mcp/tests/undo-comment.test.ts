import { type Author, createDocument, createSession, HISTORY_LIMIT } from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import { createMemoryHost, createTransactions, TOOLS } from "../src/index.ts";
import {
  canonical,
  connect,
  type Connection,
  expectSchemaRefusal,
  manualClock,
  memoryFixture,
  openDocuments,
  output,
  toolError,
} from "./helpers.ts";

const human: Author = { kind: "human" };

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

/** Page "P" with artboard "Board", and two comments on it, the human's; agents `claude`, `codex`. */
async function fixture() {
  const f = memoryFixture();
  const run = async <O>(name: Parameters<typeof f.host.execute>[0], input: unknown) => {
    const result = await f.host.execute(name, input, human);
    if (!result.ok) throw new Error(result.message);
    return result.output as O;
  };
  const { pageId } = await run<{ pageId: string }>("createPage", { name: "P" });
  const { nodeId: board } = await run<{ nodeId: string }>("createArtboard", {
    pageId,
    name: "Board",
    width: 100,
    height: 100,
  });
  const comment = async (text: string) =>
    (await run<{ commentId: string }>("addComment", { nodeId: board, text })).commentId;
  const first = await comment("Red?");
  const second = await comment("A header?");
  const transactions = createTransactions();
  const claude = await connect(f.host, { name: "claude", transactions });
  const codex = await connect(f.host, { name: "codex", transactions });
  open.push(claude, codex);
  const styles = () => f.session.document.nodes[board]?.styles ?? {};
  const pages = () => Object.values(f.session.document.pages).map(({ name }) => name);
  return { ...f, run, board, first, second, claude, codex, styles, pages };
}

describe("forComment and undo_comment_changes", () => {
  test("every write that can do the work takes `forComment`, commit_transaction too; no other tool", async () => {
    const { claude } = await fixture();
    const { tools } = await claude.client.listTools();
    const takes = tools
      .filter(({ inputSchema }) => Object.hasOwn(inputSchema.properties ?? {}, "forComment"))
      .map(({ name }) => name);
    const listed = new Set(tools.map(({ name }) => name));
    const writes = TOOLS.filter(
      ({ name, transaction, annotations }) =>
        listed.has(name) && transaction === "staged" && !annotations.readOnlyHint,
    ).map(({ name }) => name);
    expect(writes).toContain("insert_html");
    // What an agent says in the thread is not work for an undo to take back.
    const talk = ["reply_to_comment", "resolve_comment"];
    expect(writes).toEqual(expect.arrayContaining(talk));
    const work = writes.filter((name) => !talk.includes(name));
    expect(takes.toSorted()).toEqual([...work, "commit_transaction"].toSorted());
  });

  test("a reply and a resolve are refused a `forComment`: the undo leaves the thread as it is, even reopened", async () => {
    const f = await fixture();
    const set = { nodeIds: [f.board], style: "color: red", forComment: f.first };
    output(await f.claude.call("set_styles", set));
    const reply = { commentId: f.first, text: "Done" };
    const resolve = { commentId: f.first };
    for (const [name, args] of [
      ["reply_to_comment", reply],
      ["resolve_comment", resolve],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expectSchemaRefusal(await f.claude.call(name, { ...args, forComment: f.first }));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      output(await f.claude.call(name, args));
    }
    await f.run("replyToComment", { commentId: f.first, text: "Blue, rather" });
    await f.run("resolveComment", { commentId: f.first, resolved: false });
    const undone = await f.host.undoComment(human, f.first);
    expect(undone).toMatchObject({ ok: true, entries: 1 });
    expect(f.styles()).not.toHaveProperty("color");
    const { replies } = f.session.document.comments[f.first]!;
    expect(Object.values(replies).map(({ text }) => text)).toEqual(["Done", "Blue, rather"]);
  });

  test("says the comment is still resolved once its work is undone, and leaves its thread alone", async () => {
    const f = await fixture();
    const work = { nodeIds: [f.board], style: "color: red", forComment: f.first };
    const undo = { commentId: f.first };
    output(await f.claude.call("set_styles", work));
    output(await f.claude.call("reply_to_comment", { ...undo, text: "Done" }));
    output(await f.claude.call("resolve_comment", undo));
    const thread = structuredClone(f.session.document.comments[f.first]);
    expect(output(await f.claude.call("undo_comment_changes", undo))).toMatchObject({
      entries: 1,
      stillResolved: true,
    });
    expect(f.session.document.comments[f.first]).toEqual(thread as never);
    // Nothing left to undo: there is nothing to ask again about it.
    expect(output(await f.claude.call("undo_comment_changes", undo))).not.toHaveProperty(
      "stillResolved",
    );
    // Reopened, then done and undone once more: it is open already.
    output(await f.claude.call("resolve_comment", { ...undo, resolved: false }));
    output(await f.claude.call("set_styles", work));
    expect(output(await f.claude.call("undo_comment_changes", undo))).not.toHaveProperty(
      "stillResolved",
    );
    // One refused says why, and nothing of the comment.
    output(await f.claude.call("set_styles", work));
    output(await f.claude.call("resolve_comment", undo));
    await f.run("setStyles", {
      nodeIds: [f.board],
      declarations: [{ property: "color", value: "blue" }],
    });
    const refused = toolError(await f.claude.call("undo_comment_changes", undo));
    expect(refused).toMatchObject({ kind: "undo", reason: "conflict" });
    expect(refused).not.toHaveProperty("stillResolved");
    expect(f.session.document.comments[f.first]?.resolved).toBe(true);
  });

  test("undoes the caller's work for one comment, and says what it touched", async () => {
    const f = await fixture();
    output(
      await f.claude.call("set_styles", {
        nodeIds: [f.board],
        style: "color: red",
        forComment: f.first,
      }),
    );
    const { nodeIds } = output<{ nodeIds: string[] }>(
      await f.claude.call("insert_html", {
        parent: f.board,
        html: "<h1>Hi</h1>",
        forComment: f.second,
      }),
    );
    output(
      await f.codex.call("set_styles", {
        nodeIds: [f.board],
        style: "opacity: 0.5",
        forComment: f.first,
      }),
    );
    expect(output(await f.claude.call("undo_comment_changes", { commentId: f.first }))).toEqual({
      entries: 1,
      changes: [{ kind: "node", id: f.board, change: "changed" }],
      changeCount: 1,
      olderDropped: false,
    });
    expect(f.styles()).not.toHaveProperty("color");
    expect(f.styles()).toHaveProperty("opacity", "0.5");
    expect(Object.hasOwn(f.session.document.nodes, nodeIds[0]!)).toBe(true);
    // Asked again: nothing left.
    expect(
      output(await f.claude.call("undo_comment_changes", { commentId: f.first })),
    ).toMatchObject({ entries: 0 });
  });

  test("two comments worked on at the same moment stay apart", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "m" });
    const at = { author: human, time: 0 };
    const page = session.execute("createPage", { name: "P" }, at);
    if (!page.ok) throw new Error(page.message);
    const board = session.execute(
      "createArtboard",
      { pageId: page.output.pageId, name: "B", width: 1, height: 1 },
      at,
    );
    if (!board.ok) throw new Error(board.message);
    const { nodeId } = board.output;
    const ids = ["a", "b"].map((text) => {
      const added = session.execute("addComment", { nodeId, text }, at);
      if (!added.ok) throw new Error(added.message);
      return added.output.commentId;
    });
    const agent = await connect(createMemoryHost(session, manualClock().now));
    open.push(agent);
    for (const [name, forComment] of [
      ["1a", ids[0]],
      ["2a", ids[1]],
      ["1b", ids[0]],
      ["2b", ids[1]],
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      output(await agent.call("create_page", { name, forComment }));
    }
    expect(output(await agent.call("undo_comment_changes", { commentId: ids[0] }))).toMatchObject({
      entries: 2,
    });
    expect(Object.values(session.document.pages).map(({ name }) => name)).toEqual([
      "P",
      "2a",
      "2b",
    ]);
  });

  test("a later change, the user's or the caller's own, is a conflict: nothing is undone", async () => {
    const f = await fixture();
    const set = (style: string, forComment?: string) =>
      f.claude.call("set_styles", {
        nodeIds: [f.board],
        style,
        ...(forComment === undefined ? {} : { forComment }),
      });
    output(await set("color: red", f.first));
    output(await set("color: blue", f.second));
    const before = canonical(f.session);
    expect(
      toolError(await f.claude.call("undo_comment_changes", { commentId: f.first })),
    ).toMatchObject({
      kind: "undo",
      reason: "conflict",
      conflicts: [{ kind: "node", id: f.board, by: [{ kind: "agent", id: "claude" }] }],
    });
    expect(canonical(f.session)).toBe(before);
    await f.run("setStyles", {
      nodeIds: [f.board],
      declarations: [{ property: "color", value: "green" }],
    });
    expect(
      toolError(await f.claude.call("undo_comment_changes", { commentId: f.second })),
    ).toMatchObject({ reason: "conflict", conflicts: [{ by: [human] }] });
  });

  test("an unknown comment: the write changes nothing, nor does the undo", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const write = toolError(await f.claude.call("create_page", { name: "x", forComment: "zz-m" }));
    expect(write).toMatchObject({ kind: "command", reason: "invalid-input" });
    expect(write.message).toContain("forComment: `zz-m`");
    expect(
      toolError(await f.claude.call("undo_comment_changes", { commentId: "zz-m" })),
    ).toMatchObject({ kind: "undo", reason: "unknown-comment" });
    expect(canonical(f.session)).toBe(before);
  });

  test("says when older changes left the history", async () => {
    const f = await fixture();
    output(await f.claude.call("create_page", { name: "x", forComment: f.first }));
    for (let i = 0; i < HISTORY_LIMIT; i++) {
      f.session.execute("createPage", { name: "y" }, { author: human, time: i * 1000 });
    }
    expect(
      output(await f.claude.call("undo_comment_changes", { commentId: f.first })),
    ).toMatchObject({ entries: 0, olderDropped: true });
    const { tools } = await f.claude.client.listTools();
    const { description } = tools.find(({ name }) => name === "undo_comment_changes") ?? {};
    expect(description).toContain("while the file stays open");
    expect(description).toContain(`last ${HISTORY_LIMIT} entries`);
  });

  test("a call with no `file` goes to the open document that has the comment", async () => {
    const files = ["a", "b"].map((name) => {
      const session = createSession({ document: createDocument(), sessionSuffix: name });
      let now = 0;
      const host = createMemoryHost(session, () => (now += 1000));
      const path = `/work/${name}.opendesign`;
      return { session, host, file: { path, document: name, lastSave: null } };
    });
    const { session, host } = files[1]!;
    const page = await host.execute("createPage", { name: "P" }, human);
    if (!page.ok) throw new Error(page.message);
    const { pageId } = page.output;
    const board = { pageId, name: "B", width: 1, height: 1 };
    const made = await host.execute("createArtboard", board, human);
    if (!made.ok) throw new Error(made.message);
    const added = await host.execute(
      "addComment",
      { nodeId: made.output.nodeId, text: "?" },
      human,
    );
    if (!added.ok) throw new Error(added.message);
    const { commentId } = added.output;
    const agent = await connect(openDocuments(files).documents);
    open.push(agent);
    expect(
      output(await agent.call("create_page", { name: "Q", forComment: commentId })),
    ).toMatchObject({ file: "/work/b.opendesign" });
    expect(Object.keys(session.document.pages)).toHaveLength(2);
    expect(output(await agent.call("undo_comment_changes", { commentId }))).toMatchObject({
      entries: 1,
      file: "/work/b.opendesign",
    });
  });

  test("the schema refuses a missing or wrong ID", async () => {
    const f = await fixture();
    expectSchemaRefusal(await f.claude.call("undo_comment_changes"));
    expectSchemaRefusal(await f.claude.call("undo_comment_changes", { commentId: 1 }));
    expectSchemaRefusal(await f.claude.call("create_page", { name: "x", forComment: 1 }));
    expectSchemaRefusal(await f.claude.call("get_tree", { forComment: f.first }));
  });
});

const begin = async (agent: Connection) =>
  output<{ transactionId: string }>(await agent.call("begin_transaction")).transactionId;

describe("a transaction made for a comment", () => {
  test("is undone as one; a later change of the user makes it a conflict", async () => {
    const f = await fixture();
    const commit = async (names: string[]) => {
      const transactionId = await begin(f.claude);
      for (const name of names) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        output(await f.claude.call("create_page", { name, transactionId }));
      }
      output(await f.claude.call("commit_transaction", { transactionId, forComment: f.first }));
    };
    await commit(["1", "2"]);
    expect(f.pages()).toEqual(["P", "1", "2"]);
    expect(
      output(await f.claude.call("undo_comment_changes", { commentId: f.first })),
    ).toMatchObject({ entries: 1 });
    expect(f.pages()).toEqual(["P"]);

    await commit(["3", "4"]);
    const [pageId] = Object.entries(f.session.document.pages).find(([, { name }]) => name === "4")!;
    await f.run("renamePage", { pageId, name: "User's" });
    expect(
      toolError(await f.claude.call("undo_comment_changes", { commentId: f.first })),
    ).toMatchObject({ reason: "conflict", conflicts: [{ kind: "page", id: pageId, by: [human] }] });
    expect(f.pages()).toEqual(["P", "3", "User's"]);
  });

  test("a staged write with `forComment` is refused, pointing to the commit", async () => {
    const f = await fixture();
    const transactionId = await begin(f.claude);
    const refused = toolError(
      await f.claude.call("create_page", { name: "x", transactionId, forComment: f.first }),
    );
    expect(refused).toMatchObject({ kind: "transaction", reason: "comment-on-commit" });
    expect(refused.message).toContain("commit_transaction");
    expect(output(await f.claude.call("get_transaction_diff", { transactionId }))).toMatchObject({
      diff: { pages: { added: [] } },
    });
  });

  test("a commit for an unknown comment changes nothing and can be asked again", async () => {
    const f = await fixture();
    const transactionId = await begin(f.claude);
    output(await f.claude.call("create_page", { name: "x", transactionId }));
    expect(
      toolError(await f.claude.call("commit_transaction", { transactionId, forComment: "zz-m" })),
    ).toMatchObject({ kind: "transaction", reason: "unknown-comment" });
    expect(f.pages()).toEqual(["P"]);
    output(await f.claude.call("commit_transaction", { transactionId, forComment: f.second }));
    expect(f.session.commentChanges(f.second)).toEqual({ entries: 1, olderDropped: false });
  });
});
