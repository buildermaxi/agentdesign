import { describe, expect, test } from "bun:test";
import {
  applyPatches,
  type Author,
  CommandExpired,
  createDocument,
  createSession,
  MERGE_WINDOW_MS,
  type Patch,
  serializeDocument,
  type Session,
  validateDocument,
} from "../src/index.ts";
import { chance, generate, int, pickCommand, seededRandom } from "../src/testing.ts";
import { cloneDocument } from "./helpers.ts";

const human: Author = { kind: "human" };
const A: Author = { kind: "agent", id: "a" };
const B: Author = { kind: "agent", id: "b" };

/**
 * A page with three frames and two comments, all the human's. `run` moves the clock on by `step`
 * ms: a second by default, so that nothing merges unless a test wants it to.
 */
function bench({ historyLimit }: { historyLimit?: number } = {}) {
  const session = createSession({
    document: createDocument(),
    sessionSuffix: "u",
    ...(historyLimit === undefined ? {} : { historyLimit }),
  });
  let time = 0;
  function run<O = Record<string, unknown>>(
    author: Author,
    name: string,
    input: unknown,
    forComment?: string,
    step = 1000,
  ): O {
    time += step;
    const result = session.execute(name, input, { author, time, forComment });
    if (!result.ok) throw new Error(`${name} failed (${result.reason}): ${result.message}`);
    return result.output as O;
  }
  const { pageId } = run<{ pageId: string }>(human, "createPage", { name: "P" });
  const frame = (name: string) =>
    run<{ nodeId: string }>(human, "createNode", {
      parent: pageId,
      type: "Frame",
      tag: "div",
      name,
      position: { x: 0, y: 0 },
    }).nodeId;
  const [n, m, o] = [frame("n"), frame("m"), frame("o")];
  const comment = (nodeId: string, text: string) =>
    run<{ commentId: string }>(human, "addComment", { nodeId, text }).commentId;
  const [c1, c2] = [comment(n, "Red?"), comment(m, "Wider?")];
  const style = (
    author: Author,
    nodeId: string,
    property: string,
    value: string,
    forComment?: string,
    step?: number,
  ) =>
    run(
      author,
      "setStyles",
      { nodeIds: [nodeId], declarations: [{ property, value }] },
      forComment,
      step,
    );
  const styles = (nodeId: string) => session.document.nodes[nodeId]!.styles;
  const undo = (commentId: string, author: Author = human) =>
    session.undoComment({ author, commentId, time: (time += 1000) });
  const undoAuthor = (author: Author) => session.undoAuthor({ author, time: (time += 1000) });
  const text = () => serializeDocument(session.document);
  return { session, run, style, styles, undo, undoAuthor, text, pageId, n, m, o, c1, c2 };
}

