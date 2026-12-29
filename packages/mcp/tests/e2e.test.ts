import { getChildren, serializeDocument, validateDocument } from "@opendesign/core";
import { expect, test } from "bun:test";
import type { FoundNode, TreeEntry } from "../src/index.ts";
import { buildWalletCard } from "../src/testing.ts";
import { connect, memoryFixture, output } from "./helpers.ts";

test("end to end over HTTP: an agent builds the milestone 1 card, uses every baseline tool, then everything is undone", async () => {
  const { session, host, canvas } = memoryFixture();
  const empty = serializeDocument(session.document);
  const connection = await connect(host, { name: "e2e-agent" });
  try {
    const { client, call } = connection;
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(43);
    const { guide } = output<{ guide: string }>(await call("get_guide"));
    expect(guide).toContain("### Properties");

    const { pageId, board, card, title, amount, send, cancel } = await buildWalletCard(
      async (tool, args) => output(await call(tool, args)),
    );
    expect(session.document.nodes[cancel]).toBeUndefined();

    const { node: sendNode } = output<{ node: Record<string, unknown> }>(
      await call("get_node", { nodeId: send }),
    );
    const footer = session.document.relations[send]?.parent as string;
    expect(sendNode).toMatchObject({
      text: "Send",
      parent: footer,
      index: getChildren(session.document, footer).indexOf(send),
      styles: {
        "background-color": "var(--brand)",
        color: "#fff",
        "padding-top": "12px",
        "padding-right": "24px",
      },
    });
    // The footer is a flex container: the whitespace between its buttons makes no node, so Send
    // is its only child once Cancel is deleted.
    expect(sendNode.index).toBe(0);
    expect(sendNode.styles).not.toHaveProperty("border-top-left-radius");
    expect(session.document.nodes[title]).toMatchObject({ text: "Send BTC" });

    // The rest of the baseline: search, read several, duplicate, rename and hide, replace with
    // clones, pages and tokens.
    const find = async (args: Record<string, unknown>) =>
      output<{ matches: FoundNode[]; total: number }>(await call("find_nodes", args));
    expect((await find({ name: "send", type: "Text" })).matches.map((m) => m.id)).toEqual([send]);
    expect((await find({ token: "--brand" })).matches.map((m) => m.id)).toEqual([send]);
    const { nodes } = output<{ nodes: { id: string }[] }>(
      await call("get_node", { nodeIds: [title, send] }),
    );
    expect(nodes.map((node) => node.id)).toEqual([title, send]);

    const { nodeIds: copies } = output<{ nodeIds: string[] }>(
      await call("duplicate_nodes", { nodeIds: [card] }),
    );
    const [copy = ""] = copies;
    expect(getChildren(session.document, board)).toEqual([card, copy]);
    output(await call("set_node_props", { nodeIds: [copy], name: "Card · draft", hidden: true }));
    expect(session.document.nodes[copy]).toMatchObject({ name: "Card · draft", hidden: true });

    const [copiedAmount] = (await find({ name: "Amount", under: copy })).matches;
    if (!copiedAmount) throw new Error("No Amount in the copy.");
    const replaced = output<{ nodeIds: string[]; diagnostics: unknown[]; deleted: string[] }>(
      await call("insert_html", {
        replace: copiedAmount.id,
        html:
          `<div data-od-name="Amounts" style="display: flex; flex-direction: column">` +
          `<od-clone node="${amount}"/><od-clone node="${amount}"/></div>`,
      }),
    );
    expect(replaced.diagnostics).toEqual([]);
    expect(replaced.deleted).toEqual([copiedAmount.id]);
    const amounts = await find({ name: "Amount", under: replaced.nodeIds[0] });
    // Each copy, and its label, a Text named after its text "Amount" (#129).
    expect(amounts.matches.map((m) => [m.name, m.type])).toEqual([
      ["Amount", "Frame"],
      ["Amount", "Text"],
      ["Amount", "Frame"],
      ["Amount", "Text"],
    ]);

    const { pageId: drafts } = output<{ pageId: string }>(
      await call("create_page", { name: "Drafts" }),
    );
    output(await call("rename_page", { pageId: drafts, name: "Archive" }));
    output(await call("move_page", { pageId: drafts, index: 0 }));
    const { pages } = output<{ pages: TreeEntry[] }>(await call("get_tree"));
    expect(pages.map((page) => [page.id, page.name])).toEqual([
      [drafts, "Archive"],
      [pageId, "Wallet"],
    ]);
    output(await call("duplicate_nodes", { nodeIds: [copy], parent: drafts }));
    // Variants: copies of an artboard side by side, compared, one kept.
    const { nodeIds: variants } = output<{ nodeIds: string[] }>(
      await call("create_variants", { artboardId: board, count: 2, names: ["Bold", "Calm"] }),
    );
    expect(getChildren(session.document, pageId)).toEqual([board, ...variants]);
    output(await call("delete_nodes", { nodeIds: variants.slice(1) }));
    expect(getChildren(session.document, pageId)).toEqual([board, ...variants.slice(0, 1)]);
    const removed = output<{ deletedCount: number }>(await call("delete_page", { pageId: drafts }));
    expect(removed.deletedCount).toBeGreaterThan(10);
    expect(session.document.pages[drafts]).toBeUndefined();

    output(await call("set_token", { name: "--gap", type: "dimension", value: "4px" }));
    output(await call("delete_token", { name: "--gap" }));

    // Modes and aliases: a dark mode where the ink is light, through an alias.
    output(await call("rename_mode", { name: "default", newName: "light" }));
    output(await call("add_mode", { name: "dark" }));
    output(await call("add_mode", { name: "brand" }));
    output(await call("move_mode", { name: "brand", index: 0 }));
    output(await call("delete_mode", { name: "light" }));
    output(await call("move_mode", { name: "dark", index: 0 }));
    output(await call("set_token", { name: "--paper", type: "color", value: "#f9fafb" }));
    output(await call("set_token", { name: "--ink", type: "color", value: "var(--paper)" }));
    expect(output(await call("get_tokens"))).toEqual({
      modes: ["dark", "brand"],
      tokens: [
        {
          name: "--brand",
          type: "color",
          value: "#f7931a",
          values: { dark: "#f7931a", brand: "#f7931a" },
        },
        {
          name: "--ink",
          type: "color",
          value: "var(--paper)",
          values: { dark: "var(--paper)", brand: "#111827" },
          aliases: { dark: "--paper" },
          resolved: { dark: "#f9fafb", brand: "#111827" },
        },
        {
          name: "--paper",
          type: "color",
          value: "#f9fafb",
          values: { dark: "#f9fafb", brand: "#f9fafb" },
        },
      ],
    });

    // What the user sees and selects: renderer state, outside the document and its history.
    output(await call("start_working_on_nodes", { nodeIds: [card] }));
    expect([...canvas.working]).toEqual([["e2e-agent", [card]]]);
    canvas.selection = [send];
    const { nodes: selected } = output<{ nodes: TreeEntry[] }>(await call("get_selection"));
    expect(selected.map((node) => node.name)).toEqual(["Send"]);
    output(await call("finish_working_on_nodes"));
    expect(canvas.working.size).toBe(0);

    // A request of the user's: claimed while the agent works on it, then free.
    const asked = await host.execute(
      "addComment",
      { nodeId: card, text: "Wider" },
      { kind: "human" },
    );
    if (!asked.ok) throw new Error(asked.message);
    const { commentId } = asked.output;
    output(await call("claim_comment", { commentId }));
    expect(await host.claims()).toEqual({
      ok: true,
      claims: [{ commentId, agent: "e2e-agent" }],
    });
    // What it does for the request is undone alone.
    const unasked = serializeDocument(session.document);
    output(
      await call("set_styles", {
        nodeIds: [card],
        style: "width: 999px",
        forComment: commentId,
      }),
    );
    expect(serializeDocument(session.document)).not.toBe(unasked);
    expect(output(await call("undo_comment_changes", { commentId }))).toMatchObject({ entries: 1 });
    expect(serializeDocument(session.document)).toBe(unasked);
    for (let i = 0; i < 2; i++) expect(session.undo().ok).toBe(true);
    output(await call("release_comment", { commentId }));
    expect(await host.claims()).toEqual({ ok: true, claims: [] });
    expect(session.undo().ok).toBe(true);

    const valid = validateDocument(session.document);
    expect(valid.ok ? [] : valid.errors).toEqual([]);

    // The agent tries something, and goes back to where it was before.
    const built = serializeDocument(session.document);
    const { checkpointId } = output<{ checkpointId: string }>(
      await call("checkpoint", { name: "Card done" }),
    );
    output(await call("delete_nodes", { nodeIds: [card] }));
    expect(output(await call("undo_my_changes", { to: checkpointId }))).toMatchObject({
      entries: 1,
    });
    expect(serializeDocument(session.document)).toBe(built);
    expect(output(await call("list_checkpoints"))).toMatchObject({
      checkpoints: [{ id: checkpointId, name: "Card done", entries: 0 }],
    });

    // The agent takes back all of its work in one call: the document is empty again.
    const undone = output<{ entries: number; olderDropped: boolean }>(
      await call("undo_my_changes"),
    );
    expect(undone.entries).toBeGreaterThan(10);
    expect(undone.olderDropped).toBe(false);
    expect(serializeDocument(session.document)).toBe(empty);
    // One undo step, which the user can take back.
    expect(session.undo().ok).toBe(true);
    expect(serializeDocument(session.document)).toBe(built);
  } finally {
    await connection.close();
  }

  while (session.canUndo) expect(session.undo().ok).toBe(true);
  expect(serializeDocument(session.document)).toBe(empty);
});
