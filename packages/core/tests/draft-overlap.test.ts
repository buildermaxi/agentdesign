// What a draft keeps of a layer someone else deletes (#110): its place, and the time it takes. What is made
// of it: `packages/server/tests/shared-editing.test.ts`.

import { expect, test } from "bun:test";
import { removedFrom } from "../src/draft-overlap.ts";
import { growthRatio, workspace } from "./helpers.ts";

/** A page with one board of `count` boxes. */
function wide(count: number) {
  const { doc, ok } = workspace();
  const { pageId } = ok<{ pageId: string }>("createPage", { name: "P" }).output;
  const board = { pageId, name: "Big", width: 9, height: 9 };
  const { nodeId } = ok<{ nodeId: string }>("createArtboard", board).output;
  ok("insertHtml", { parent: nodeId, html: "<div></div>".repeat(count) });
  return { doc, board: nodeId, gone: new Set(Object.keys(doc.nodes)) };
}

test("a large board that is deleted is kept in time that grows with it, not faster", () => {
  const designs = new Map([250, 2_000].map((count) => [count, wide(count)]));
  const keepBoard = (count: number) => {
    const { doc, board, gone } = designs.get(count)!;
    const [kept] = removedFrom(doc, gone, new Set([board]), null);
    expect(kept?.ids).toHaveLength(count + 1);
  };
  expect(growthRatio(keepBoard, 250, 2_000)).toBeLessThan(24);
}, 60_000);
