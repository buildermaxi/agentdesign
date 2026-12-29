import { describe, expect, test } from "bun:test";
import {
  applyPatches,
  type Author,
  CommandExpired,
  type CommandName,
  createDocument,
  createSession,
  type Document,
  getDescendants,
  HISTORY_LIMIT,
  type Patch,
  serializeDocument,
  type Session,
  validateDocument,
} from "../src/index.ts";
import { chance, generate, int, pickCommand, type Rng, seededRandom } from "../src/testing.ts";
import { cloneDocument, growthRatio } from "./helpers.ts";

const human: Author = { kind: "human" };
const authorLabel = (author: Author) => (author.kind === "human" ? "human" : author.id);
const A: Author = { kind: "agent", id: "a" };
const B: Author = { kind: "agent", id: "b" };

/** A session whose clock moves on by a second per command: no two commands merge by time. */
function bench() {
  const session = createSession({ document: createDocument(), sessionSuffix: "u" });
  let time = 0;
  function run<O = Record<string, unknown>>(author: Author, name: string, input: unknown): O {
    time += 1000;
    const result = session.execute(name, input, { author, time });
    if (!result.ok) throw new Error(`${name} failed (${result.reason}): ${result.message}`);
    return result.output as O;
  }
  const undo = (author: Author) => session.undoAuthor({ author, time: (time += 1000) });
  return { session, run, undo };
}

/** A page with an artboard holding two frames, `n` and `m`, all made by the human. */
function startDocument() {
  const b = bench();
  const { pageId } = b.run<{ pageId: string }>(human, "createPage", { name: "P" });
  const artboard = b.run<{ nodeId: string }>(human, "createArtboard", {
    pageId,
    name: "X",
    width: 400,
    height: 400,
  }).nodeId;
  const frame = (name: string) =>
    b.run<{ nodeId: string }>(human, "createNode", {
      parent: artboard,
      type: "Frame",
      tag: "div",
      name,
    }).nodeId;
  return { ...b, pageId, artboard, n: frame("n"), m: frame("m") };
}

const styles = (nodeIds: string[], property: string, value: string | null) => ({
  nodeIds,
  declarations: [{ property, value }],
});

