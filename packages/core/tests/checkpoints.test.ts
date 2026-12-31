import { describe, expect, test } from "bun:test";
import {
  applyPatches,
  type Author,
  createDocument,
  createSession,
  type Document,
  isCheckpointName,
  MAX_CHECKPOINT_NAME_LENGTH,
  MAX_CHECKPOINTS,
  MERGE_WINDOW_MS,
  type Patch,
  serializeDocument,
  validateDocument,
} from "../src/index.ts";
import { chance, generate, int, pickCommand, seededRandom } from "../src/testing.ts";
import { cloneDocument } from "./helpers.ts";

const human: Author = { kind: "human" };
const A: Author = { kind: "agent", id: "a" };
const B: Author = { kind: "agent", id: "b" };

/** A session whose clock moves on by a second per call, unless a call says otherwise. */
function bench(historyLimit?: number) {
  const session = createSession({
    document: createDocument(),
    sessionSuffix: "c",
    ...(historyLimit === undefined ? {} : { historyLimit }),
  });
  let time = 0;
  const page = (author: Author, name: string, after = 1000) => {
    const meta = { author, time: (time += after) };
    const result = session.execute("createPage", { name }, meta);
    if (!result.ok) throw new Error(result.message);
    return result.output.pageId;
  };
  const rename = (author: Author, pageId: string, name: string) => {
    const meta = { author, time: (time += 1000) };
    const result = session.execute("renamePage", { pageId, name }, meta);
    if (!result.ok) throw new Error(result.message);
  };
  const point = (author: Author, name = "point", after = 1000) =>
    session.checkpoint({ author, time: (time += after), name });
  const undo = (author: Author, to?: string) =>
    session.undoAuthor({ author, time: (time += 1000), ...(to === undefined ? {} : { to }) });
  const pages = () =>
    Object.values(session.document.pages)
      .map(({ name }) => name)
      .toSorted()
      .join(" ");
  const entries = (author: Author) => session.checkpoints(author).map((each) => each.entries);
  return { session, page, rename, point, undo, pages, entries };
}

describe("undoAuthor to a checkpoint", () => {
  test("undoes the changes after it and keeps those before, as one entry (acceptance)", () => {
    const { session, page, point, undo, pages } = bench();
    page(A, "1");
    page(A, "2");
    const to = point(A);
    page(A, "3");
    page(A, "4");
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 2, olderDropped: false });
    expect(pages()).toBe("1 2");
    // The human takes the undo back in one step.
    expect(session.undo().ok).toBe(true);
    expect(pages()).toBe("1 2 3 4");
    session.redo();
    // Without `to`: the rest, and not again what is undone already.
    expect(undo(A)).toMatchObject({ ok: true, entries: 2 });
    expect(pages()).toBe("");
  });

  test.each([1, 0])("a write %d ms after it, within the merge window, lands after it", (after) => {
    const { page, point, undo, pages } = bench();
    page(A, "1");
    const to = point(A, "point", after);
    page(A, "2", after);
    page(A, "3", MERGE_WINDOW_MS);
    // Those two still merge with each other.
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("1");
  });

  test("setting one leaves the document and Redo as they are", () => {
    const { session, page, point } = bench();
    page(A, "1");
    page(human, "2");
    session.undo();
    const before = serializeDocument(session.document);
    point(A);
    expect(serializeDocument(session.document)).toBe(before);
    expect(session.redo().ok).toBe(true);
  });

  test("others' changes after it stay; one on the same thing is a conflict", () => {
    const { session, page, rename, point, undo, pages, entries } = bench();
    const mine = page(A, "1");
    const to = point(A);
    page(A, "2");
    page(human, "theirs");
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("1 theirs");

    const again = point(A);
    rename(A, mine, "1b");
    rename(human, mine, "1c");
    const before = serializeDocument(session.document);
    expect(undo(A, again)).toMatchObject({
      ok: false,
      reason: "conflict",
      conflicts: [{ kind: "page", id: mine, by: [human] }],
    });
    expect(serializeDocument(session.document)).toBe(before);
    expect(entries(A)).toEqual([1, 1]);
  });

  test("a conflict before it does not stop it", () => {
    const { page, rename, point, undo, pages } = bench();
    const mine = page(A, "1");
    rename(human, mine, "human's");
    const to = point(A);
    page(A, "2");
    expect(undo(A)).toMatchObject({ ok: false, reason: "conflict" });
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("human's");
  });

  test("before any change of its author, it goes back to nothing of theirs", () => {
    const { page, point, undo, pages } = bench();
    page(human, "theirs");
    const to = point(A);
    page(A, "1");
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("theirs");
  });

  test("several points: back to the last, then to the first", () => {
    const { page, point, undo, pages, entries } = bench();
    page(A, "1");
    const first = point(A);
    page(A, "2");
    const second = point(A);
    page(A, "3");
    expect(entries(A)).toEqual([2, 1]);
    expect(undo(A, second)).toMatchObject({ ok: true, entries: 1 });
    expect(entries(A)).toEqual([1, 0]);
    page(A, "4");
    expect(undo(A, first)).toMatchObject({ ok: true, entries: 2 });
    expect(pages()).toBe("1");
    expect(entries(A)).toEqual([0, 0]);
  });
});

