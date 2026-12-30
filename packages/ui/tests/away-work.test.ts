// What agents did since the person last saw a design (#110): what is counted, from where, and what is said
// to be missing. The page around it, with a link that is cut: `document-page.test.ts`.

import {
  type AgentRequest,
  type AgentWork,
  type Author,
  createDocument,
  type Document,
  type DocumentWork,
  MAX_WORK_REQUESTS,
  type SyncClient,
  type SyncStatus,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { awayText, createAway, WORK_AGAIN_MS, type WorkAnswer } from "../src/away-work.ts";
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
    /** The changes of a long time are not kept one by one: the text is read again. */
    skip(changes: (doc: Document) => void, count = 600) {
      revision += count;
      document = structuredClone(document);
      changes(document);
      tracker.reset();
    },
    /** One change of `author`, as the page gets it; `board`: told as a request of its own. */
    change(author: Author, name: string, input: unknown, board?: string | null, n = null) {
      const result = made.session.execute(name, input, { author, time: 0 });
      if (!result.ok) throw new Error(result.message);
      revision++;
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
    rename: (author: Author, id: string, name: string) =>
      a.change(author, "setNodeProps", { nodeIds: [id], name }, id),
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
      ...a.comments.map((id) => `comment ${id}`),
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

  test("nothing until the design is as on the server: neither the changes missed, nor a later answer", async () => {
    const a = away();
    a.cut();
    a.lag(true);
    await a.back();
    expect(a.asked).toBe(0);
    a.lag(false);
    // The server tells of a change that is still on its way.
    a.answer(async () => {
      a.request("claude", a.pay, { revision: 12 });
      return a.list({ revision: 12 });
    });
    a.rename(CLAUDE, a.cart, "Cart 2");
    await settle();
    expect([a.asked, a.say()]).toEqual([1, null]);
    a.rename(CLAUDE, a.pay, "Pay 2");
    expect(a.say()).toBe("claude changed 2 boards.");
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
    await old.back();
    expect(old.say()).toBeNull();
    old.cut();
    old.rename(CLAUDE, old.cart, "Cart 2");
    await old.back();
    expect(old.say()).toContain("what agents did is not known");
  });

  test("a comment resolved among changes not kept is of who worked for it, or of nobody known", async () => {
    const a = away();
    a.cut();
    a.request("claude", a.cart, {
      key: { kind: "comment", id: a.comments[0] },
      revision: 100,
    });
    a.skip((doc) => void (doc.comments[a.comments[0]]!.resolved = true));
    await a.back();
    expect(a.say()).toBe("claude changed 1 board and resolved 1 comment.");
    a.tracker.dismiss();
    a.cut();
    a.skip((doc) => void (doc.comments[a.comments[1]]!.resolved = true));
    await a.back();
    expect(a.say()).toContain("Its history is incomplete");
  });

  test("a server that does not answer is asked again, then it is said", async () => {
    const a = away();
    a.answer(async () => undefined);
    a.cut();
    a.rename(CLAUDE, a.cart, "Cart 2");
    await a.back();
    for (const _ of [1, 2]) {
      expect(a.say()).toBeNull();
      a.clock.advance(WORK_AGAIN_MS);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await settle();
    }
    expect(a.asked).toBe(3);
    expect(a.say()).toContain("Its history is incomplete");
  });
});

describe("gone again", () => {
  test("before it was told, it is told from the first leaving", async () => {
    const a = away();
    a.cut();
    a.rename(CLAUDE, a.cart, "Cart 2");
    a.answer(() => new Promise(() => undefined));
    await a.back();
    a.cut();
    a.answer(null);
    await a.back();
    expect(a.say()).toBe("claude changed 1 board.");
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