describe("undoAuthor: which overlaps are conflicts", () => {
  type Case = {
    name: string;
    run(start: ReturnType<typeof startDocument>): void;
    /**
     * The conflicting targets as `kind:id@by` (`n`, `m`… stand for those nodes; `by` the authors
     * named, `a`, `b` or `human`, comma-separated), or `ok`.
     */
    expected: "ok" | string[];
  };
  const created = new Map<string, string>();
  const cases: Case[] = [
    {
      name: "another style of the same node",
      run: ({ run, n }) => {
        run(A, "setStyles", styles([n], "color", "red"));
        run(B, "setStyles", styles([n], "width", "10px"));
      },
      expected: "ok",
    },
    {
      name: "the same style, written after",
      run: ({ run, n }) => {
        run(A, "setStyles", styles([n], "color", "red"));
        run(B, "setStyles", styles([n], "color", "blue"));
      },
      expected: ["node:n@b"],
    },
    {
      name: "the same style, written after with the same value",
      run: ({ run, n }) => {
        run(A, "setStyles", styles([n], "color", "red"));
        run(B, "setStyles", styles([n], "color", "blue"));
        run(B, "setStyles", styles([n], "color", "red"));
      },
      expected: ["node:n@b"],
    },
    {
      name: "the same style, written before",
      run: ({ run, n }) => {
        run(B, "setStyles", styles([n], "color", "blue"));
        run(A, "setStyles", styles([n], "color", "red"));
      },
      expected: "ok",
    },
    {
      name: "a node the agent created, renamed by the human",
      run: ({ run, artboard }) => {
        const { nodeId } = run<{ nodeId: string }>(A, "createNode", {
          parent: artboard,
          type: "Frame",
          tag: "div",
          name: "new",
        });
        created.set("new", nodeId);
        run(human, "setNodeProps", { nodeIds: [nodeId], name: "renamed" });
      },
      expected: ["node:new@human"],
    },
    {
      name: "a node the agent created, filled by another",
      run: ({ run, artboard }) => {
        const { nodeId } = run<{ nodeId: string }>(A, "createNode", {
          parent: artboard,
          type: "Frame",
          tag: "div",
          name: "box",
        });
        created.set("box", nodeId);
        const child = run<{ nodeId: string }>(B, "createNode", {
          parent: nodeId,
          type: "Frame",
          tag: "div",
          name: "inside",
        }).nodeId;
        created.set("inside", child);
      },
      expected: ["node:inside@b"],
    },
    {
      name: "a node the agent created, another moved into it",
      run: ({ run, artboard, m }) => {
        const { nodeId } = run<{ nodeId: string }>(A, "createNode", {
          parent: artboard,
          type: "Frame",
          tag: "div",
          name: "box",
        });
        created.set("box", nodeId);
        run(B, "moveNodes", { nodeIds: [m], parent: nodeId });
      },
      expected: ["node:m@b"],
    },
    {
      name: "a node the agent moved, deleted by another with its parent",
      run: ({ run, n, m }) => {
        run(A, "moveNodes", { nodeIds: [n], parent: m });
        run(B, "deleteNodes", { nodeIds: [m] });
      },
      expected: ["node:n@b"],
    },
    {
      name: "a node the agent deleted, a sibling created after",
      run: ({ run, artboard, n }) => {
        run(A, "deleteNodes", { nodeIds: [n] });
        run(B, "createNode", { parent: artboard, type: "Frame", tag: "div", name: "next" });
      },
      expected: "ok",
    },
    {
      name: "a token the agent created, used by another",
      run: ({ run, m }) => {
        run(A, "setToken", { name: "--brand", type: "color", value: "red" });
        run(B, "setStyles", styles([m], "color", "var(--brand)"));
      },
      expected: ["node:m@b"],
    },
    {
      name: "a token the agent created, another token created after",
      run: ({ run }) => {
        run(A, "setToken", { name: "--brand", type: "color", value: "red" });
        run(B, "setToken", { name: "--ink", type: "color", value: "black" });
      },
      expected: "ok",
    },
    {
      name: "a mode the agent added, another token created after",
      run: ({ run }) => {
        run(A, "addMode", { name: "dark" });
        run(B, "setToken", { name: "--ink", type: "color", value: "black" });
      },
      expected: ["token:--ink@b"],
    },
    {
      name: "a node the agent deleted, its old parent deleted by another",
      run: ({ run, n }) => {
        const child = run<{ nodeId: string }>(human, "createNode", {
          parent: n,
          type: "Frame",
          tag: "div",
          name: "c",
        }).nodeId;
        created.set("c", child);
        run(A, "deleteNodes", { nodeIds: [child] });
        run(B, "deleteNodes", { nodeIds: [n] });
      },
      expected: ["node:c@b"],
    },
    {
      name: "a token style the agent removed, the token deleted by another",
      run: ({ run, n }) => {
        run(human, "setToken", { name: "--t", type: "color", value: "red" });
        run(human, "setStyles", styles([n], "color", "var(--t)"));
        run(A, "setStyles", styles([n], "color", null));
        run(B, "deleteToken", { name: "--t" });
      },
      expected: ["node:n@b"],
    },
    {
      name: "a token inside a value the agent removed, one of its tokens deleted by another (#160)",
      run: ({ run, n }) => {
        run(human, "setToken", { name: "--s", type: "dimension", value: "2px" });
        run(human, "setToken", { name: "--t", type: "color", value: "red" });
        run(human, "setStyles", styles([n], "box-shadow", "0 0 var(--s) var(--t)"));
        run(A, "setStyles", styles([n], "box-shadow", null));
        run(B, "deleteToken", { name: "--t" });
      },
      expected: ["node:n@b"],
    },
    {
      name: "the last child the agent deleted, a sibling created after in its place",
      run: ({ run, artboard, m }) => {
        run(A, "deleteNodes", { nodeIds: [m] });
        run(B, "createNode", { parent: artboard, type: "Frame", tag: "div", name: "next" });
      },
      expected: ["node:m@b"],
    },
    {
      name: "a link the agent moved out, its old parent made a link by another",
      run: ({ run, artboard, n }) => {
        const link = run<{ nodeId: string }>(human, "createNode", {
          parent: n,
          type: "Text",
          tag: "a",
          name: "link",
          text: "Go",
        }).nodeId;
        created.set("link", link);
        run(A, "moveNodes", { nodeIds: [link], parent: artboard });
        run(B, "setTag", { nodeId: n, tag: "a" });
      },
      expected: ["node:link@b"],
    },
    {
      name: "a direct conflict and a filled node: both are listed",
      run: ({ run, artboard, n }) => {
        const box = run<{ nodeId: string }>(A, "createNode", {
          parent: artboard,
          type: "Frame",
          tag: "div",
          name: "box",
        }).nodeId;
        run(A, "setNodeProps", { nodeIds: [n], name: "mine" });
        run(human, "setNodeProps", { nodeIds: [n], name: "theirs" });
        const inside = run<{ nodeId: string }>(B, "createNode", {
          parent: box,
          type: "Frame",
          tag: "div",
          name: "inside",
        }).nodeId;
        created.set("inside", inside);
      },
      expected: ["node:n@human", "node:inside@b"],
    },
    {
      name: "a page the agent deleted, another page created after",
      run: ({ run }) => {
        const { pageId } = run<{ pageId: string }>(A, "createPage", { name: "Q" });
        run(A, "deletePage", { pageId });
        run(B, "createPage", { name: "R" });
      },
      expected: "ok",
    },
  ];

  for (const { name, run, expected } of cases) {
    test(name, () => {
      created.clear();
      const start = startDocument();
      run(start);
      const before = serializeDocument(start.session.document);
      const result = start.undo(A);
      const ids = new Map([["n", start.n], ["m", start.m], ...created]);
      if (expected === "ok") {
        expect(result).toMatchObject({ ok: true });
        return;
      }
      expect(result.ok).toBe(false);
      if (result.ok) return;
      if (result.reason !== "conflict") throw new Error(result.reason);
      expect(result.message).toStartWith("Nothing was undone");
      const named = expected.map((key) => {
        const [target, by] = key.split("@") as [string, string];
        const [kind, label] = target.split(":") as [string, string];
        return `${kind}:${ids.get(label) ?? label}@${by}`;
      });
      expect(
        result.conflicts.map(
          (c) => `${"id" in c ? `${c.kind}:${c.id}` : c.kind}@${c.by.map(authorLabel).join(",")}`,
        ),
      ).toEqual(named);
      expect(serializeDocument(start.session.document)).toBe(before);
    });
  }

  test("a conflict names who made the later change", () => {
    const { run, undo, n } = startDocument();
    run(A, "setStyles", styles([n], "color", "red"));
    run(human, "setStyles", styles([n], "color", "blue"));
    run(B, "setStyles", styles([n], "color", "green"));
    const result = undo(A);
    expect(result).toMatchObject({
      ok: false,
      conflicts: [{ kind: "node", id: n, by: [B, human] }],
    });
  });
});