describe("what moved around the point", () => {
  test("changes an earlier undo took back already: nothing to do", () => {
    const { session, page, point, undo, pages } = bench();
    page(A, "1");
    const to = point(A);
    page(A, "2");
    undo(A);
    const before = serializeDocument(session.document);
    expect(undo(A, to)).toEqual({
      ok: true,
      entries: 0,
      changes: [],
      changeCount: 0,
      patches: [],
      olderDropped: false,
    });
    expect(serializeDocument(session.document)).toBe(before);
    // Only what came after that undo counts: what it took back, "1" included, stays undone.
    page(A, "3");
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("");
  });

  test("changes the user undid are not undone again; redone, they are", () => {
    const { session, page, point, undo, pages, entries } = bench();
    page(A, "1");
    const to = point(A);
    page(A, "2");
    page(A, "3");
    session.undo();
    expect(entries(A)).toEqual([1]);
    session.redo();
    expect(entries(A)).toEqual([2]);
    session.undo();
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("1");
  });

  test("its own entry undone by the user, it stays after it: later changes only", () => {
    const { session, page, point, undo, pages } = bench();
    page(A, "1");
    page(A, "2");
    const to = point(A);
    session.undo();
    page(A, "3");
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("1");
  });

  test("its own entry undone then redone, it stays after it", () => {
    const { session, page, point, undo, pages } = bench();
    page(A, "1");
    page(A, "2");
    const to = point(A);
    page(A, "3");
    for (let i = 0; i < 3; i++) session.undo();
    for (let i = 0; i < 3; i++) session.redo();
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("1 2");
  });

  test("set while a change is undone, that change redone comes after it", () => {
    const { session, page, point, undo, pages } = bench();
    page(A, "1");
    page(A, "2");
    session.undo();
    const to = point(A);
    session.redo();
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1 });
    expect(pages()).toBe("1");
  });
});