describe("the tag of an entry", () => {
  test.each([50, 0])(
    "two comments worked on alternately, %d ms apart: undoing one leaves the other's",
    (step) => {
      const b = bench();
      b.style(A, b.n, "color", "red", b.c1);
      b.style(A, b.m, "width", "10px", b.c2, step);
      b.style(A, b.n, "height", "20px", b.c1, step);
      b.style(A, b.m, "height", "30px", b.c2, step);
      expect(b.undo(b.c1)).toMatchObject({
        ok: true,
        entries: 2,
        changes: [{ kind: "node", id: b.n, change: "changed" }],
        olderDropped: false,
      });
      expect(b.styles(b.n)).toEqual({});
      expect(b.styles(b.m)).toEqual({ width: "10px", height: "30px" });
      expect(b.session.commentChanges(b.c2)).toEqual({ entries: 2, olderDropped: false });
    },
  );

  test("entries merge within one comment only: not with another's, nor with work for none", () => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    b.style(A, b.n, "height", "20px", b.c1, 50);
    expect(b.session.commentChanges(b.c1).entries).toBe(1);
    b.style(A, b.o, "color", "blue", undefined, 50);
    b.style(A, b.o, "height", "20px", undefined, 50);
    b.style(A, b.n, "width", "20px", b.c1, 50);
    expect(b.session.commentChanges(b.c1).entries).toBe(2);
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 2 });
    expect(b.styles(b.n)).toEqual({});
    expect(b.styles(b.o)).toEqual({ color: "blue", height: "20px" });
  });

  test("a write for a comment the document lacks is refused: nothing changes", () => {
    const b = bench();
    const before = b.text();
    const input = { name: "Q" };
    for (const forComment of ["zz-u", b.n, "__proto__", ""]) {
      const refused = b.session.execute("createPage", input, { author: A, time: 1e6, forComment });
      expect(refused).toMatchObject({ ok: false, reason: "invalid-input" });
      expect(!refused.ok && refused.message).toContain(`\`${forComment}\` is not a comment`);
    }
    expect(b.text()).toBe(before);
  });

  test("a gesture has no tag", () => {
    const b = bench();
    b.session.beginGesture({ author: human, time: 0 });
    expect(() =>
      b.session.execute(
        "createPage",
        { name: "Q" },
        { author: human, time: 1e6, forComment: b.c1 },
      ),
    ).toThrow("gesture");
    expect(() => b.session.undoComment({ author: human, time: 1e6, commentId: b.c1 })).toThrow(
      "gesture",
    );
  });

  test("a block is tagged as a whole, and undone as one", () => {
    const b = bench();
    const staged = createSession({
      document: cloneDocument(b.session.document),
      sessionSuffix: "t",
    });
    const patches = ["One", "Two"].flatMap((name) => {
      const result = staged.execute("createPage", { name }, { author: A, time: 0 });
      if (!result.ok) throw new Error(result.message);
      return result.patches;
    });
    const before = b.text();
    expect(
      b.session.applyBlock(patches, { author: A, time: 1e6, forComment: "zz-u" }),
    ).toMatchObject({ ok: false, reason: "unknown-comment" });
    expect(b.text()).toBe(before);
    expect(b.session.applyBlock(patches, { author: A, time: 1e6, forComment: b.c1 }).ok).toBe(true);
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 1, changes: [{}, {}] });
    expect(b.text()).toBe(before);
  });
});