describe("undoAuthor", () => {
  test("undoes only the author's entries, as one entry the human can undo", () => {
    const { session, run, undo, n, m } = startDocument();
    const start = serializeDocument(session.document);
    run(A, "setStyles", styles([n], "color", "red"));
    run(human, "setStyles", styles([m], "color", "blue"));
    const { nodeId } = run<{ nodeId: string }>(A, "createNode", {
      parent: m,
      type: "Text",
      tag: "p",
      name: "t",
      text: "Hi",
    });
    run(B, "setNodeProps", { nodeIds: [n], name: "renamed" });
    const afterAll = serializeDocument(session.document);

    const result = undo(A);
    expect(result).toMatchObject({
      ok: true,
      entries: 2,
      olderDropped: false,
      changes: [
        { kind: "node", id: nodeId, change: "removed" },
        { kind: "node", id: n, change: "changed" },
      ],
    });
    expect(session.document.nodes[n]?.styles.color).toBeUndefined();
    expect(session.document.nodes[n]?.name).toBe("renamed");
    expect(session.document.nodes[m]?.styles.color).toBe("blue");
    expect(Object.hasOwn(session.document.nodes, nodeId)).toBe(false);

    // The human's Undo takes back the last entry, whoever wrote it: here the undo itself.
    expect(session.undo().ok).toBe(true);
    expect(serializeDocument(session.document)).toBe(afterAll);
    expect(session.redo().ok).toBe(true);
    // Then every entry in turn, whoever wrote it: the undo, B's, A's, the human's, A's.
    for (let i = 0; i < 5; i++) expect(session.undo().ok).toBe(true);
    expect(serializeDocument(session.document)).toBe(start);
  });

  test("a second call skips what the first undid, and undoes only what came after", () => {
    const { session, run, undo, n, m } = startDocument();
    run(A, "setStyles", styles([n], "color", "red"));
    expect(undo(A)).toMatchObject({ ok: true, entries: 1 });
    expect(undo(A)).toMatchObject({ ok: true, entries: 0, changes: [], patches: [] });
    run(A, "setStyles", styles([m], "color", "red"));
    expect(undo(A)).toMatchObject({ ok: true, entries: 1, changes: [{ kind: "node", id: m }] });
    expect(session.document.nodes[n]?.styles.color).toBeUndefined();
    expect(session.document.nodes[m]?.styles.color).toBeUndefined();
  });

  test("once the human undoes the undo, the author's entries are theirs to undo again", () => {
    const { session, run, undo, n } = startDocument();
    run(A, "setStyles", styles([n], "color", "red"));
    undo(A);
    expect(session.undo().ok).toBe(true);
    expect(session.document.nodes[n]?.styles.color).toBe("red");
    expect(undo(A)).toMatchObject({ ok: true, entries: 1 });
    expect(session.document.nodes[n]?.styles.color).toBeUndefined();
    // The new entry dropped what Redo held.
    expect(session.canRedo).toBe(false);
  });

  test("an entry the human undid is not undone again, and Redo is dropped", () => {
    const { session, run, undo, n, m } = startDocument();
    run(A, "setStyles", styles([n], "color", "red"));
    run(A, "setStyles", styles([m], "color", "red"));
    session.undo();
    expect(undo(A)).toMatchObject({ ok: true, entries: 1, changes: [{ kind: "node", id: n }] });
    expect(session.canRedo).toBe(false);
    expect(session.document.nodes[m]?.styles.color).toBeUndefined();
  });

  test("the undo entry never merges with the author's next command", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "u" });
    session.execute("createPage", { name: "P" }, { author: A, time: 0 });
    session.undoAuthor({ author: A, time: 1 });
    session.execute("createPage", { name: "Q" }, { author: A, time: 2 });
    session.undo();
    expect(Object.keys(session.document.pages)).toEqual([]);
  });

  test("says when entries of the author had already left the history", () => {
    const session = createSession({
      document: createDocument(),
      sessionSuffix: "u",
      historyLimit: 3,
    });
    const page = (author: Author, time: number) =>
      session.execute("createPage", { name: `P${time}` }, { author, time });
    page(A, 0);
    page(B, 1000);
    page(B, 2000);
    page(B, 3000);
    // A's page left the history: it stays.
    expect(session.undoAuthor({ author: A, time: 4000 })).toMatchObject({
      ok: true,
      entries: 0,
      olderDropped: true,
    });
    expect(session.undoAuthor({ author: B, time: 5000 })).toMatchObject({
      ok: true,
      entries: 3,
      olderDropped: false,
    });
    expect(Object.keys(session.document.pages)).toHaveLength(1);
  });

  test("an entry the undo pushes out of the history is not reported as left behind", () => {
    const session = createSession({
      document: createDocument(),
      sessionSuffix: "u",
      historyLimit: 2,
    });
    session.execute("createPage", { name: "P" }, { author: A, time: 0 });
    session.execute("createPage", { name: "Q" }, { author: B, time: 1000 });
    // The undo's own entry pushes A's page entry out: it was undone, nothing is left behind.
    expect(session.undoAuthor({ author: A, time: 2000 })).toMatchObject({
      entries: 1,
      olderDropped: false,
    });
    expect(session.undoAuthor({ author: A, time: 3000 })).toMatchObject({
      entries: 0,
      olderDropped: false,
    });
    // Once the human undoes that undo, A's page is back but its entry is gone: it is left behind.
    expect(session.undo().ok).toBe(true);
    expect(session.undoAuthor({ author: A, time: 4000 })).toMatchObject({
      entries: 0,
      olderDropped: true,
    });
  });

  test("an undo whose caller stopped waiting is never applied", () => {
    const { session, run, n } = startDocument();
    run(A, "setStyles", styles([n], "color", "red"));
    const before = serializeDocument(session.document);
    expect(() => session.undoAuthor({ author: A, time: 0, stillWanted: () => false })).toThrow(
      CommandExpired,
    );
    expect(serializeDocument(session.document)).toBe(before);
    expect(session.undoAuthor({ author: A, time: 0, stillWanted: () => true })).toMatchObject({
      ok: true,
      entries: 1,
    });
  });

  test("refuses a bad author or time, and waits for a gesture", () => {
    const { session } = startDocument();
    expect(() => session.undoAuthor({ author: { kind: "x" } as never, time: 0 })).toThrow(
      TypeError,
    );
    expect(() => session.undoAuthor({ author: A, time: Number.NaN })).toThrow(TypeError);
    session.beginGesture({ author: human, time: 0 });
    expect(() => session.undoAuthor({ author: A, time: 0 })).toThrow("gesture");
  });
});

