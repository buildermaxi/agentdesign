// What agents did since the person last saw a design (#110): what is counted, from where, and what is said
// to be missing. The page around it, with a link that is cut: `document-page.test.ts`.

import {
  type AgentRequest,
  type AgentWork,
  applyPatches,
  type Author,
  createDocument,
  type Document,
  type DocumentWork,
  MAX_WORK_REQUESTS,
  type Patch,
  type SyncClient,
  type SyncStatus,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import {
  awayText,
  createAway,
  WORK_AGAIN_MS,
  WORK_WAIT_MS,
  type WorkAnswer,
} from "../src/away-work.ts";
import type { ViewState } from "../src/editor.ts";
import { editor, HUMAN, manualTimers, settle } from "./helpers.ts";

const CLAUDE: Author = { kind: "agent", id: "claude" };
const CODEX: Author = { kind: "agent", id: "codex" };

/** A design of three boards that a page follows, with what its server would tell of it. */
function away() {
  const made = editor(createDocument());
  const { pageId } = made.execute("createPage", { name: "Home" }).output;
  const boards = ["Cart", "Pay", "Done"].map(
    (name) =>
      made.execute("createArtboard", { pageId, name, width: 10, height: 10 }).output.nodeId!,
  );
  const [cart, pay, done] = boards as [string, string, string];
  const comments = [1, 2].map(
    (n) => made.execute("addComment", { nodeId: cart, text: `Say ${n}` }).output.commentId!,
  );
  const clock = manualTimers();
  let document: Document = made.doc;
  let status: SyncStatus = { state: "live" };
  let revision = 10;
  let time = 1_000_000;
  let opening = { environment: "e", document: "d", generation: 1, view: "v" };
  let front = true;
  let caughtUp = true;
  let requests: AgentRequest[] = [];
  let answers: (() => Promise<WorkAnswer>) | null = null;
  let asked = 0;
  const client = () =>
    ({
      status,
      document,
      revision,
      scope: opening,
      current: status.state === "live" && caughtUp,
    }) as unknown as SyncClient;
  const list = (more: Partial<DocumentWork> = {}): AgentWork => [
    {
      document: "d",
      generation: opening.generation,
      revision,
      requests,
      checks: [],
      failures: [],
      reads: [],
      ...more,
    },
  ];
  const tracker = createAway({
    client,
    inFront: () => front,
    read() {
      asked++;
      return answers === null ? Promise.resolve(list()) : answers();
    },
    timers: clock.timers,
  });
  tracker.reset();
  tracker.look();
  /** The page's document holds one more change: read again, it is no longer the session's own. */
  const follow = (patches: readonly Patch[]) => {
    revision++;
    if (document !== made.doc) applyPatches(document, patches);
  };
  const step = (next: SyncStatus) => {
    status = next;
    tracker.look();
  };
  const a = {
    tracker,
    clock,
    cart,
    pay,
    done,
    comments: comments as [string, string],
    list,
    get asked() {
      return asked;
    },
    answer: (how: typeof answers) => (answers = how),
    say: () => {
      const work = tracker.work.value;
      return work === null ? null : awayText(work);
    },
    steps: () => tracker.work.value?.steps.map(({ key }) => key) ?? [],
    cut: () => step({ state: "connecting", stuck: "link" }),
    reread: () => step({ state: "connecting", reread: true }),
    hide() {
      front = false;
      tracker.look();
    },
    /** Back in front, its link live. */
    async back() {
      front = true;
      step({ state: "live" });
      await settle();
    },
    lag(is: boolean) {
      caughtUp = !is;
    },
    /** Another opening of the file, or another run of the server. */
    reopen(changes?: (doc: Document) => void, environment = opening.environment) {
      opening = { ...opening, environment, generation: opening.generation + 1 };
      revision = 0;
      requests = [];
      document = structuredClone(document);
      changes?.(document);
      tracker.reset();
    },
    opens: () => void (opening = { ...opening, generation: opening.generation + 1 }),
    arrives() {
      revision = 0;
      requests = [];
      document = structuredClone(document);
      tracker.reset();
    },
    /** The changes of a long time are not kept one by one: the text is read again. */
    skip(changes: (doc: Document) => void, count = 600) {
      revision += count;
      document = structuredClone(document);
      changes(document);
      tracker.reset();
    },
    /** One change of `author`, as the page gets it; `board`: told as a request of its own. */
    change(author: Author, name: string, input: unknown, board?: string | null, n = null) {
      const result = made.session.execute(name, input, { author, time: (time += 10_000) });
      if (!result.ok) throw new Error(result.message);
      follow(result.patches);
      if (board !== undefined && author.kind === "agent") a.request(author.id, board);
      tracker.changed({ revision, author, patches: result.patches, n });
      tracker.look();
    },
    request(agent: string, board: string | null, more: Partial<AgentRequest> = {}) {
      requests = [
        {
          agent,
          board,
          key: { kind: "change", revision },
          time: new Date(0).toISOString(),
          revision,
          changes: 1,
          undone: 0,
          nodeIds: board === null ? [] : [board],
          saved: "saved",
          calls: [],
          ...more,
        },
        ...requests,
      ];
    },
    make: (name: string, input: unknown) =>
      made.execute(name, input).output as { pageId?: string; nodeId?: string },
    rename: (author: Author, id: string, name: string) =>
      a.change(author, "setNodeProps", { nodeIds: [id], name }, id),
    /** `author` takes back the last change. */
    undo(author: Author) {
      const undone = made.session.undo();
      if (!undone.ok) throw new Error(undone.message);
      follow(undone.patches);
      tracker.changed({ revision, author, patches: undone.patches, n: null });
      tracker.look();
    },
    reply: (author: Author, commentId: string, text: string) =>
      a.change(author, "replyToComment", { commentId, text }),
    resolve: (author: Author, commentId: string) =>
      a.change(author, "resolveComment", { commentId }),
  };
  return a;
}

describe("what is told", () => {
  test("the boards and the comments, by agent, since the link was cut, and once", async () => {
    const a = away();
    a.rename(CLAUDE, a.done, "Seen");
    a.cut();
    a.rename(CLAUDE, a.cart, "Cart 2");
    a.rename(CLAUDE, a.cart, "Cart 3");
    a.rename(CLAUDE, a.pay, "Pay 2");
    for (const id of a.comments) a.resolve(CLAUDE, id);
    expect(a.say()).toBeNull();
    await a.back();
    expect(a.say()).toBe("claude changed 2 boards and resolved 2 comments.");
    expect(a.tracker.said.value).toBe(a.say()!);
    expect(a.steps()).toEqual([
      `board ${a.pay}`,
      `board ${a.cart}`,
      ...a.comments.map((id) => `resolved ${id}`),
    ]);
    a.tracker.dismiss();
    a.cut();
    await a.back();
    expect(a.say()).toBeNull();
    expect(a.tracker.said.value).toBe("");
  });

  test("what came while the page was hidden, though its link never ended", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    a.rename(CODEX, a.cart, "Cart 3");
    await a.back();
    expect(a.say()).toBe("codex changed 1 board. claude changed 1 board.");
    expect(a.tracker.work.value?.steps).toHaveLength(1);
    expect(a.tracker.work.value?.steps[0]?.agents.toSorted()).toEqual(["claude", "codex"]);
  });

  test("nothing of what the person saw as it came, did themselves, or that was undone", async () => {
    const a = away();
    a.rename(CLAUDE, a.cart, "Cart 2");
    a.resolve(CLAUDE, a.comments[0]);
    a.cut();
    a.rename(HUMAN, a.pay, "Mine");
    a.resolve(HUMAN, a.comments[1]);
    a.request("claude", a.done, { changes: 2, undone: 2 });
    await a.back();
    expect(a.say()).toBeNull();
  });

  test("a comment resolved and then reopened is not, and one of pages, tokens or notes is said", async () => {
    const a = away();
    a.cut();
    a.resolve(CLAUDE, a.comments[0]);
    a.change(CLAUDE, "resolveComment", { commentId: a.comments[0], resolved: false });
    a.change(CLAUDE, "setNotes", { text: "New" }, null);
    await a.back();
    expect(a.say()).toBe("claude changed the pages, tokens or notes.");
  });

  test("nothing until the design is as on the server", async () => {
    const a = away();
    a.cut();
    a.lag(true);
    await a.back();
    a.rename(CLAUDE, a.cart, "Cart 2");
    expect(a.say()).toBeNull();
    a.lag(false);
    a.rename(CLAUDE, a.pay, "Pay 2");
    await settle();
    expect(a.say()).toBe("claude changed 2 boards.");
  });

  test("what was done before they were back and comes after, and not what is done after", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    // The server has made two more: a board, and an answer to a comment.
    a.answer(async () => a.list({ revision: 13 }));
    await a.back();
    expect(a.say()).toBeNull();
    a.rename(CLAUDE, a.pay, "Pay 2");
    expect(a.say()).toBeNull();
    a.reply(CLAUDE, a.comments[0], "Which blue?");
    expect(a.say()).toBe("claude changed 2 boards and replied to 1 comment.");
    a.rename(CLAUDE, a.done, "Seen");
    expect(a.steps()).not.toContain(`board ${a.done}`);
    expect(a.asked).toBe(1);

    // The answer comes after what was done once they were back.
    const b = away();
    b.hide();
    b.rename(CLAUDE, b.cart, "Cart 2");
    const answer = Promise.withResolvers<WorkAnswer>();
    b.answer(() => answer.promise);
    const then = b.list();
    await b.back();
    b.rename(CLAUDE, b.pay, "Seen");
    b.reply(CLAUDE, b.comments[0], "Seen");
    b.resolve(CLAUDE, b.comments[1]);
    expect(b.say()).toBeNull();
    answer.resolve(then);
    await settle();
    expect(b.say()).toBe("claude changed 1 board.");
  });

  test.each([
    ["has no list", null],
    ["fails to give it", undefined],
  ])("what comes until the server answers, if it %s", async (_, answer) => {
    const a = away();
    a.answer(async () => answer);
    a.hide();
    const back = a.back();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await back;
    expect(a.say()).toBe("claude changed 1 board.");
  });

  test("an answer to a comment, which may be a question, and one resolved with it is told once", async () => {
    const a = away();
    a.reply(CLAUDE, a.comments[0], "Seen as it came");
    a.cut();
    a.reply(HUMAN, a.comments[0], "Mine");
    a.reply(CLAUDE, a.comments[0], "Which blue?");
    await a.back();
    expect(a.say()).toBe("claude replied to 1 comment.");
    expect(a.steps()).toEqual([`replied ${a.comments[0]}`]);
    a.tracker.dismiss();
    a.cut();
    a.reply(CLAUDE, a.comments[1], "Done");
    a.resolve(CLAUDE, a.comments[1]);
    a.reply(CLAUDE, a.comments[0], "Still: which blue?");
    await a.back();
    expect(a.say()).toBe("claude resolved 1 comment and replied to 1 comment.");
  });

  test("who answered a comment and who resolved it, each for their own part", async () => {
    const a = away();
    a.hide();
    a.reply(CLAUDE, a.comments[0], "Which blue?");
    a.reply(CODEX, a.comments[0], "The first");
    a.resolve(CODEX, a.comments[0]);
    await a.back();
    expect(a.say()).toBe("codex resolved 1 comment. claude replied to 1 comment.");
  });

  test("what an agent took back, only if the person had seen it", async () => {
    const a = away();
    a.rename(CLAUDE, a.cart, "Cart 2");
    a.cut();
    // For one request, the first change of which they saw: the board is as they left it.
    a.rename(CLAUDE, a.cart, "Cart 3");
    a.undo(CLAUDE);
    await a.back();
    expect(a.say()).toBeNull();
    a.cut();
    a.undo(CLAUDE);
    await a.back();
    expect(a.say()).toBe("claude changed 1 board.");
  });

  test("every board of one large write", async () => {
    const a = away();
    const { pageId } = a.make("createPage", { name: "Many" });
    const boards = Array.from(
      { length: MAX_WORK_REQUESTS + 1 },
      (_, i) => a.make("createArtboard", { pageId, name: `B${i}`, width: 10, height: 10 }).nodeId!,
    );
    a.tracker.reset();
    a.cut();
    a.change(CLAUDE, "setStyles", {
      nodeIds: boards,
      declarations: [{ property: "opacity", value: "0.5" }],
    });
    await a.back();
    expect(a.say()).toBe(`claude changed ${boards.length} boards.`);
  });
});

