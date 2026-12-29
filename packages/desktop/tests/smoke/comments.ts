// The comment and change-feed checks of the smoke test (#65): a comment written in the window
// reaches an agent waiting for changes, and the agent's resolve updates the pin on the canvas.

import { openDocument, serializeDocument } from "@opendesign/core";
import type { WebContents } from "electron";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  live,
  openedDocument,
  openFile,
  typed,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { click, key } from "./input.ts";
import { connect, output } from "./mcp.ts";
import { NEXT_FRAMES, NODE_RECTS } from "./scripts.ts";

type Rect = [number, number, number, number];
type Waited = {
  cursor: string;
  changes: { author: unknown; comments?: { id: string; changes: string[] }[] }[];
};

/** The centre of what `selector` finds, once it shows: where a person clicks it. */
const centre = (contents: WebContents, selector: string) =>
  waitFor(`${selector} to show`, async () => {
    const at = (await contents.executeJavaScript(`(() => {
      const found = document.querySelector(${JSON.stringify(selector)});
      if (found === null || !found.checkVisibility()) return null;
      const { x, y, width, height } = found.getBoundingClientRect();
      return [x + width / 2, y + height / 2];
    })()`)) as [number, number] | null;
    return at ?? undefined;
  });
const pin = (id: string) => `[data-od-comment="${id}"]`;
const thread = async (contents: WebContents) =>
  (await contents.executeJavaScript(`(() => {
    const shown = (selector) => {
      const found = document.querySelector(selector);
      return found.checkVisibility() ? found.textContent : null;
    };
    return {
      undo: shown(".od-comment-undo"),
      gone: shown(".od-comment-gone"),
      error: shown(".od-comment-error"),
    };
  })()`)) as { undo: string | null; gone: string | null; error: string | null };

