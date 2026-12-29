import { describe, expect, test } from "bun:test";
import {
  applyPatches,
  type Author,
  COMMAND_NAMES,
  createDocument,
  createIdGenerator,
  createSession,
  executeCommand,
  type Patch,
  serializeDocument,
  validateDocument,
} from "../src/index.ts";
import { chance, generate, GENERATORS, int, pick, pickCommand } from "../src/testing.ts";
import { seededRandom } from "./helpers.ts";

function fail(seed: number, step: number, what: string, detail: unknown): never {
  throw new Error(`seed ${seed}, step ${step}: ${what}\n${JSON.stringify(detail, null, 2)}`);
}

const SEQUENCES = 700;
/** The sequences are run in parts, each a test with its own time limit (#61). */
const PER_PART = 100;
const PARTS = Array.from({ length: SEQUENCES / PER_PART }, (_, part) => part * PER_PART + 1);
const WARM_UP = 30;
const STEPS = 50;

/** What sequences did: how often each command succeeded, and failed for each reason. */
type Tally = { sequences: number; successes: Map<string, number>; failures: Map<string, number> };

/** Runs the sequence of `seed`, and counts into `tally` what it did. */
function runSequence(seed: number, tally: Tally): void {
  const { successes, failures } = tally;
  const rng = seededRandom(seed);
  const doc = createDocument();
  const context = {
    ids: createIdGenerator("p"),
    author: { kind: "agent", id: "p" } as const,
    time: seed * 1000,
  };
  for (let i = 0; i < WARM_UP; i++) {
    const name = pickCommand(rng);
    executeCommand(doc, name, generate(name, doc, rng), context);
  }

  const start = serializeDocument(doc);
  const inverses: Patch[][] = [];
  for (let step = 0; step < STEPS; step++) {
    const name = pickCommand(rng);
    const input = generate(name, doc, rng);
    const before = serializeDocument(doc);
    const result = executeCommand(doc, name, input, context);
    if (result.ok) {
      successes.set(name, (successes.get(name) ?? 0) + 1);
      const valid = validateDocument(doc);
      if (!valid.ok)
        fail(seed, step, `${name} left an invalid document`, { input, errors: valid.errors });
      inverses.push(result.inverse);
    } else {
      failures.set(result.reason, (failures.get(result.reason) ?? 0) + 1);
      if (serializeDocument(doc) !== before)
        fail(seed, step, `rejected ${name} changed the document`, input);
    }
  }

  for (let i = inverses.length - 1; i >= 0; i--) {
    const undone = applyPatches(doc, inverses[i] as Patch[]);
    if (!undone.ok) fail(seed, i, "an inverse did not apply", undone);
  }
  if (serializeDocument(doc) !== start)
    fail(seed, STEPS, "the inverses did not restore the start", {});
  tally.sequences++;
}

const tallies = new Map<number, Tally>();

/** The tally of the part that starts at seed `first`, run once whichever test asks for it. */
function partFrom(first: number): Tally {
  const known = tallies.get(first);
  if (known !== undefined) return known;
  const tally: Tally = { sequences: 0, successes: new Map(), failures: new Map() };
  for (let seed = first; seed < first + PER_PART; seed++) runSequence(seed, tally);
  tallies.set(first, tally);
  return tally;
}

describe("command properties", () => {
  test("every registered command has an input generator", () => {
    const missing = COMMAND_NAMES.filter((name) => GENERATORS[name] === undefined);
    expect(missing).toEqual([]);
  });

  test.each(PARTS)(
    `${PER_PART} random sequences from seed %d: valid after each success, intact after each rejection, inverses restore the start`,
    (first) => {
      expect(partFrom(first).sequences).toBe(PER_PART);
    },
    60_000,
  );

  test(
    `the ${SEQUENCES} random sequences exercise every command and both kinds of failure`,
    () => {
      const parts = PARTS.map(partFrom);
      const total = (count: (tally: Tally) => number | undefined) =>
        parts.reduce((sum, tally) => sum + (count(tally) ?? 0), 0);
      expect(total((tally) => tally.sequences)).toBe(SEQUENCES);
      for (const name of COMMAND_NAMES)
        expect(total(({ successes }) => successes.get(name))).toBeGreaterThan(200);
      expect(total(({ failures }) => failures.get("invalid-input"))).toBeGreaterThan(50);
      expect(total(({ failures }) => failures.get("rejected"))).toBeGreaterThan(50);
    },
    // Run alone or in another order, it may have every part to run.
    60_000 * PARTS.length,
  );

  test("session: undoing everything gives back the start, redoing everything the end", () => {
    const authors: Author[] = [
      { kind: "human" },
      { kind: "agent", id: "a" },
      { kind: "agent", id: "b" },
    ];
    for (const seed of [7, 42, 1234]) {
      const rng = seededRandom(seed);
      const session = createSession({ document: createDocument(), sessionSuffix: "q" });
      const start = serializeDocument(session.document);
      let time = 0;
      for (let step = 0; step < 120; step++) {
        const name = pickCommand(rng);
        time += chance(rng, 0.5) ? int(rng, 250) : 251 + int(rng, 1000);
        const author = pick(rng, authors) as Author;
        session.execute(name, generate(name, session.document, rng), { author, time });
      }
      const end = serializeDocument(session.document);

      while (session.canUndo) if (!session.undo().ok) fail(seed, 0, "an undo failed", {});
      if (serializeDocument(session.document) !== start)
        fail(seed, 0, "undo did not restore the start", {});
      while (session.canRedo) if (!session.redo().ok) fail(seed, 0, "a redo failed", {});
      if (serializeDocument(session.document) !== end)
        fail(seed, 0, "redo did not restore the end", {});
    }
  });

  test("session: random undos and redos along the way still lead back to the start", () => {
    for (const seed of [3, 99]) {
      const rng = seededRandom(seed);
      const session = createSession({ document: createDocument(), sessionSuffix: "r" });
      const start = serializeDocument(session.document);
      for (let step = 0; step < 150; step++) {
        const roll = rng();
        if (roll < 0.1) session.undo();
        else if (roll < 0.15) session.redo();
        else {
          const name = pickCommand(rng);
          const input = generate(name, session.document, rng);
          session.execute(name, input, { author: { kind: "human" }, time: step * 300 });
        }
        const valid = validateDocument(session.document);
        if (!valid.ok) fail(seed, step, "the session left an invalid document", valid.errors);
      }
      while (session.canUndo) session.undo();
      if (serializeDocument(session.document) !== start)
        fail(seed, 0, "undo did not restore the start", {});
    }
  });
});