/** The commands an author may run in the disjoint case: on its own page's nodes only. */
const DISJOINT_COMMANDS: ReadonlySet<CommandName> = new Set([
  "renamePage",
  "deletePage",
  "createNode",
  "createArtboard",
  "deleteNodes",
  "moveNodes",
  "setArtboardPositions",
  "duplicateNodes",
  "createVariants",
  "setNodeProps",
  "setTag",
  "setText",
  "setImageSource",
  "setSvg",
  "setStyles",
  "insertHtml",
]);

/** `doc` as `author` sees it in the disjoint case: its page and the nodes on it, every token. */
function ownView(doc: Document, pageId: string): Document {
  const view = cloneDocument(doc);
  view.pages = Object.hasOwn(doc.pages, pageId) ? { [pageId]: doc.pages[pageId]! } : {};
  const own = new Set(Object.hasOwn(doc.pages, pageId) ? getDescendants(doc, pageId) : []);
  for (const id of Object.keys(view.nodes)) {
    if (own.has(id)) continue;
    delete view.nodes[id];
    delete view.relations[id];
  }
  return view;
}

function pickDisjointCommand(rng: Rng): CommandName {
  for (;;) {
    const name = pickCommand(rng);
    if (DISJOINT_COMMANDS.has(name)) return name;
  }
}

