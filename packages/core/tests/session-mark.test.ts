import { describe, expect, test } from "bun:test";
import {
  type Author,
  createDocument,
  createSession,
  serializeDocument,
  type Session,
} from "../src/index.ts";
import {
  chance,
  generate,
  int,
  pick,
  pickCommand,
  type Rng,
  seededRandom,
} from "../src/testing.ts";

const HUMAN: Author = { kind: "human" };
const AUTHORS: Author[] = [HUMAN, { kind: "agent", id: "a" }, { kind: "agent", id: "b" }];

/** One change, as whoever holds the session could make it, and the time after it. */
function change(session: Session, rng: Rng, time: number): number {
  const author = pick(rng, AUTHORS) as Author;
  const roll = rng();
  const next = time + (chance(rng, 0.4) ? int(rng, 200) : 1000);
  if (roll < 0.12) session.undo();
  else if (roll < 0.2) session.redo();
  else if (roll < 0.28) session.undoAuthor({ author, time: next });
  else if (roll < 0.34) session.checkpoint({ author, time: next, name: "Here" });
  else if (roll < 0.4) {
    const commentId = pick(rng, Object.keys(session.document.comments));
    if (commentId !== undefined) session.undoComment({ author, time: next, commentId });
  } else {
    const name = pickCommand(rng);
    const forComment = chance(rng, 0.3)
      ? pick(rng, Object.keys(session.document.comments))
      : undefined;
    session.execute(name, generate(name, session.document, rng), {
      author,
      time: next,
      forComment,
    });
  }
  return next;
}

/** A session after `steps` changes: the same one each time it is asked for. */
function played(seed: number, steps: number) {
  const rng = seededRandom(seed);
  const session = createSession({
    document: createDocument(),
    sessionSuffix: "s",
    // Reached often: what leaves the history is brought back too.
    historyLimit: 8,
  });
  let time = 0;
  for (let step = 0; step < steps; step++) time = change(session, rng, time);
  return { session, time };
}

/** Everything the history gives, asked by using it up. */
function historyOf({ session, time }: { session: Session; time: number }): unknown[] {
  const seen: unknown[] = [session.serialize()];
  for (const author of AUTHORS) seen.push(session.checkpoints(author));
  // Sorted: what is taken back may come back in another place of its record, which no file shows.
  const { comments, pages } = session.document;
  for (const id of Object.keys(comments).toSorted()) seen.push(session.commentChanges(id));
  // Merges with the last entry, when that one still takes commands.
  const page = Object.keys(pages).toSorted()[0];
  if (page !== undefined && !session.canRedo) {
    for (const author of AUTHORS) {
      session.execute("renamePage", { pageId: page, name: "Probe" }, { author, time });
    }
  }
  let undone = 0;
  while (session.undo().ok) {
    undone++;
    seen.push(session.serialize());
  }
  while (session.redo().ok) seen.push(session.serialize());
  for (const author of AUTHORS) {
    const { ok, ...rest } = session.undoAuthor({ author, time });
    seen.push(undone, ok, rest, session.serialize());
  }
  return seen;
}

describe("Session.mark", () => {
  test("taken back, leaves the document and the history as if nothing had been run", () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const steps = seed % 40;
      const marked = played(seed, steps);
      const rng = seededRandom(seed + 1000);
      const mark = marked.session.mark();
      let { time } = marked;
      for (let step = int(rng, 12); step >= 0; step--) time = change(marked.session, rng, time);
      mark.takeBack();
      expect(marked.session.serialize()).toBe(serializeDocument(marked.session.document));
      expect(historyOf(marked), `seed ${seed}`).toEqual(historyOf(played(seed, steps)));
    }
  }, 60_000);

  test("forgotten, keeps what was run since", () => {
    const { session } = played(1, 0);
    const mark = session.mark();
    session.execute("createPage", { name: "Kept" }, { author: HUMAN, time: 0 });
    mark.forget();
    expect(() => mark.takeBack()).toThrow("already");
    expect(Object.values(session.document.pages).map(({ name }) => name)).toEqual(["Kept"]);
    session.mark().takeBack();
    expect(session.canUndo).toBe(true);
  });

  test("takes back a change whose result its caller modified", () => {
    const { session } = played(1, 0);
    const mark = session.mark();
    const made = session.execute("createPage", { name: "P" }, { author: HUMAN, time: 0 });
    if (made.ok) made.inverse.length = 0;
    mark.takeBack();
    expect(session.serialize()).toBe(serializeDocument(createDocument()));
  });

  test("is one at a time, and never during a gesture", () => {
    const { session } = played(1, 0);
    const mark = session.mark();
    expect(() => session.mark()).toThrow("one already");
    session.beginGesture({ author: HUMAN, time: 0 });
    session.execute("createPage", { name: "Dragged" }, { author: HUMAN, time: 0 });
    expect(() => mark.takeBack()).toThrow("gesture");
    session.cancelGesture();
    mark.takeBack();
    expect(session.serialize()).toBe(serializeDocument(createDocument()));
    session.beginGesture({ author: HUMAN, time: 0 });
    expect(() => session.mark()).toThrow("gesture");
  });
});
