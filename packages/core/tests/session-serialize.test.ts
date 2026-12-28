import { describe, expect, test } from "bun:test";
import {
  type Author,
  createDocument,
  createSession,
  serializeDocument,
  type Session,
} from "../src/index.ts";
import { chance, generate, int, pickCommand, seededRandom } from "../src/testing.ts";

const HUMAN: Author = { kind: "human" };
const AGENTS: Author[] = [
  { kind: "agent", id: "a" },
  { kind: "agent", id: "b" },
];

/**
 * Random commands by the human and two agents, with gestures kept or cancelled, undo, redo and
 * `undoAuthor` (conflicts included), and the document text asked for between some of them: it is
 * always `serializeDocument` of the document, though built only again for what changed (#66).
 */
function scenario(seed: number): void {
  const rng = seededRandom(seed);
  const session: Session = createSession({ document: createDocument(), sessionSuffix: "s" });
  let time = 0;
  const check = (step: number) =>
    expect(session.serialize(), `seed ${seed}, step ${step}`).toBe(
      serializeDocument(session.document),
    );
  for (let step = 0; step < 60; step++) {
    const roll = rng();
    time += chance(rng, 0.3) ? int(rng, 200) : 1000;
    if (session.gesture !== null) {
      if (roll < 0.25) session.commitGesture();
      else if (roll < 0.35) session.cancelGesture();
      else if (roll < 0.4) session.undo();
      else {
        const name = pickCommand(rng);
        session.execute(name, generate(name, session.document, rng), { author: HUMAN, time });
      }
    } else if (roll < 0.08) session.undo();
    else if (roll < 0.13) session.redo();
    else if (roll < 0.18) {
      session.undoAuthor({ author: AGENTS[int(rng, 1)] as Author, time });
    } else if (roll < 0.24) session.beginGesture({ author: HUMAN, time });
    else {
      const name = pickCommand(rng);
      const author = chance(rng, 0.3) ? HUMAN : (AGENTS[int(rng, 1)] as Author);
      session.execute(name, generate(name, session.document, rng), { author, time });
    }
    // Not after every step, so what changed in between adds up; during a gesture too.
    if (chance(rng, 0.4)) check(step);
  }
  if (session.gesture !== null) session.commitGesture();
  check(60);
}

describe("Session.serialize (#66)", () => {
  test("is always the document's file text, whatever changed it", () => {
    for (let seed = 1; seed <= 200; seed++) scenario(seed);
  });

  test("gives the text of a document changed by hand only through the session", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "t" });
    expect(session.serialize()).toBe(serializeDocument(createDocument()));
    const page = session.execute("createPage", { name: "P" }, { author: HUMAN, time: 0 });
    expect(page.ok).toBe(true);
    expect(session.serialize()).toBe(serializeDocument(session.document));
    expect(session.undo().ok).toBe(true);
    expect(session.serialize()).toBe(serializeDocument(createDocument()));
  });
});