/**
 * Two authors run random commands in a random order; then one author's work is undone. Returns
 * what happened, after checking the property: the document is the start document with only the
 * other author's recorded patches replayed, or (`conflict`) exactly what it was before.
 */
function scenario(seed: number, disjoint: boolean): "ok" | "conflict" {
  const rng = seededRandom(seed);
  const session: Session = createSession({ document: createDocument(), sessionSuffix: "p" });
  let time = 0;
  const pages = new Map<Author, string>();
  for (const author of [A, B]) {
    const result = session.execute("createPage", { name: author.kind }, { author: human, time });
    if (!result.ok) throw new Error(result.message);
    pages.set(author, result.output.pageId);
  }
  session.execute(
    "setToken",
    { name: "--accent", type: "color", value: "red" },
    { author: human, time },
  );
  // Seeded content made by the human on each page, then the start of the history under test.
  for (let i = 0; i < 6; i++) {
    const name = pickDisjointCommand(rng);
    const pageId = pages.get(chance(rng, 0.5) ? A : B)!;
    const input = generate(name, ownView(session.document, pageId), rng);
    session.execute(name, input, { author: human, time: (time += 1000) });
  }
  const start = cloneDocument(session.document);

  const [undone, other] = chance(rng, 0.5) ? [A, B] : [B, A];
  const otherPatches: Patch[] = [];
  // Short sequences too: long ones on a shared document almost always overlap.
  const steps = disjoint ? 40 : 2 + int(rng, 25);
  for (let step = 0; step < steps; step++) {
    const author = chance(rng, 0.5) ? A : B;
    if (author === undone && chance(rng, 0.08)) {
      // An earlier undo of the same author: a later one skips what it undid.
      session.undoAuthor({ author, time: (time += 1000) });
      continue;
    }
    const name = disjoint ? pickDisjointCommand(rng) : pickCommand(rng);
    const view = disjoint ? ownView(session.document, pages.get(author)!) : session.document;
    const input = generate(name, view, rng);
    // Sometimes close together: commands of one author merge into one entry.
    time += chance(rng, 0.3) ? int(rng, 200) : 1000;
    const result = session.execute(name, input, { author, time });
    if (result.ok && author === other) otherPatches.push(...result.patches);
  }

  const before = serializeDocument(session.document);
  const result = session.undoAuthor({ author: undone, time: time + 1000 });
  const replayed = cloneDocument(start);
  const replay = applyPatches(replayed, otherPatches);
  const context = `seed ${seed}, ${disjoint ? "disjoint" : "overlapping"}`;
  if (!result.ok) {
    expect(serializeDocument(session.document), context).toBe(before);
    return "conflict";
  }
  expect(replay.ok, context).toBe(true);
  expect(validateDocument(session.document).ok, context).toBe(true);
  expect(serializeDocument(session.document), context).toBe(serializeDocument(replayed));
  if (result.entries > 0) {
    // The human can undo the undo.
    expect(session.undo().ok, context).toBe(true);
    expect(serializeDocument(session.document), context).toBe(before);
  }
  return "ok";
}