describe("a checkpoint that cannot be gone back to", () => {
  test("an unknown or another author's one is refused with its reason, nothing changes", () => {
    const { session, page, point, undo } = bench();
    const theirs = point(B);
    page(A, "1");
    const before = serializeDocument(session.document);
    for (const [to, reason] of [
      ["checkpoint-9-c", "unknown-checkpoint"],
      ["", "unknown-checkpoint"],
      [theirs, "foreign-checkpoint"],
    ] as const) {
      expect(undo(A, to)).toEqual({ ok: false, reason, message: expect.any(String) });
    }
    expect(serializeDocument(session.document)).toBe(before);
  });

  test("another session's ID is never one of this session's", () => {
    const other = createSession({ document: createDocument(), sessionSuffix: "d" });
    const { point, undo } = bench();
    point(A);
    const to = other.checkpoint({ author: A, time: 0, name: "x" });
    expect(undo(A, to)).toMatchObject({ ok: false, reason: "unknown-checkpoint" });
  });

  test("`expired` once the entry it follows left the history", () => {
    const { session, page, point, undo, pages } = bench(3);
    page(A, "1");
    const to = point(A);
    page(A, "2");
    page(A, "3");
    expect(session.checkpoints(A)).not.toMatchObject([{ expired: true }]);
    page(human, "4");
    expect(undo(A, to)).toMatchObject({ ok: false, reason: "expired" });
    expect(pages()).toBe("1 2 3 4");
    expect(session.checkpoints(A)).toMatchObject([{ id: to, expired: true }]);
  });

  test("set before any change, it expires with the first change after it", () => {
    const { page, point, undo, pages } = bench(2);
    page(A, "0");
    page(human, "1");
    page(human, "2");
    // "0" left the history before the point: it is before it.
    const to = point(A);
    page(human, "3");
    page(human, "4");
    page(A, "5");
    expect(undo(A, to)).toMatchObject({ ok: true, entries: 1, olderDropped: false });
    expect(pages()).toBe("0 1 2 3 4");

    const late = bench(2);
    const start = late.point(A);
    for (const name of ["1", "2", "3"]) late.page(A, name);
    expect(late.undo(A, start)).toMatchObject({ ok: false, reason: "expired" });
  });

  test("past the limit, the oldest is dropped, whoever set it", () => {
    const { session, point, undo } = bench();
    const first = point(B);
    const second = point(A);
    for (let i = 2; i < MAX_CHECKPOINTS; i++) point(A);
    expect(session.holds([first])).toEqual([first]);
    point(A);
    expect(session.checkpoints(B)).toEqual([]);
    expect(undo(B, first)).toMatchObject({ ok: false, reason: "unknown-checkpoint" });
    expect(session.checkpoints(A)).toHaveLength(MAX_CHECKPOINTS);
    expect(undo(A, second)).toMatchObject({ ok: true, entries: 0 });
  });
});

test("`checkpoints` lists its author's, oldest first", () => {
  const { session, page, point } = bench();
  page(A, "1");
  const first = point(A, "one");
  point(B, "not A's");
  page(B, "2");
  page(A, "3");
  const second = point(A, "two");
  expect(session.checkpoints(A)).toEqual([
    { id: first, name: "one", time: 2000, entries: 1 },
    { id: second, name: "two", time: 6000, entries: 0 },
  ]);
});

test("`holds` knows the document's IDs and the checkpoints', in the order asked", () => {
  const { session, page, point } = bench();
  const pageId = page(A, "1");
  const to = point(A);
  expect(session.holds([to, "x", pageId])).toEqual([to, pageId]);
});

test("refuses a bad author, time or name, and waits for a gesture", () => {
  const { session } = bench();
  const set = (meta: object) => () =>
    session.checkpoint({ author: A, time: 0, name: "x", ...meta } as never);
  expect(set({ author: { kind: "x" } })).toThrow(TypeError);
  expect(set({ time: Number.NaN })).toThrow(TypeError);
  expect(set({ name: " " })).toThrow(TypeError);
  expect(() => session.checkpoints({ kind: "x" } as never)).toThrow(TypeError);
  session.beginGesture({ author: human, time: 0 });
  expect(set({})).toThrow("gesture");
});

test("a name has 1 to 64 characters, not only spaces", () => {
  const longest = "x".repeat(MAX_CHECKPOINT_NAME_LENGTH);
  expect(["a", "Two cards, dark", longest].map(isCheckpointName)).toEqual([true, true, true]);
  expect(["", " \n", `${longest}x`, 1, null].some(isCheckpointName)).toBe(false);
});