export async function commentChecks(running: RunningApp, folder: string): Promise<void> {
  const { server } = running;
  const controller = live(() => running.controller);
  const contents = live(() => running.page);
  const url = server.running ? server.url : "";

  await check(
    "a comment written in the window reaches a waiting agent; its resolve updates the pin",
    async () => {
      const path = join(folder, "comments.opendesign");
      let card = "";
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Comments" });
        const board = exec("createArtboard", { pageId, name: "Board", width: 320, height: 240 })
          .nodeId as string;
        card = exec("createNode", { parent: board, type: "Frame", tag: "div", name: "Card" })
          .nodeId as string;
        exec("setStyles", {
          nodeIds: [card],
          declarations: [
            { property: "width", value: "160px" },
            { property: "height", value: "100px" },
            { property: "background", value: "#dddddd" },
          ],
        });
      });
      assert(await openFile(running, path), "open was refused");
      await openedDocument(running);
      const agent = await connect(url, "comment-agent");
      try {
        const { cursor } = output<Waited>(await agent.call("wait_for_changes", { timeoutMs: 0 }));
        // Waits in main while the human writes in the window.
        const waiting = agent.call("wait_for_changes", { since: cursor, timeoutMs: 20_000 });
        // A check that fails before awaiting it closes the client: the call then rejects.
        waiting.catch(() => undefined);

        await contents.executeJavaScript(NEXT_FRAMES);
        const rects = (await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>;
        const rect = rects[card];
        assert(rect !== undefined, "the card is not in the scene", rects);
        await key(contents, "C");
        await click(contents, [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2]);
        await waitFor("the comment popover's field to have the focus", async () =>
          (await contents.executeJavaScript(
            `document.activeElement?.classList.contains("od-comment-field") === true`,
          )) === true
            ? true
            : undefined,
        );
        await typed(contents, "Make it wider");
        await key(contents, "Return");

        const waited = output<Waited>(await waiting);
        assertEqual(waited.changes.length, 1, "changes reported");
        const [change] = waited.changes;
        assertEqual(change?.author, { kind: "human" }, "the change's author");
        const commentId = change?.comments?.[0]?.id;
        assert(commentId !== undefined, "no comment in the change", change);
        assertEqual(change?.comments, [{ id: commentId, changes: ["created"] }], "comments");
        const { comments } = output<{ comments: Record<string, unknown>[] }>(
          await agent.call("get_comments"),
        );
        assertEqual(
          comments.map(({ nodeId, text, author, resolved }) => ({
            nodeId,
            text,
            author,
            resolved,
          })),
          [{ nodeId: card, text: "Make it wider", author: { kind: "human" }, resolved: false }],
          "the comments read back",
        );

        const pinState = `(() => {
          const pin = document.querySelector('[data-od-comment="${commentId}"]');
          return pin === null ? null : { resolved: pin.hasAttribute("data-od-resolved"), shown: !pin.hidden };
        })()`;
        // The pin is placed at the HUD's next frame: shown, not resolved yet.
        await waitFor("the pin shown, not resolved", async () => {
          const state = (await contents.executeJavaScript(pinState)) as {
            resolved: boolean;
            shown: boolean;
          } | null;
          return state?.shown === true && !state.resolved ? true : undefined;
        });

        // Claimed (#202): the pin and its thread name the agent, in the agents' color, until
        // the claim expires. Its two minutes last 1.5 s here.
        await running.inside.shortenMarks(1500);
        const claimState = async () =>
          (await contents.executeJavaScript(`(() => {
            const pin = document.querySelector('[data-od-comment="${commentId}"]');
            const note = document.querySelector(".od-comment-claim");
            return {
              color: getComputedStyle(pin).color,
              note: note.checkVisibility() ? note.textContent : null,
            };
          })()`)) as { color: string; note: string | null };
        // Sent from the panel, the comment's thread is open.
        const free = await claimState();
        assertEqual(free.note, null, "the thread before the claim");
        output(await agent.call("claim_comment", { commentId }));
        const claimed = { color: "rgb(7, 85, 182)", note: "comment-agent is working on it" };
        // Told to the page beside the answer the agent gets, not before it.
        await waitFor("the claim to show", async () => (await claimState()).note ?? undefined);
        assertEqual(await claimState(), claimed, "the claimed pin and its thread");
        await waitFor("the claim to expire", async () =>
          (await claimState()).note === null ? true : undefined,
        );
        assertEqual(await claimState(), free, "the pin and its thread once the claim expired");
        await running.inside.shortenMarks(null);

        output(await agent.call("claim_comment", { commentId }));
        output(await agent.call("reply_to_comment", { commentId, text: "Done: 240px" }));
        output(await agent.call("resolve_comment", { commentId }));
        await waitFor("the pin to show the comment resolved", async () => {
          const state = (await contents.executeJavaScript(pinState)) as {
            resolved: boolean;
          } | null;
          return state?.resolved === true ? true : undefined;
        });
        assertEqual(await claimState(), free, "the pin and its thread once resolved");

        // Saved with the document, and read back as it was.
        const flushed = await controller.flush();
        assert(flushed.ok, "the save failed", flushed);
        const reopened = openDocument(await readFile(path, "utf8"));
        assert(reopened.ok, "the saved file does not open", reopened);
        const saved = reopened.document.comments[commentId];
        assertEqual(saved?.resolved, true, "the saved comment is resolved");
        assertEqual(
          Object.values(saved?.replies ?? {}).map((reply) => reply.text),
          ["Done: 240px"],
          "the saved replies",
        );
      } finally {
        await agent.close();
      }
    },
  );

  await check(
    "a comment's thread undoes what an agent made for it, and only that; after a reopen it says it cannot",
    async () => {
      const path = join(folder, "comment-undo.opendesign");
      let board = "";
      let asked = "";
      let other = "";
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Comments" });
        board = exec("createArtboard", { pageId, name: "Board", width: 320, height: 240 })
          .nodeId as string;
        asked = exec("addComment", { nodeId: board, text: "A header?" }).commentId as string;
        other = exec("addComment", { nodeId: board, text: "Darker?" }).commentId as string;
      });
      assert(await openFile(running, path), "open was refused");
      const start = serializeDocument(await openedDocument(running));
      const agent = await connect(url, "undo-agent");
      const children = async () =>
        Object.values((await openedDocument(running)).nodes)
          .map(({ name }) => name)
          .toSorted();
      const header = async () => {
        const { transactionId } = output<{ transactionId: string }>(
          await agent.call("begin_transaction"),
        );
        for (const name of ["Title", "Subtitle"]) {
          const html = `<p data-od-name="${name}">x</p>`;
          // oxlint-disable-next-line no-await-in-loop -- one after the other
          output(await agent.call("insert_html", { parent: board, html, transactionId }));
        }
        output(await agent.call("commit_transaction", { transactionId, forComment: asked }));
      };
      try {
        await contents.executeJavaScript(NEXT_FRAMES);
        await click(contents, await centre(contents, pin(asked)));
        const idle = await thread(contents);
        assertEqual([idle.undo, idle.error], [null, null], "the thread with nothing to undo");
        await header();
        output(
          await agent.call("set_styles", {
            nodeIds: [board],
            style: "background-color: #222222",
            forComment: other,
          }),
        );
        assertEqual(await children(), ["Board", "Subtitle", "Title"], "the agent's work");
        await click(contents, await centre(contents, ".od-comment-undo"));
        await waitFor("the header to be undone", async () =>
          (await children()).length === 1 ? true : undefined,
        );
        const left = await openedDocument(running);
        assertEqual(
          left.nodes[board]?.styles["background-color"],
          "#222222",
          "the other comment's work",
        );
        assertEqual((await thread(contents)).undo, null, "the action once used");
        output(await agent.call("undo_comment_changes", { commentId: other }));
        assertEqual(serializeDocument(await openedDocument(running)), start, "all undone");

        // Changed by the user since: refused, saying what is in the way.
        await header();
        const title = Object.entries((await openedDocument(running)).nodes).find(
          ([, { name }]) => name === "Title",
        )?.[0] as string;
        const renamed = await controller.host.execute(
          "setNodeProps",
          { nodeIds: [title], name: "Mine" },
          { kind: "human" },
        );
        assert(renamed.ok, "the rename failed", renamed);
        const refused = await agent.call("undo_comment_changes", { commentId: asked });
        assertEqual(
          (refused.structuredContent as { error?: { reason: string } }).error?.reason,
          "conflict",
          "the agent's undo",
        );
        await click(contents, await centre(contents, ".od-comment-undo"));
        await centre(contents, ".od-comment-error");
        const { error } = await thread(contents);
        assert(error?.includes("“Mine” changed again since (You)"), "the refusal", error);
        assertEqual(await children(), ["Board", "Mine", "Subtitle"], "nothing undone");

        // Reopened: the history is gone, and the thread says so.
        assert((await controller.flush()).ok, "the save failed");
        assert(await closeAll(running), "the file did not close");
        assert(await openFile(running, path), "open was refused");
        await openedDocument(running);
        await contents.executeJavaScript(NEXT_FRAMES);
        await click(contents, await centre(contents, pin(asked)));
        await centre(contents, ".od-comment-gone");
        const reopened = await thread(contents);
        assertEqual(reopened.undo, null, "the action after a reopen");
        assert(reopened.gone?.includes("can no longer be undone"), "the note", reopened.gone);
        assertEqual(
          output<{ entries: number }>(
            await agent.call("undo_comment_changes", { commentId: asked }),
          ).entries,
          0,
          "the agent's undo after a reopen",
        );
      } finally {
        await agent.close();
      }
    },
  );

  await check(
    "undone from its thread, a resolved comment's work leaves the rendering it was before, and Reopen asks it again",
    async () => {
      const path = join(folder, "comment-reopen.opendesign");
      let board = "";
      let asked = "";
      let beside = "";
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Comments" });
        const size = { width: 200, height: 100 };
        board = exec("createArtboard", { pageId, name: "Board", ...size }).nodeId as string;
        beside = exec("createArtboard", { pageId, name: "Beside", ...size }).nodeId as string;
        asked = exec("addComment", { nodeId: board, text: "Darker?" }).commentId as string;
      });
      assert(await openFile(running, path), "open was refused");
      await openedDocument(running);
      const agent = await connect(url, "reopen-agent");
      const picture = async (nodeId: string) => {
        const { content } = await agent.call("screenshot", { nodeId, scale: 1 });
        const image = content.find(({ type }) => type === "image") as { data?: string } | undefined;
        assert(image?.data !== undefined, "no image", content);
        return image.data;
      };
      try {
        const before = await picture(board);
        const style = "background-color: #222222; border-radius: 20px";
        output(await agent.call("set_styles", { nodeIds: [board], style, forComment: asked }));
        output(await agent.call("reply_to_comment", { commentId: asked, text: "Done" }));
        output(await agent.call("resolve_comment", { commentId: asked }));
        assert((await picture(board)) !== before, "the work does not show");
        const painted = await controller.host.execute(
          "setStyles",
          { nodeIds: [beside], declarations: [{ property: "background-color", value: "#00ff00" }] },
          { kind: "human" },
        );
        assert(painted.ok, "the person's change failed", painted);
        const mine = await picture(beside);

        await contents.executeJavaScript(NEXT_FRAMES);
        await click(contents, await centre(contents, pin(asked)));
        await click(contents, await centre(contents, ".od-comment-undo"));
        await centre(contents, ".od-comment-reopen");
        assertEqual(await picture(board), before, "the board as it renders");
        assertEqual(await picture(beside), mine, "the person's board as it renders");
        const comment = async () => (await openedDocument(running)).comments[asked];
        const answered = await comment();
        assertEqual(answered?.resolved, true, "still resolved: nobody asked it again");
        // The offer has the keys.
        await key(contents, "Return");
        await waitFor("the comment to be open again", async () =>
          (await comment())?.resolved === false ? true : undefined,
        );
        assertEqual((await comment())?.replies, answered?.replies, "its replies");
      } finally {
        await agent.close();
      }
    },
  );
}