describe("undoAuthor: property", () => {
  test("two authors on disjoint nodes: the undo always succeeds and keeps the other's work", () => {
    for (let seed = 1; seed <= 150; seed++) expect(scenario(seed, true)).toBe("ok");
  });

  test("two authors anywhere: the other's work is kept, or it is a conflict and nothing changes", () => {
    const outcomes = { ok: 0, conflict: 0 };
    for (let seed = 1; seed <= 150; seed++) outcomes[scenario(seed, false)]++;
    // Both outcomes occur: "always conflict" would not pass.
    expect(outcomes.ok).toBeGreaterThan(10);
    expect(outcomes.conflict).toBeGreaterThan(10);
  });
});

describe("undoAuthor: comments", () => {
  test("an agent's reply is undone alone; the human's comment and resolve stay", () => {
    const s = startDocument();
    const { commentId } = s.run<{ commentId: string }>(human, "addComment", {
      nodeId: s.n,
      text: "Bigger?",
    });
    const { replyId } = s.run<{ replyId: string }>(A, "replyToComment", {
      commentId,
      text: "Done",
    });
    s.run(human, "resolveComment", { commentId });
    const result = s.undo(A);
    expect(result).toMatchObject({
      ok: true,
      entries: 1,
      changes: [{ kind: "comment", id: commentId, change: "changed" }],
    });
    const comment = s.session.document.comments[commentId];
    expect(comment?.resolved).toBe(true);
    expect(comment?.replies[replyId]).toBeUndefined();
  });

  test("a comment the human replied to is a conflict: their reply is never taken back", () => {
    const s = startDocument();
    const { commentId } = s.run<{ commentId: string }>(A, "addComment", {
      nodeId: s.n,
      text: "Should this be a token?",
    });
    s.run(human, "replyToComment", { commentId, text: "Yes" });
    const before = serializeDocument(s.session.document);
    expect(s.undo(A)).toMatchObject({
      ok: false,
      reason: "conflict",
      conflicts: [{ kind: "comment", id: commentId, by: [human] }],
    });
    expect(serializeDocument(s.session.document)).toBe(before);
  });
});

/** A document where the agent made `depth` frames, each inside the one before. */
function nested(depth: number) {
  const start = startDocument();
  const html = `${"<div>".repeat(depth)}${"</div>".repeat(depth)}`;
  start.run(A, "insertHtml", { parent: start.n, html });
  return start;
}

