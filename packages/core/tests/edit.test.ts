// What a view asks for once it ran it (#267), and how its host runs it again. Both at work, on a
// link: `packages/server/tests/shared-editing.test.ts`.

import { describe, expect, test } from "bun:test";
import {
  type Author,
  computeCommand,
  applyPatches,
  createDocument,
  createIdGenerator,
  createSession,
  type Document,
  type EditCommand,
  editIds,
  executeCommand,
  type Patch,
  runEdit,
} from "../src/index.ts";
import { seededRandom } from "../src/testing.ts";
import { EDIT_IDS, editIdsAfter, recordIds, withoutRepeated } from "../src/edit.ts";

const human: Author = { kind: "human" };

function design() {
  const session = createSession({ document: createDocument(), sessionSuffix: "s" });
  const run = (name: string, input: unknown) => {
    const result = session.execute(name, input, { author: human, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as { pageId: string; nodeId: string };
  };
  const { pageId } = run("createPage", { name: "P" });
  const { nodeId: board } = run("createArtboard", { pageId, name: "B", width: 90, height: 90 });
  const { nodeId: card } = run("createNode", { parent: board, type: "Frame", tag: "div" });
  return { doc: session.document, run, board, card };
}

/** Runs `commands` on `doc` under the IDs `ids`. */
function again(doc: Document, ids: string, commands: EditCommand[], theirs: Patch[] = []) {
  return runEdit({ ids, commands }, theirs, (name, input, own) => {
    const computed = computeCommand(doc, name, input, { ids: own, author: human, time: 0 });
    if (!computed.ok) return computed;
    const applied = applyPatches(doc, computed.patches);
    if (!applied.ok) throw new Error(applied.message);
    return { ...computed, inverse: applied.inverse };
  });
}

const setLeft = (nodeId: string, value: string): EditCommand => ({
  name: "setStyles",
  input: { nodeIds: [nodeId], declarations: [{ property: "left", value }] },
  copied: [],
  created: [],
});

describe("the IDs of an edit", () => {
  test("are its own, whatever its number, and go on after those it gave", () => {
    const doc = createDocument();
    expect(createIdGenerator(editIds("view01", 36)).next(doc)).toBe("1-view0110");
    expect(editIds("view01", Number.MAX_SAFE_INTEGER)).toMatch(EDIT_IDS);
    // As long for each view: `view0` and 11 would read as `view01` and 1.
    expect(() => editIds("view0", 11)).toThrow("apart");
    expect(() => editIds("view-1", 1)).toThrow("apart");
    const made = { ...setLeft("a", "1px"), created: ["z-view011", "10-view011"] };
    expect(editIdsAfter("view011", [made, setLeft("a", "2px")]).next(doc)).toBe("11-view011");
    expect(editIdsAfter("view011", []).next(doc)).toBe("1-view011");
  });
});

const copyOf = (nodeId: string, copied: string[], created: string[]): EditCommand => ({
  name: "duplicateNodes",
  input: { nodeIds: [nodeId] },
  copied,
  created,
});

describe("an edit run again", () => {
  test("makes the same nodes, and what follows is on them", () => {
    const { doc, card } = design();
    const commands = [copyOf(card, [card], ["1-view011"]), setLeft("1-view011", "7px")];
    expect(again(doc, "view011", commands)).toMatchObject({ ok: true });
    expect(doc.nodes["1-view011"]?.styles.left).toBe("7px");
  });

  test("is a conflict when it would copy other nodes, or create others", () => {
    const { doc, run, card } = design();
    const { nodeId: inner } = run("createNode", { parent: card, type: "Frame", tag: "div" });
    for (const command of [
      copyOf(card, [card], ["1-view011"]),
      copyOf(card, [inner, card], ["1-view011", "2-view011"]),
      copyOf(card, [card, inner], ["1-view011"]),
    ]) {
      expect(again(doc, "view011", [command])).toMatchObject({ ok: false, reason: "conflict" });
    }
  });

  test("is a conflict with what wrote the same thing, or what holds it, and with nothing else", () => {
    const { card, board } = design();
    const edit = [setLeft(card, "7px")];
    const over = (path: string[]) =>
      again(design().doc, "view011", edit, [{ op: "update", path, value: "1px" }]);
    expect(over(["nodes", card, "styles", "left"])).toMatchObject({ reason: "conflict" });
    expect(over(["nodes", card])).toMatchObject({ reason: "conflict" });
    expect(over(["nodes", card, "styles", "top"])).toMatchObject({ ok: true });
    expect(over(["nodes", board, "styles", "left"])).toMatchObject({ ok: true });
  });

  test("says which command fails", () => {
    const { doc } = design();
    const failed = again(doc, "view011", [setLeft("gone", "7px")]);
    expect(failed).toMatchObject({ ok: false, reason: "rejected" });
    expect(failed).toMatchObject({ message: expect.stringMatching(/^setStyles: /) });
  });
});

const clone = (id: string) => `<od-clone node="${id}"></od-clone>`;

test("a copy made again is refused, or gives each ID to a copy of the same node", () => {
  const outcomes = { made: 0, refused: 0 };
  for (let seed = 1; seed <= 300; seed++) {
    const random = seededRandom(seed);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
    const { doc, run, board, card } = design();
    // A tree of frames, each with a name of its own.
    const frames = [board, card];
    for (let i = 0; i < 6; i++) {
      const node = { parent: pick(frames), type: "Frame", tag: "div", name: `F${i}` };
      frames.push(run("createNode", node).nodeId);
    }
    run("setNodeProps", { nodeIds: [card], name: "Card" });
    const [a, b] = [pick(frames), pick(frames)];
    const command = pick([
      { name: "duplicateNodes", input: { nodeIds: [board] } },
      {
        name: "insertHtml",
        input: { parent: board, html: `<div>${clone(a)}<p>Between</p>${clone(b)}</div>` },
      },
    ]);
    const make = (on: Document, commands: EditCommand[] | null) => {
      const recorded = recordIds(createIdGenerator("view011"));
      const ran =
        commands === null
          ? executeCommand(on, command.name, command.input, { ids: recorded.ids })
          : again(on, "view011", commands);
      const names = recorded.given.map((id) => on.nodes[id]?.name);
      return { ran, names, copied: recorded.copied, created: recorded.given };
    };
    const view = structuredClone(doc);
    const first = make(view, null);
    expect(first.ran.ok).toBe(true);
    // Someone else moves nodes of the original about.
    for (let i = pick([0, 1, 2]); i > 0; i--) {
      const move = { nodeIds: [pick(frames.slice(1))], parent: pick(frames), index: pick([0, 1]) };
      // One into itself is refused, and moves nothing.
      executeCommand(doc, "moveNodes", move, { ids: createIdGenerator("agent") });
    }
    const { copied, created } = first;
    const second = make(doc, [{ ...command, copied, created }]);
    outcomes[second.ran.ok ? "made" : "refused"]++;
    if (!second.ran.ok) continue;
    expect({ seed, names: created.map((id) => doc.nodes[id]?.name) }).toEqual({
      seed,
      names: first.names,
    });
  }
  expect(Math.min(outcomes.made, outcomes.refused)).toBeGreaterThan(50);
});

test("of the moves of a drag, the last one is left; what is on other things stays", () => {
  const moves = [
    setLeft("a", "1px"),
    setLeft("b", "1px"),
    setLeft("a", "2px"),
    setLeft("a", "3px"),
  ];
  expect(withoutRepeated(moves)).toEqual([setLeft("b", "1px"), setLeft("a", "3px")]);
  const text = (value: string) => ({
    ...setLeft("a", ""),
    name: "setText",
    input: { nodeId: "a", text: value },
  });
  expect(withoutRepeated([text("H"), setLeft("a", "1px"), text("Hi")])).toEqual([
    setLeft("a", "1px"),
    text("Hi"),
  ]);
  // Each of these makes a node.
  const made = { name: "createNode", input: { parent: "a" }, copied: [], created: ["1-x"] };
  const both = [made, made];
  expect(withoutRepeated(both)).toBe(both);
});

const entries = (as: ("gesture" | "command" | "merged")[], authors: Author[] = []) => {
  const session = createSession({ document: createDocument(), sessionSuffix: "s" });
  for (const [i, one] of as.entries()) {
    session.beginGesture({ author: authors[i] ?? human, time: i * 10_000 });
    session.execute("createPage", { name: "P" }, { author: authors[i] ?? human, time: 0 });
    session.commitGesture(one === "gesture" ? undefined : one);
  }
  let count = 0;
  while (session.undo().ok) count++;
  return count;
};

describe("a command made elsewhere, kept as one", () => {
  test("joins the one before it when it says so, whatever the time, and never a gesture", () => {
    expect(entries(["command", "merged", "merged"])).toBe(1);
    expect(entries(["command", "command"])).toBe(2);
    expect(entries(["gesture", "merged", "merged"])).toBe(2);
    expect(entries(["command", "gesture", "merged"])).toBe(3);
    expect(entries(["merged"])).toBe(1);
    expect(entries(["command", "merged"], [{ kind: "agent", id: "a" }, human])).toBe(2);
  });

  test("after an undo, nothing joins what is left", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "s" });
    const command = (as: "command" | "merged") => {
      session.beginGesture({ author: human, time: 0 });
      session.execute("createPage", { name: "P" }, { author: human, time: 0 });
      session.commitGesture(as);
    };
    command("command");
    command("command");
    session.undo();
    command("merged");
    session.undo();
    expect(Object.keys(session.document.pages)).toHaveLength(1);
  });
});
