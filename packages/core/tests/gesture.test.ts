import { describe, expect, test } from "bun:test";
import {
  type Author,
  createDocument,
  CommandExpired,
  createSession,
  serializeDocument,
  type Session,
  validateDocument,
} from "../src/index.ts";
import { chance, generate, int, pickCommand } from "../src/testing.ts";
import { seededRandom } from "./helpers.ts";

const human: Author = { kind: "human" };
const agent: Author = { kind: "agent", id: "a" };

function session(): Session {
  return createSession({ document: createDocument(), sessionSuffix: "g" });
}

function addPage(s: Session, time: number, author: Author = human): string {
  const result = s.execute("createPage", { name: `P${time}` }, { author, time });
  if (!result.ok) throw new Error(result.message);
  return result.output.pageId;
}

function countEntries(s: Session): number {
  let count = 0;
  while (s.undo().ok) count++;
  while (s.redo().ok);
  return count;
}

describe("gestures", () => {
  test("a committed gesture is one history entry, however long it ran", () => {
    const s = session();
    const start = serializeDocument(s.document);
    s.beginGesture({ author: human, time: 0 });
    // Seconds apart: without the gesture, these would be five entries.
    for (let i = 0; i < 5; i++) addPage(s, i * 1000);
    expect(s.canUndo).toBe(false);
    const ended = s.commitGesture();
    expect(ended).toMatchObject({ patches: [], changed: true });
    // Every change it made, in order, as one batch: what the change feed summarizes.
    expect(ended.committed.map(({ op, path }) => [op, path[0]])).toEqual(
      Array.from({ length: 5 }, () => ["add", "pages"]),
    );
    expect(s.gesture).toBeNull();
    expect(Object.keys(s.document.pages)).toHaveLength(5);
    expect(countEntries(s)).toBe(1);
    s.undo();
    expect(serializeDocument(s.document)).toBe(start);
  });

  test("a cancelled gesture leaves the document and the history exactly as before", () => {
    const s = session();
    addPage(s, 0);
    s.undo();
    const before = serializeDocument(s.document);
    s.beginGesture({ author: human, time: 1000 });
    addPage(s, 1000);
    addPage(s, 1100);
    const ended = s.cancelGesture();
    expect(ended.changed).toBe(false);
    expect(ended.committed).toEqual([]);
    expect(ended.patches.map((patch) => patch.op)).toEqual(["remove", "remove"]);
    expect(serializeDocument(s.document)).toBe(before);
    // The redo stack was not cleared by the cancelled gesture.
    expect(s.canRedo).toBe(true);
    expect(s.canUndo).toBe(false);
  });

  test("a gesture that changed nothing adds no entry and keeps redo", () => {
    const s = session();
    addPage(s, 0);
    s.undo();
    s.beginGesture({ author: human, time: 1000 });
    expect(s.commitGesture()).toEqual({ patches: [], changed: false, committed: [] });
    expect(s.canUndo).toBe(false);
    expect(s.canRedo).toBe(true);
  });

  test("a committed gesture never merges with the entry before or after it", () => {
    const s = session();
    addPage(s, 0);
    s.beginGesture({ author: human, time: 10 });
    addPage(s, 10);
    s.commitGesture();
    addPage(s, 20);
    expect(countEntries(s)).toBe(3);
  });

  test("committing clears the redo stack", () => {
    const s = session();
    addPage(s, 0);
    s.undo();
    s.beginGesture({ author: human, time: 1000 });
    addPage(s, 1000);
    s.commitGesture();
    expect(s.canRedo).toBe(false);
  });

  test("undo or redo during a gesture cancels it and does nothing else", () => {
    for (const action of ["undo", "redo"] as const) {
      const s = session();
      addPage(s, 0);
      addPage(s, 1000);
      s.undo();
      const before = serializeDocument(s.document);
      s.beginGesture({ author: human, time: 2000 });
      addPage(s, 2000);
      const result = s[action]();
      expect(result).toMatchObject({ ok: true, patches: [{ op: "remove" }] });
      expect(s.gesture).toBeNull();
      expect(serializeDocument(s.document)).toBe(before);
      expect(s.canUndo).toBe(true);
      expect(s.canRedo).toBe(true);
    }
  });

  test("another author cannot run a command inside the gesture", () => {
    const s = session();
    s.beginGesture({ author: human, time: 0 });
    addPage(s, 0);
    const before = serializeDocument(s.document);
    expect(() => addPage(s, 10, agent)).toThrow(/another author/);
    expect(serializeDocument(s.document)).toBe(before);
    s.commitGesture();
    // Once it ended, the agent's command runs.
    addPage(s, 20, agent);
    expect(countEntries(s)).toBe(2);
  });

  test("one gesture at a time, and only an open gesture ends", () => {
    const s = session();
    expect(() => s.commitGesture()).toThrow();
    expect(() => s.cancelGesture()).toThrow();
    s.beginGesture({ author: human, time: 0 });
    expect(() => s.beginGesture({ author: human, time: 0 })).toThrow();
    expect(() => s.beginGesture({ author: null as never, time: 0 })).toThrow(TypeError);
    s.cancelGesture();
    expect(() => s.beginGesture({ author: human, time: Number.NaN })).toThrow(TypeError);
    expect(s.gesture).toBeNull();
  });

  test("the committed document leaves the open gesture's changes out", () => {
    const s = session();
    addPage(s, 0);
    const before = serializeDocument(s.document);
    expect(s.committedDocument()).toBe(s.document);
    s.beginGesture({ author: human, time: 1000 });
    expect(s.committedDocument()).toBe(s.document);
    addPage(s, 1000);
    const committed = s.committedDocument();
    expect(committed).not.toBe(s.document);
    expect(serializeDocument(committed)).toBe(before);
    expect(Object.keys(s.document.pages)).toHaveLength(2);
    s.commitGesture();
    expect(s.committedDocument()).toBe(s.document);
  });

  test("random gestures among plain commands: valid throughout, and undo restores the start", () => {
    for (const seed of [5, 17, 301, 4242]) {
      const rng = seededRandom(seed);
      const s = session();
      const start = serializeDocument(s.document);
      let time = 0;
      for (let step = 0; step < 200; step++) {
        time += int(rng, 400);
        if (s.gesture === null && chance(rng, 0.1)) {
          s.beginGesture({ author: human, time });
          const before = serializeDocument(s.document);
          const steps = 1 + int(rng, 6);
          for (let i = 0; i < steps; i++) {
            const name = pickCommand(rng);
            s.execute(name, generate(name, s.document, rng), { author: human, time: time + i });
          }
          if (chance(rng, 0.3)) {
            s.cancelGesture();
            expect(serializeDocument(s.document)).toBe(before);
          } else {
            const entries = s.canUndo;
            const ended = s.commitGesture();
            if (ended.changed) {
              s.undo();
              expect(serializeDocument(s.document)).toBe(before);
              s.redo();
            } else {
              expect(s.canUndo).toBe(entries);
            }
          }
        } else if (chance(rng, 0.05)) {
          s.undo();
        } else {
          const name = pickCommand(rng);
          s.execute(name, generate(name, s.document, rng), { author: human, time });
        }
        const valid = validateDocument(s.document);
        if (!valid.ok) throw new Error(`seed ${seed}, step ${step}: invalid document`);
      }
      while (s.canUndo) s.undo();
      expect(serializeDocument(s.document)).toBe(start);
    }
  });
});

describe("a command its caller no longer wants", () => {
  test("is refused after it is computed and before it changes anything", () => {
    const s = session();
    addPage(s, 0);
    const before = serializeDocument(s.document);
    let asked = 0;
    expect(() =>
      s.execute(
        "createPage",
        { name: "Late" },
        {
          author: agent,
          time: 10_000,
          stillWanted: () => {
            asked++;
            return false;
          },
        },
      ),
    ).toThrow(CommandExpired);
    expect(asked).toBe(1);
    expect(serializeDocument(s.document)).toBe(before);
    expect(countEntries(s)).toBe(1);
    // Still wanted: it runs as any other.
    const ran = s.execute(
      "createPage",
      { name: "On time" },
      { author: agent, time: 20_000, stillWanted: () => true },
    );
    expect(ran.ok).toBe(true);
  });
});