describe("undoComment", () => {
  test("one entry of the human's, which Undo and Redo move over", () => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    const done = b.text();
    b.undo(b.c1);
    const undone = b.text();
    expect(b.session.commentChanges(b.c1).entries).toBe(0);
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 0, changes: [], patches: [] });
    expect(b.session.undo().ok).toBe(true);
    expect(b.text()).toBe(done);
    // Undone, it offers the same again.
    expect(b.session.commentChanges(b.c1).entries).toBe(1);
    expect(b.session.redo().ok).toBe(true);
    expect(b.text()).toBe(undone);
    expect(b.session.commentChanges(b.c1).entries).toBe(0);
  });

  test("an entry the human undid is no longer one to undo, and is again once redone", () => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    b.session.undo();
    expect(b.session.commentChanges(b.c1).entries).toBe(0);
    b.session.redo();
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 1 });
  });

  test("the human's undoes every agent's work for the comment, an agent's only its own", () => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    b.style(B, b.n, "height", "20px", b.c1);
    expect(b.undo(b.c1, B)).toMatchObject({ ok: true, entries: 1 });
    expect(b.styles(b.n)).toEqual({ color: "red" });
    b.style(B, b.n, "height", "30px", b.c1);
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 2 });
    expect(b.styles(b.n)).toEqual({});
  });

  test.each([
    ["the human", human, undefined],
    ["another agent", B, undefined],
    ["the same agent, for another comment", A, "c2"],
    ["the same agent, for none", A, undefined],
  ] as const)("a later change by %s is a conflict: nothing changes", (_, author, tag) => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    b.style(A, b.n, "height", "20px", b.c1);
    b.style(author, b.n, "color", "blue", tag === undefined ? undefined : b.c2);
    const before = b.text();
    for (const caller of [human, A]) {
      const result = b.undo(b.c1, caller);
      expect(result).toMatchObject({
        ok: false,
        reason: "conflict",
        conflicts: [{ kind: "node", id: b.n, by: [author] }],
      });
      expect(!result.ok && result.message).toStartWith("Nothing was undone");
    }
    expect(b.text()).toBe(before);
  });

  test("the same agent filled, for another comment, a node made for this one: a conflict", () => {
    const b = bench();
    const { nodeId: box } = b.run<{ nodeId: string }>(
      A,
      "createNode",
      { parent: b.n, type: "Frame", tag: "div", name: "box" },
      b.c1,
    );
    const { nodeId: inside } = b.run<{ nodeId: string }>(
      A,
      "createNode",
      { parent: box, type: "Frame", tag: "div", name: "inside" },
      b.c2,
    );
    const before = b.text();
    expect(b.undo(b.c1)).toMatchObject({
      ok: false,
      conflicts: [{ kind: "node", id: inside, by: [A] }],
    });
    expect(b.text()).toBe(before);
    // That one undone, nothing is in the way any more.
    expect(b.undo(b.c2)).toMatchObject({ ok: true, entries: 1 });
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 1 });
    expect(Object.hasOwn(b.session.document.nodes, box)).toBe(false);
  });

  test("an undo and what it undid are no later change, whoever made them", () => {
    const b = bench();
    b.style(A, b.n, "color", "green");
    b.style(A, b.n, "color", "red", b.c1);
    b.style(B, b.n, "color", "blue", b.c2);
    expect(b.undo(b.c1)).toMatchObject({ ok: false, reason: "conflict" });
    expect(b.undoAuthor(B)).toMatchObject({ ok: true, entries: 1 });
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 1 });
    expect(b.styles(b.n).color).toBe("green");
    // What the human undid for a comment is neither undone twice nor in the agent's way.
    expect(b.undoAuthor(A)).toMatchObject({ ok: true, entries: 1 });
    expect(b.styles(b.n)).toEqual({});
  });

  test("a checkpoint counts no change the human undid for a comment", () => {
    const b = bench();
    const point = b.session.checkpoint({ author: A, time: 1e6, name: "x" });
    b.style(A, b.n, "color", "red", b.c1);
    b.style(A, b.m, "color", "red");
    b.undo(b.c1);
    expect(b.session.checkpoints(A)).toMatchObject([{ id: point, entries: 1 }]);
    expect(b.session.undoAuthor({ author: A, time: 2e6, to: point })).toMatchObject({
      ok: true,
      entries: 1,
    });
    expect(b.styles(b.m)).toEqual({});
  });

  test("a comment the document lacks is refused, a deleted one too", () => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    expect(b.undo("zz-u")).toMatchObject({ ok: false, reason: "unknown-comment" });
    b.run(human, "deleteComment", { commentId: b.c1 });
    expect(b.undo(b.c1, A)).toMatchObject({ ok: false, reason: "unknown-comment" });
    expect(b.styles(b.n)).toEqual({ color: "red" });
    // Its deletion undone, its changes are there to undo again.
    b.session.undo();
    expect(b.undo(b.c1, A)).toMatchObject({ ok: true, entries: 1 });
  });

  test("an undo whose caller stopped waiting is never applied", () => {
    const b = bench();
    b.style(A, b.n, "color", "red", b.c1);
    const before = b.text();
    const ask = (wanted: boolean) =>
      b.session.undoComment({ author: A, time: 1e6, commentId: b.c1, stillWanted: () => wanted });
    expect(() => ask(false)).toThrow(CommandExpired);
    expect(b.text()).toBe(before);
    expect(ask(true)).toMatchObject({ ok: true, entries: 1 });
  });

  test("refuses a bad author or time", () => {
    const b = bench();
    const meta = { author: A, time: 0, commentId: b.c1 };
    expect(() => b.session.undoComment({ ...meta, author: { kind: "x" } as never })).toThrow(
      TypeError,
    );
    expect(() => b.session.undoComment({ ...meta, time: Number.NaN })).toThrow(TypeError);
  });

  test("refuses a call without its comment, which would undo the work for none", () => {
    const b = bench();
    b.style(A, b.n, "color", "red");
    const before = b.text();
    const ask = { author: A, time: 1e6 };
    expect(() => b.session.undoComment(ask as never)).toThrow(TypeError);
    expect(() => b.session.undoComment({ ...ask, commentId: 1 as never })).toThrow(TypeError);
    expect(b.text()).toBe(before);
  });
});