/**
 * Two agents write anywhere in a document; `A` also sets checkpoints and goes back, to one or
 * altogether. Then `A` goes back to a random point: the document is as it was there, with `B`'s
 * changes since replayed, or (`conflict`) as it was before. Unless an undo in between went further
 * back than the point: what it took back stays undone.
 */
function scenario(seed: number): "ok" | "conflict" | "crossed" {
  const rng = seededRandom(seed);
  const context = `seed ${seed}`;
  const session = createSession({ document: createDocument(), sessionSuffix: "p" });
  let time = 0;
  const write = (author: Author): Patch[] => {
    time += chance(rng, 0.3) ? int(rng, 200) : 1000;
    const name = pickCommand(rng);
    const result = session.execute(name, generate(name, session.document, rng), { author, time });
    return result.ok ? result.patches : [];
  };
  for (let i = 0; i < 10; i++) write(human);
  const start = serializeDocument(session.document);
  const humanEntries = countUndos(session);

  type Saved = { id: string; doc: Document; theirs: Patch[]; crossed: boolean };
  const saved: Saved[] = [];
  const save = () => {
    const id = session.checkpoint({ author: A, time, name: "p" });
    saved.push({ id, doc: cloneDocument(session.document), theirs: [], crossed: false });
  };
  save();
  for (let step = 0, steps = 4 + int(rng, 14); step < steps; step++) {
    if (chance(rng, 0.2)) save();
    else if (chance(rng, 0.15)) {
      const to = chance(rng, 0.8) ? int(rng, saved.length - 1) : undefined;
      const id = to === undefined ? {} : { to: (saved[to] as Saved).id };
      const undone = session.undoAuthor({ author: A, time: (time += 1000), ...id });
      if (undone.ok && undone.entries > 0) {
        for (const each of saved.slice(to === undefined ? 0 : to + 1)) each.crossed = true;
      }
    } else if (chance(rng, 0.35)) {
      const patches = write(B);
      for (const each of saved) each.theirs.push(...patches);
    } else write(A);
  }

  const target = saved[int(rng, saved.length - 1)] as Saved;
  const before = serializeDocument(session.document);
  const listed = session.checkpoints(A).find(({ id }) => id === target.id);
  const result = session.undoAuthor({ author: A, time: time + 1000, to: target.id });
  expect(validateDocument(session.document).ok, context).toBe(true);
  if (!result.ok) {
    expect(result.reason, context).toBe("conflict");
    expect(serializeDocument(session.document), context).toBe(before);
    return "conflict";
  }
  expect(result.entries, context).toBe(listed?.entries as number);
  if (!target.crossed) {
    const expected = cloneDocument(target.doc);
    expect(applyPatches(expected, target.theirs).ok, context).toBe(true);
    expect(serializeDocument(session.document), context).toBe(serializeDocument(expected));
  }
  // The history still fits the document: undone one by one, it gives back the start.
  while (countUndos(session) > humanEntries) session.undo();
  expect(serializeDocument(session.document), context).toBe(start);
  return target.crossed ? "crossed" : "ok";
}

/** How many entries the history holds: all undone, then redone. */
function countUndos(session: ReturnType<typeof createSession>): number {
  let count = 0;
  while (session.undo().ok) count++;
  for (let i = 0; i < count; i++) session.redo();
  return count;
}

test("property: back to a random point, others' work is kept, or it is a conflict", () => {
  const outcomes = { ok: 0, conflict: 0, crossed: 0 };
  for (let seed = 1; seed <= 200; seed++) outcomes[scenario(seed)]++;
  expect(outcomes.ok).toBeGreaterThan(20);
  expect(outcomes.conflict).toBeGreaterThan(5);
  expect(outcomes.crossed).toBeGreaterThan(5);
}, 60_000);