describe("undoAuthor: what it names of nodes one inside the other (#199)", () => {
  type Start = ReturnType<typeof startDocument>;
  /** An artboard of `author` with a list of 20 rows of two texts: its ID, and every node's. */
  function board({ run, session, pageId }: Start, author: Author) {
    const { nodeId } = run<{ nodeId: string }>(author, "createArtboard", {
      pageId,
      name: "Made",
      width: 400,
      height: 400,
    });
    run(author, "insertHtml", {
      parent: nodeId,
      html: `<div>${"<div><p>a</p><p>b</p></div>".repeat(20)}</div>`,
    });
    return { nodeId, all: [nodeId, ...getDescendants(session.document, nodeId)] };
  }

  test("an artboard created: one node and a count", () => {
    const start = startDocument();
    const { nodeId, all } = board(start, A);
    expect(all).toHaveLength(62);
    expect(start.undo(A)).toMatchObject({
      ok: true,
      changes: [{ kind: "node", id: nodeId, change: "removed" }],
      changeCount: 62,
    });
  });

  test("an artboard deleted: one node restored and a count", () => {
    const start = startDocument();
    const { nodeId } = board(start, human);
    start.run(A, "deleteNodes", { nodeIds: [nodeId] });
    expect(start.undo(A)).toMatchObject({
      changes: [{ kind: "node", id: nodeId, change: "restored" }],
      changeCount: 62,
    });
  });

  test("a page created with its artboards: each kind has its own top-level targets", () => {
    const start = startDocument();
    const { pageId } = start.run<{ pageId: string }>(A, "createPage", { name: "Q" });
    const first = board({ ...start, pageId }, A).nodeId;
    const second = board({ ...start, pageId }, A).nodeId;
    const result = start.undo(A);
    if (!result.ok) throw new Error(result.message);
    expect(result.changeCount).toBe(125);
    expect(result.changes).toHaveLength(3);
    expect(result.changes).toContainEqual({ kind: "page", id: pageId, change: "removed" });
    expect(result.changes).toContainEqual({ kind: "node", id: first, change: "removed" });
    expect(result.changes).toContainEqual({ kind: "node", id: second, change: "removed" });
  });

  test("nodes with another change than the one around them are named", () => {
    const start = startDocument();
    const { run, undo, artboard, n, m } = start;
    // `m` goes into a frame of the agent's: undone, the frame goes and `m` is back where it was.
    const { nodeId: box } = run<{ nodeId: string }>(A, "createNode", {
      parent: n,
      type: "Frame",
      tag: "div",
      name: "box",
    });
    run(A, "moveNodes", { nodeIds: [m], parent: box });
    run(A, "setStyles", styles([artboard, n], "color", "red"));
    const result = undo(A);
    if (!result.ok) throw new Error(result.message);
    // `n` and `m` changed inside `artboard`, changed too; `box` was removed from inside it.
    expect(result.changes.toSorted((a, b) => (a.change < b.change ? -1 : 1))).toEqual([
      { kind: "node", id: artboard, change: "changed" },
      { kind: "node", id: box, change: "removed" },
    ]);
    expect(result.changeCount).toBe(4);
  });

  test("a conflict on an artboard deleted since: the artboard alone, with who, and a count", () => {
    const start = startDocument();
    const { nodeId } = board(start, A);
    start.run(human, "deleteNodes", { nodeIds: [nodeId] });
    const result = start.undo(A);
    expect(result).toMatchObject({
      ok: false,
      reason: "conflict",
      conflicts: [{ kind: "node", id: nodeId, by: [human] }],
      conflictCount: 62,
    });
    expect(result.ok || result.message).toContain(`(node \`${nodeId}\`)`);
  });

  test("a conflict names everyone in the way inside the node it names", () => {
    const start = startDocument();
    const { nodeId, all } = board(start, A);
    const inner = all.at(-1) as string;
    start.run(human, "setNodeProps", { nodeIds: [nodeId], name: "theirs" });
    start.run(B, "setNodeProps", { nodeIds: [inner], name: "theirs too" });
    start.run(human, "setNodeProps", { nodeIds: [all[1] as string], name: "and this" });
    expect(start.undo(A)).toMatchObject({
      conflicts: [{ kind: "node", id: nodeId, by: [human, B] }],
      conflictCount: 3,
    });
  });

  test("a conflict on a node deleted from where it was moved to is under its last parent", () => {
    const { run, undo, n, m } = startDocument();
    const { nodeId } = run<{ nodeId: string }>(A, "createNode", {
      parent: n,
      type: "Frame",
      tag: "div",
      name: "x",
    });
    run(A, "setStyles", styles([n, m], "color", "red"));
    run(B, "moveNodes", { nodeIds: [nodeId], parent: m });
    run(B, "deleteNodes", { nodeIds: [m] });
    // `x` was inside `m` when it went; `n` is not in the way.
    expect(undo(A)).toMatchObject({
      conflicts: [{ kind: "node", id: m, by: [B] }],
      conflictCount: 2,
    });
  });

  test("nodes nested deep take a time that grows with their number", () => {
    const benches = new Map([1000, 8000].map((depth) => [depth, nested(depth)]));
    const undoAndBack = (depth: number) => {
      const { undo, session } = benches.get(depth) as ReturnType<typeof nested>;
      expect(undo(A)).toMatchObject({ changes: [{ change: "removed" }], changeCount: depth });
      session.undo();
    };
    expect(growthRatio(undoAndBack, 1000, 8000)).toBeLessThan(24);
  }, 60_000);
});

/** What is there to tell apart: the document, its text, and what Undo and Redo would do. */
const stateOf = (session: Session) => ({
  document: structuredClone(session.document),
  text: session.serialize(),
  can: [session.canUndo, session.canRedo],
  last: session.lastEntry,
  standing: [...session.entriesStanding()],
});