/** A and B each change `n` for comment 1, then `count` other entries push them out. */
function pushedOut(count: number) {
  const b = bench({ historyLimit: 4 });
  b.style(A, b.n, "color", "red", b.c1);
  b.style(B, b.n, "height", "20px", b.c1);
  for (let i = 0; i < count; i++) b.run(human, "createPage", { name: `${i}` });
  return b;
}

describe("changes past the history's limit", () => {
  test("some left: the others can be undone, and it says so, to each agent about its own", () => {
    const b = pushedOut(3);
    expect(b.session.commentChanges(b.c1)).toEqual({ entries: 1, olderDropped: true });
    expect(b.session.commentChanges(b.c2)).toEqual({ entries: 0, olderDropped: false });
    expect(b.undo(b.c1, B)).toMatchObject({ ok: true, entries: 1, olderDropped: false });
    expect(b.undo(b.c1, A)).toMatchObject({ ok: true, entries: 0, olderDropped: true });
    expect(b.styles(b.n)).toEqual({ color: "red" });
  });

  test("all left: nothing to undo", () => {
    const b = pushedOut(4);
    expect(b.session.commentChanges(b.c1)).toEqual({ entries: 0, olderDropped: true });
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 0, olderDropped: true });
  });

  test("one undone before it left does not count, unless the human undoes that undo", () => {
    const b = bench({ historyLimit: 2 });
    b.style(A, b.n, "color", "red", b.c1);
    b.run(human, "createPage", { name: "Q" });
    // The undo's own entry pushes A's out.
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 1, olderDropped: false });
    expect(b.session.commentChanges(b.c1)).toEqual({ entries: 0, olderDropped: false });
    expect(b.undoAuthor(A)).toMatchObject({ ok: true, entries: 0, olderDropped: false });
    b.session.undo();
    expect(b.styles(b.n)).toEqual({ color: "red" });
    expect(b.session.commentChanges(b.c1)).toEqual({ entries: 0, olderDropped: true });
    // Left behind for its author too, though the human made the undo.
    expect(b.undoAuthor(A)).toMatchObject({ ok: true, entries: 0, olderDropped: true });
  });

  test("undone, redone and undone again, the undo of one that left says each time what is so", () => {
    const b = bench({ historyLimit: 2 });
    b.style(A, b.n, "color", "red", b.c1);
    b.run(human, "createPage", { name: "Q" });
    b.undo(b.c1);
    for (const color of ["red", undefined, "red", undefined]) {
      expect((color === undefined ? b.session.redo() : b.session.undo()).ok).toBe(true);
      expect(b.styles(b.n).color).toBe(color);
      const olderDropped = color !== undefined;
      expect(b.session.commentChanges(b.c1)).toEqual({ entries: 0, olderDropped });
      expect(b.undoAuthor(A)).toMatchObject({ ok: true, entries: 0, olderDropped });
    }
  });

  test("redoing that undo forgets no other change that left", () => {
    const b = bench({ historyLimit: 1 });
    b.style(A, b.n, "color", "red", b.c1);
    b.style(A, b.n, "height", "20px", b.c1);
    expect(b.undo(b.c1)).toMatchObject({ ok: true, entries: 1, olderDropped: true });
    b.session.undo();
    b.session.redo();
    expect(b.styles(b.n)).toEqual({ color: "red" });
    expect(b.session.commentChanges(b.c1)).toEqual({ entries: 0, olderDropped: true });
  });
});

type Change = { author: Author; forComment: string | undefined; patches: Patch[] };

/**
 * Random commands by two agents and the human, for two comments or none, with undos of every kind
 * among them, Undo and Redo included.
 */