describe("a history that is not whole", () => {
  test("gives no count: the server was started again, and the design is another", async () => {
    const a = away();
    a.cut();
    a.reopen((doc) => void (doc.nodes[a.cart]!.name = "Other"), "e2");
    await a.back();
    expect(a.say()).toBe(
      "This design changed. Its history is incomplete: what agents did is not known.",
    );
    expect(a.steps()).toEqual([]);
  });

  test("says nothing when it was started again and nothing was done", async () => {
    const a = away();
    a.cut();
    a.reopen(undefined, "e2");
    await a.back();
    expect(a.say()).toBeNull();
    // What is done after counts as ever.
    a.cut();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    expect(a.say()).toBe("claude changed 1 board.");
  });

  test("a change seen to come before the server was started again is still missing", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    a.reopen();
    await a.back();
    expect(a.say()).toContain("Its history is incomplete");
  });

  test("what the server knows of its new opening is there to be seen", async () => {
    const a = away();
    a.cut();
    a.reopen((doc) => void (doc.nodes[a.cart]!.name = "Other"), "e2");
    a.request("claude", a.cart, { revision: 1 });
    await a.back();
    expect(a.say()).toContain("Its history is incomplete");
    expect(a.steps()).toEqual([`board ${a.cart}`]);
  });

  test("a file read again in front of the person is nothing they missed", async () => {
    const a = away();
    a.reread();
    a.reopen((doc) => void (doc.nodes[a.cart]!.name = "Other"));
    await a.back();
    expect(a.say()).toBeNull();
    // Hidden before its text came, they did not see it.
    a.reread();
    a.hide();
    a.reopen((doc) => void (doc.nodes[a.cart]!.name = "Another"));
    await a.back();
    expect(a.say()).toContain("Its history is incomplete");
  });

  test("past what the server keeps, and from one that keeps none", async () => {
    const a = away();
    a.cut();
    for (let i = 0; i < MAX_WORK_REQUESTS; i++) a.request("claude", a.cart, { revision: 12 + i });
    a.skip((doc) => void (doc.nodes[a.cart]!.name = "Other"));
    await a.back();
    expect(a.say()).toBe(
      "Agents changed this design. Its history is incomplete: this may not be all they did.",
    );
    expect(a.steps()).toEqual([`board ${a.cart}`]);

    const old = away();
    old.answer(async () => null);
    old.cut();
    old.skip(() => undefined);
    await old.back();
    expect(old.say()).toBeNull();
    old.cut();
    old.skip((doc) => void (doc.nodes[old.cart]!.name = "Other"));
    await old.back();
    expect(old.say()).toContain("what agents did is not known");
  });

  test("a list cut short by one large write is said to be", async () => {
    const a = away();
    a.cut();
    // All of one change, the first one after they left: there may have been more of it.
    for (let i = 0; i < MAX_WORK_REQUESTS; i++) a.request("claude", a.cart, { revision: 11 });
    a.skip((doc) => void (doc.nodes[a.cart]!.name = "Other"));
    await a.back();
    expect(a.say()).toContain("Its history is incomplete");
  });

  test("of changes not kept one by one, a board is told by who the server names, if it differs", async () => {
    const a = away();
    a.cut();
    a.skip((doc) => {
      doc.nodes[a.cart]!.name = "Other";
      doc.nodes[a.done]!.name = "By a person";
    });
    a.request("claude", a.cart);
    // Of one made and then taken back, only the total is told.
    a.request("claude", a.pay, { changes: 2, undone: 1 });
    await a.back();
    expect(a.say()).toBe("claude changed 1 board.");
    expect(a.steps()).toEqual([`board ${a.cart}`]);
  });

  test("work taken back among changes not kept, which they may have seen, is said to be missing", async () => {
    const a = away();
    a.request("claude", a.cart, { revision: 9, undone: 1 });
    a.cut();
    a.skip((doc) => void (doc.nodes[a.cart]!.name = "As it was before"));
    await a.back();
    expect(a.say()).toContain("what agents did is not known");
  });

  test("a comment resolved among changes not kept is of nobody known, whoever worked for it", async () => {
    const a = away();
    a.cut();
    a.skip((doc) => void (doc.comments[a.comments[0]]!.resolved = true));
    a.request("claude", a.cart, { key: { kind: "comment", id: a.comments[0] }, revision: 8 });
    await a.back();
    expect(a.say()).toBe(
      "This design changed. Its history is incomplete: what agents did is not known.",
    );
    expect(a.steps()).toEqual([]);
  });

  test.each([
    ["does not answer", 0, () => Promise.resolve(undefined)],
    ["never ends its answer", WORK_WAIT_MS, (): Promise<undefined> => new Promise(() => undefined)],
  ] as const)("a server that %s is asked again, then it is said", async (_, wait, answer) => {
    const a = away();
    a.answer(answer);
    a.cut();
    a.skip((doc) => void (doc.nodes[a.cart]!.name = "Other"));
    await a.back();
    for (const isLast of [false, false, true]) {
      a.clock.advance(wait);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
      if (isLast) break;
      expect(a.say()).toBeNull();
      a.clock.advance(WORK_AGAIN_MS);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
    }
    expect(a.asked).toBe(3);
    expect(a.say()).toContain("Its history is incomplete");
  });

  test("the text of another opening on its way as they leave hides nothing done in it", async () => {
    const a = away();
    // The client knows the new opening before it has its text.
    a.opens();
    a.reread();
    a.hide();
    a.arrives();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    expect(a.say()).toBe("claude changed 1 board.");
  });
});