describe("undoAuthor only looked at (`preview`)", () => {
  test("says what the undo then does, and changes nothing", () => {
    const s = startDocument();
    s.run(A, "setStyles", styles([s.n], "color", "red"));
    s.run(B, "setStyles", styles([s.m], "color", "blue"));
    const { nodeId } = s.run<{ nodeId: string }>(A, "createNode", {
      parent: s.m,
      type: "Frame",
      tag: "div",
    });
    s.run(A, "deleteNodes", { nodeIds: [nodeId] });
    s.session.undo();
    const before = stateOf(s.session);
    const seen = s.session.undoAuthor({ author: A, time: 1e6, preview: true });
    expect(stateOf(s.session)).toEqual(before);
    expect(serializeDocument(s.session.document)).toBe(before.text);
    // The step taken back before is still there to redo.
    expect(before.can).toEqual([true, true]);
    expect(seen).toMatchObject({ ok: true, entries: 2, patches: [] });
    const done = s.undo(A);
    if (!seen.ok || !done.ok) throw new Error("A conflict.");
    expect<object>({ ...done, patches: [] }).toEqual(seen);
  });

  test("tells a conflict as the undo would", () => {
    const s = startDocument();
    s.run(A, "setStyles", styles([s.n], "color", "red"));
    s.run(human, "setStyles", styles([s.n], "color", "blue"));
    const before = stateOf(s.session);
    const seen = s.session.undoAuthor({ author: A, time: 1e6, preview: true });
    expect(seen).toMatchObject({ ok: false, reason: "conflict" });
    expect(stateOf(s.session)).toEqual(before);
    expect(s.undo(A)).toEqual(seen);
  });
});

const oldestOf = (session: { entriesStanding(): ReadonlyMap<number, boolean> }) =>
  Math.min(...session.entriesStanding().keys());

describe("lastEntry and entriesStanding", () => {
  test("follow each entry through Undo, Redo and an undo of its author's work", () => {
    const s = startDocument();
    expect(bench().session.lastEntry).toBe(0);
    s.run(A, "setStyles", styles([s.n], "color", "red"));
    const first = s.session.lastEntry;
    s.run(B, "setStyles", styles([s.m], "color", "blue"));
    const second = s.session.lastEntry;
    expect(second).toBeGreaterThan(first);
    const standing = () => {
      const all = s.session.entriesStanding();
      return [all.get(first), all.get(second)];
    };
    expect(standing()).toEqual([true, true]);
    s.session.undo();
    expect(standing()).toEqual([true, false]);
    s.session.redo();
    expect(standing()).toEqual([true, true]);
    s.undo(A);
    expect(standing()).toEqual([false, true]);
    // The person takes that undo back: the agent's work stands again.
    s.session.undo();
    expect(standing()).toEqual([true, true]);
    s.session.redo();
    expect(standing()).toEqual([false, true]);
  });

  test("tell one that its own undo pushed out of the history, and that undo taken back", () => {
    const s = startDocument();
    s.run(A, "setStyles", styles([s.n], "color", "red"));
    const oldest = s.session.lastEntry;
    // As full as it gets, the agent's entry its oldest.
    while (s.session.entriesStanding().size < HISTORY_LIMIT || oldestOf(s.session) < oldest) {
      s.run(human, "renamePage", { pageId: s.pageId, name: `${s.session.lastEntry}` });
    }
    expect(oldestOf(s.session)).toBe(oldest);
    expect(s.undo(A).ok).toBe(true);
    expect(s.session.entriesStanding().get(oldest)).toBe(false);
    s.session.undo();
    expect(s.session.entriesStanding().get(oldest)).toBe(true);
    s.session.redo();
    expect(s.session.entriesStanding().get(oldest)).toBe(false);
  });

  test("an entry undone leaves once something else is done, and one past the limit too", () => {
    const s = startDocument();
    s.run(A, "setStyles", styles([s.n], "color", "red"));
    const gone = s.session.lastEntry;
    s.session.undo();
    s.run(B, "setStyles", styles([s.n], "color", "blue"));
    const old = s.session.lastEntry;
    expect(s.session.entriesStanding().has(gone)).toBe(false);
    for (let i = 0; i < HISTORY_LIMIT; i++) {
      s.run(human, "renamePage", { pageId: s.pageId, name: `${i}` });
    }
    expect(s.session.entriesStanding().has(old)).toBe(false);
    expect(s.session.entriesStanding().size).toBe(HISTORY_LIMIT);
  });
});