function scenario(seed: number): "ok" | "conflict" {
  const rng = seededRandom(seed);
  const b = bench();
  const session: Session = b.session;
  for (let i = 0; i < 4; i++) {
    const name = pickCommand(rng);
    session.execute(name, generate(name, session.document, rng), { author: human, time: 1e6 + i });
  }
  // The seeding may have deleted them.
  if (![b.c1, b.c2].every((id) => Object.hasOwn(session.document.comments, id))) return "ok";
  const start = cloneDocument(session.document);
  /**
   * The changes standing after each entry of the history since `start`, in order: an undo takes out
   * those it undid, and is none itself. Undo goes back one, and Redo takes it from `redone`.
   */
  const states: Change[][] = [[]];
  let redone: Change[][] = [];
  const standing = () => states.at(-1) as Change[];
  const enter = (changes: Change[]) => {
    states.push(changes);
    redone = [];
  };
  /** The entry the next command may merge into. */
  let last = null as { author: Author; forComment: string | undefined; time: number } | null;
  let time = 2e6;
  const steps = 2 + int(rng, 18);
  for (let step = 0; step < steps; step++) {
    time += chance(rng, 0.4) ? int(rng, 200) : 1000;
    const author = ([A, A, B, B, human] as const)[int(rng, 4)] as Author;
    const forComment = [b.c1, b.c2, undefined][int(rng, 3)];
    if (chance(rng, 0.15)) {
      if (chance(rng, 0.6)) {
        if (states.length === 1) continue;
        expect(session.undo().ok).toBe(true);
        redone.push(states.pop() as Change[]);
      } else {
        const next = redone.pop();
        expect(session.redo().ok).toBe(next !== undefined);
        if (next === undefined) continue;
        states.push(next);
      }
      last = null;
      continue;
    }
    if (chance(rng, 0.12)) {
      const commentId = chance(rng, 0.5) ? b.c1 : b.c2;
      const by = chance(rng, 0.5) ? human : author;
      const undone = session.undoComment({ author: by, time, commentId });
      if (!undone.ok || undone.entries === 0) continue;
      enter(
        standing().filter(
          (entry) => entry.forComment !== commentId || (by.kind === "agent" && entry.author !== by),
        ),
      );
      last = null;
      continue;
    }
    if (chance(rng, 0.06)) {
      // An agent's: the human's would take the setup back too, comments included.
      const agent = chance(rng, 0.5) ? A : B;
      const undone = session.undoAuthor({ author: agent, time });
      if (!undone.ok || undone.entries === 0) continue;
      enter(standing().filter((entry) => entry.author !== agent));
      last = null;
      continue;
    }
    const name = pickCommand(rng);
    if (name === "deleteComment") continue;
    const result = session.execute(name, generate(name, session.document, rng), {
      author,
      time,
      forComment,
    });
    if (!result.ok || result.patches.length === 0) continue;
    const changes = [...standing(), { author, forComment, patches: result.patches }];
    const merges =
      last?.author === author &&
      last.forComment === forComment &&
      time - last.time <= MERGE_WINDOW_MS;
    if (merges) states.pop();
    enter(changes);
    last = { author, forComment, time };
  }
  const before = serializeDocument(session.document);
  const context = `seed ${seed}`;
  const result = session.undoComment({ author: human, time: time + 1000, commentId: b.c1 });
  if (!result.ok) {
    expect(result.reason, context).toBe("conflict");
    expect(serializeDocument(session.document), context).toBe(before);
    return "conflict";
  }
  const replayed = cloneDocument(start);
  for (const { patches, forComment } of standing()) {
    if (forComment !== b.c1) expect(applyPatches(replayed, patches).ok, context).toBe(true);
  }
  expect(validateDocument(session.document).ok, context).toBe(true);
  expect(serializeDocument(session.document), context).toBe(serializeDocument(replayed));
  if (result.entries > 0) {
    expect(session.undo().ok, context).toBe(true);
    expect(serializeDocument(session.document), context).toBe(before);
    expect(session.redo().ok, context).toBe(true);
    expect(serializeDocument(session.document), context).toBe(serializeDocument(replayed));
  }
  return "ok";
}

test("undoComment, property: the rest of the work is kept, or it is a conflict and nothing changes", () => {
  const outcomes = { ok: 0, conflict: 0 };
  for (let seed = 1; seed <= 600; seed++) outcomes[scenario(seed)]++;
  expect(outcomes.ok).toBeGreaterThan(30);
  expect(outcomes.conflict).toBeGreaterThan(30);
});