describe("gone again", () => {
  test("before it was told, it is told from the first leaving", async () => {
    const a = away();
    a.cut();
    a.skip((doc) => void (doc.nodes[a.cart]!.name = "Other"));
    a.request("claude", a.cart);
    a.answer(() => new Promise(() => undefined));
    await a.back();
    a.cut();
    a.answer(null);
    await a.back();
    expect(a.say()).toBe("claude changed 1 board.");
  });

  test("with the card still there, what they watch meanwhile is not added to it", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    a.rename(CLAUDE, a.pay, "Pay 2");
    a.resolve(CLAUDE, a.comments[0]);
    a.hide();
    a.rename(CLAUDE, a.done, "Done 2");
    await a.back();
    expect(a.steps()).toEqual([`board ${a.done}`, `board ${a.cart}`]);
  });

  test("with the card still there, no answer leaves what it had, and what is taken back goes", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    a.answer(async () => null);
    a.cut();
    a.skip((doc) => void (doc.nodes[a.pay]!.name = "Other"));
    await a.back();
    expect(a.steps()).toEqual([`board ${a.cart}`]);
    expect(a.say()).toContain("Its history is incomplete");

    const b = away();
    b.hide();
    b.rename(CLAUDE, b.cart, "Cart 2");
    await b.back();
    b.undo(CLAUDE);
    b.hide();
    b.rename(CLAUDE, b.pay, "Pay 2");
    await b.back();
    expect(b.steps()).toEqual([`board ${b.pay}`]);
  });

  test("with the card still there, a comment they opened again is no longer told", async () => {
    const a = away();
    a.hide();
    for (const id of a.comments) a.resolve(CLAUDE, id);
    await a.back();
    a.change(HUMAN, "resolveComment", { commentId: a.comments[0], resolved: false });
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    expect(a.say()).toBe("claude changed 1 board and resolved 1 comment.");
  });

  test("the one they are at stays, with the way back, though it is as it was before", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    const was = { page: null } as unknown as ViewState;
    a.tracker.reviewing.value = { key: "x", was, step: `board ${a.cart}` };
    a.rename(HUMAN, a.cart, "Cart");
    a.hide();
    a.rename(HUMAN, a.pay, "Mine");
    await a.back();
    expect(a.steps()).toEqual([`board ${a.cart}`]);
    a.tracker.reviewing.value = null;
    a.hide();
    a.rename(HUMAN, a.pay, "Mine 2");
    await a.back();
    expect(a.say()).toBeNull();
  });

  test("it is said aloud once, not each time the design is in front again", async () => {
    const a = away();
    a.hide();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    expect(a.tracker.said.value).toBe("claude changed 1 board.");
    a.hide();
    expect(a.tracker.said.value).toBe("");
    await a.back();
    expect([a.tracker.said.value, a.say()]).toEqual(["", "claude changed 1 board."]);
  });

  test("with the card still there, what comes adds to it, and nothing new leaves it as it is", async () => {
    const a = away();
    a.cut();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    const told = a.tracker.work.value;
    a.tracker.said.value = "";
    a.hide();
    await a.back();
    expect(a.tracker.work.value).toBe(told);
    expect(a.tracker.said.value).toBe("");
    a.tracker.taken.value = true;
    a.hide();
    a.rename(CLAUDE, a.pay, "Pay 2");
    await a.back();
    expect(a.say()).toBe("claude changed 2 boards.");
    expect(a.tracker.taken.value).toBe(false);
    // Its server started again meanwhile: what was told of the former opening stays there to be seen.
    a.cut();
    a.reopen(undefined, "e2");
    a.rename(CLAUDE, a.done, "Done 2");
    await a.back();
    expect(a.steps()).toEqual([`board ${a.done}`, `board ${a.pay}`, `board ${a.cart}`]);
  });
});
