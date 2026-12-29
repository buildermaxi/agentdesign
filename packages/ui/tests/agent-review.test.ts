import { describe, expect, test } from "bun:test";
import type {
  AgentCall,
  AgentCheck,
  AgentRequest,
  AgentsReport,
  AgentWork,
  Document,
  DocumentWork,
} from "@opendesign/core";
import { HUMAN, settle } from "./helpers.ts";
import { LOCAL_DOCUMENT } from "./local-host.ts";
import { editorOn } from "./renderer.ts";

const TIME = new Date(0).toISOString();
const call = (id: number, partial: Partial<AgentCall> = {}): AgentCall => ({
  id,
  tool: "set_styles",
  agent: "claude",
  time: TIME,
  duration: 12,
  failure: null,
  ...partial,
});

const callRows = (group: Element) => group.querySelectorAll(".od-agents-calls > li").length;

/** The panel over a design of two pages, told of the agents' work. */
function review() {
  const e = editorOn({}, { animations: false });
  const doc = () => (e.ask({ kind: "read" }) as { document: Document }).document;
  const [home] = Object.keys(doc().pages) as [string];
  const { pageId: away } = e.run("createPage", { name: "Away" }) as { pageId: string };
  const { nodeId: far } = e.run("createArtboard", {
    pageId: away,
    name: "Far",
    width: 100,
    height: 100,
  }) as { nodeId: string };
  e.names.set(far, "Far");
  e.layout.Far = { x: 0, y: 0, width: 100, height: 100 };
  const { commentId } = e.run("addComment", { nodeId: e.ids.A, text: "Wider?" }, HUMAN);

  const request = (partial: Partial<AgentRequest> = {}): AgentRequest => ({
    agent: "claude",
    board: e.ids.A,
    key: { kind: "comment", id: commentId as string },
    time: TIME,
    revision: 1,
    changes: 1,
    undone: 0,
    nodeIds: [e.ids.Card],
    saved: "saved",
    calls: [1],
    ...partial,
  });
  const check = (partial: Partial<AgentCheck> = {}): AgentCheck => ({
    call: 9,
    agent: "claude",
    board: e.ids.A,
    tool: "lint",
    time: TIME,
    revision: 1,
    nodeIds: [e.ids.A],
    modes: [],
    widths: [],
    result: {
      state: "done",
      findings: 0,
      filtered: 0,
      skipped: [],
      notChecked: [],
      fontsLate: false,
    },
    ...partial,
  });
  const tell = async (
    work: Partial<DocumentWork> | AgentWork | null,
    calls: AgentCall[] = [call(1)],
  ) => {
    const own: DocumentWork = {
      document: LOCAL_DOCUMENT,
      generation: 1,
      // What the server has now, which is what the page shows.
      revision: e.saves(),
      requests: [],
      checks: [],
      failures: [],
      reads: [],
      ...(Array.isArray(work) ? {} : work),
    };
    const report: AgentsReport = {
      server: { state: "on", url: "http://x" },
      bridge: "/b.mjs",
      client: "codex",
      agents: [],
      calls,
      work: work === null || Array.isArray(work) ? work : [own],
      setup: null,
    };
    e.deliver({ type: "agents", report, focus: false });
    await settle();
  };
  const root = () => e.container.querySelector<HTMLElement>(".od-review");
  const groups = () => [...e.container.querySelectorAll<HTMLElement>(".od-review-group")];
  const button = (text: string, within: Element | null = root()) => {
    const found = [...(within?.querySelectorAll("button") ?? [])];
    return found.find((one) => one.textContent === text) as HTMLButtonElement;
  };
  const press = async (text: string, within?: Element) => {
    const found = button(text, within);
    found.focus();
    found.click();
    await settle();
  };
  const said = () => root()?.querySelector('[role="status"]')?.textContent;
  const page = () => e.container.querySelector<HTMLElement>("[data-od-page]")?.dataset.odPage;
  const focused = () => e.container.ownerDocument.activeElement as HTMLElement;
  return {
    ...e,
    doc,
    home,
    away,
    far,
    commentId: commentId as string,
    request,
    check,
    tell,
    root,
    groups,
    button,
    press,
    said,
    page,
    focused,
  };
}

describe("the agents' changes in the design shown", () => {
  test("show by agent and board, a line for each request, in the words of who asked", async () => {
    const r = review();
    const transaction = { kind: "transaction", id: "t" } as const;
    await r.tell(
      {
        requests: [
          r.request(),
          r.request({ board: r.far, key: transaction, calls: [] }),
          r.request({ agent: "codex", key: { kind: "change", revision: 2 }, calls: [2] }),
          r.request({ board: null, key: { kind: "change", revision: 3 }, nodeIds: [], calls: [] }),
          r.request({ key: { kind: "comment", id: "gone" }, changes: 3, undone: 1, calls: [] }),
        ],
      },
      [call(2, { agent: "codex", tool: "set_text" }), call(1)],
    );
    expect(r.groups().map((group) => group.getAttribute("aria-label"))).toEqual([
      "claude, A",
      "claude, Far",
      "codex, A",
      "claude, Pages, tokens and notes",
    ]);
    const titles = r
      .groups()
      .map((group) =>
        [...group.querySelectorAll(".od-review-title")].map(({ textContent }) => textContent),
      );
    expect(titles[0]).toEqual(["“Wider?”", "For a deleted comment"]);
    expect(titles[1]).toEqual(["Applied as one step"]);
    expect(titles[2]![0]).not.toBe("");
    expect(titles[3]).toEqual(["Changed the design"]);
    expect(r.groups()[0]?.textContent).toContain("3 changes · Saved · 1 undone");
    // Pages, tokens and notes are on no board: there is nowhere to go.
    expect(r.button("Show change", r.groups()[3]!)).toBeUndefined();
  });

  test("an edit, its save and a check are three things, each said", async () => {
    const r = review();
    const states = async (partial: Partial<AgentRequest>) => {
      await r.tell({ requests: [r.request(partial)] });
      return r.groups()[0]!.querySelector("[data-state]")!.textContent;
    };
    expect(await states({ saved: "pending" })).toBe("Not saved yet");
    expect(await states({ saved: "failed" })).toBe("Could not be saved");
    expect(await states({ saved: "saved" })).toBe("Saved");
    expect(r.groups()[0]?.textContent).toContain("Not checked since its last change.");
    expect(await states({ undone: 1 })).toBe("Undone");
    // There is nothing of it left to check.
    expect(r.groups()[0]?.textContent).not.toContain("Not checked");
    await r.tell({ requests: [r.request()], checks: [r.check()] });
    expect(r.groups()[0]?.textContent).toContain("nothing found");
    expect(r.groups()[0]?.textContent).not.toContain("Not checked");
  });

  test("a check says what it looked at and what it did not", async () => {
    const r = review();
    r.run("addMode", { name: "dark" }, HUMAN);
    await r.tell({
      requests: [r.request()],
      checks: [
        r.check({
          call: 7,
          nodeIds: [r.ids.Card],
          modes: ["dark"],
          result: {
            state: "done",
            findings: 2,
            filtered: 3,
            skipped: ["contrast"],
            notChecked: ["missing-font"],
            fontsLate: true,
          },
        }),
        r.check({ call: 8, agent: "codex", tool: "render_breakpoints", widths: [390, 768] }),
        r.check({ call: 9, result: { state: "unavailable", reason: "timeout" } }),
      ],
    });
    const rows = [...r.root()!.querySelectorAll<HTMLElement>(".od-review-check")];
    expect(rows.map(({ dataset }) => dataset.state)).toEqual(["found", "clear", "unavailable"]);
    for (const part of [
      "2 findings",
      "One layer · dark",
      "3 less severe left out",
      "Not asked for: contrast",
      "Could not check: missing-font",
      "Another font stood for one still downloading",
    ]) {
      expect(rows[0]?.textContent).toContain(part);
    }
    expect(rows[1]?.textContent).toContain("390, 768 px wide");
    expect(rows[1]?.textContent).toContain("By codex");
    // Not looked at is not nothing found.
    expect(rows[2]?.textContent).toContain("not available (timeout)");
    expect(rows[2]?.textContent).not.toContain("nothing found");
  });

  test("a board that was only checked shows, by who checked it", async () => {
    const r = review();
    const unavailable = { state: "unavailable", reason: "timeout" } as const;
    await r.tell({
      requests: [r.request()],
      checks: [r.check({ board: r.far, nodeIds: [r.far], result: unavailable }), r.check()],
    });
    expect(r.groups().map((group) => group.getAttribute("aria-label"))).toEqual([
      "claude, A",
      "claude, Far",
    ]);
    const [changed, looked] = r.groups();
    expect(looked?.textContent).toContain("not available (timeout)");
    expect(looked?.querySelectorAll(".od-review-check")).toHaveLength(1);
    // Checked by another than who changed it, it stays with the board's.
    await r.tell({ requests: [r.request()], checks: [r.check({ agent: "codex" })] });
    expect(r.groups()).toHaveLength(1);
    expect(changed?.textContent).toContain("By codex");
  });

  test("a check ends as the page changes its board, before the server tells so", async () => {
    const r = review();
    const color = (nodeId: string, value: string, author = HUMAN) =>
      r.run(
        "setStyles",
        { nodeIds: [nodeId], declarations: [{ property: "color", value }] },
        author,
      );
    const shown = () => r.root()!.querySelectorAll(".od-review-check").length;
    const before = r.saves();
    const told = { requests: [r.request()], checks: [r.check()], revision: before };
    await r.tell(told);
    expect(shown()).toBe(1);
    // Another board: what the check looked at is the same.
    color(r.far, "red");
    await settle();
    expect(shown()).toBe(1);
    color(r.ids.Card, "red");
    await settle();
    expect(shown()).toBe(0);
    expect(r.root()?.textContent).toContain("Not checked since its last change.");
    // A report from before the change says nothing of what shows now.
    await r.tell(told);
    expect(shown()).toBe(0);
    await r.tell({ ...told, revision: r.saves() });
    expect(shown()).toBe(1);
    r.run("setToken", { name: "--ink", type: "color", value: "#000000" }, HUMAN);
    await settle();
    expect(shown()).toBe(0);
  });

  test("a call that failed is always there; the others once asked for", async () => {
    const r = review();
    const failure = { reason: "unknown-node", message: "No node x." };
    await r.tell(
      {
        requests: [r.request({ calls: [1, 2] })],
        failures: [
          { call: 3, agent: "claude", board: r.far },
          { call: 4, agent: "claude", board: null },
        ],
      },
      [
        call(4, { tool: "get_node", failure }),
        call(3, { failure }),
        call(2, { failure }),
        call(1, { tool: "insert_html" }),
      ],
    );
    const [first, second, none] = r.groups();
    expect([first!, second!, none!].map(callRows)).toEqual([1, 1, 1]);
    expect(first?.textContent).toContain("No node x.");
    const more = r.button("2 calls", first!);
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await r.press("2 calls", first!);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(callRows(first!)).toBe(2);
  });

  test("only this design's, in this opening, and nothing at all from a server that tells none", async () => {
    const r = review();
    const elsewhere = { revision: 1, requests: [r.request()], checks: [], failures: [], reads: [] };
    await r.tell([
      { document: "another", generation: 1, ...elsewhere },
      { document: LOCAL_DOCUMENT, generation: 2, ...elsewhere },
    ]);
    expect(r.root()).not.toBeNull();
    expect(r.groups()).toEqual([]);
    await r.tell(null);
    expect(r.root()).toBeNull();
  });
});

describe("Show change", () => {
  // The camera, which moves only in a viewport that has a size, is in `culling.test.ts`.
  test("goes there and back: the page and the selection as they were", async () => {
    const r = review();
    r.click(250, 50);
    expect(r.selected()).toEqual(["D"]);
    await r.tell({
      requests: [r.request({ board: r.far, nodeIds: [r.far] }), r.request()],
    });
    const [there, here] = r.groups();
    await r.press("Show change", there);
    expect(r.selected()).toEqual(["Far"]);
    // From one to the next, the view to go back to is still the person's own.
    await r.press("Show change", here);
    expect(r.selected()).toEqual(["Card"]);
    expect(r.button("Show change", here!)).toBeUndefined();
    await r.press("Back to your view", here);
    expect(r.selected()).toEqual(["D"]);
    expect(r.button("Back to your view")).toBeUndefined();
    // Nothing was written: it is a look.
    expect(r.ask({ kind: "undo" }).ok).toBe(true);
  });

  test("goes back to where the person went meanwhile, not to where they were long before", async () => {
    const r = review();
    await r.tell({ requests: [r.request({ board: r.far, nodeIds: [r.far] }), r.request()] });
    const [there, here] = r.groups();
    await r.press("Show change", here);
    // They go on by themselves, without asking for the view before.
    r.click(250, 50);
    expect(r.selected()).toEqual(["D"]);
    await r.press("Show change", there);
    expect(r.selected()).toEqual(["Far"]);
    await r.press("Back to your view", there);
    expect(r.selected()).toEqual(["D"]);
  });

  test("is one button, which keeps the keys and says what it does", async () => {
    const r = review();
    await r.tell({ requests: [r.request()] });
    const show = r.button("Show change");
    expect(show.getAttribute("aria-label")).toBe("Show change: “Wider?”, A");
    await r.press("Show change");
    expect(r.focused()).toBe(r.button("Back to your view"));
    await r.press("Back to your view");
    expect(r.focused()).toBe(r.button("Show change"));
  });

  test("what was deleted since shows its board; a locked one says it cannot be shown", async () => {
    const r = review();
    await r.tell({ requests: [r.request()] });
    r.run("deleteNodes", { nodeIds: [r.ids.Card] });
    await r.tell({ requests: [r.request()] });
    await r.press("Show change");
    expect(r.selected()).toEqual(["A"]);
    await r.press("Back to your view");
    r.run("setNodeProps", { nodeIds: [r.ids.A], locked: true });
    await r.tell({ requests: [r.request()] });
    await r.press("Show change");
    expect(r.selected()).toEqual([]);
    expect(r.button("Back to your view")).toBeUndefined();
    expect(r.container.textContent).toContain("it cannot be shown");
  });

  test("the way back stays once the request left the list, and not in another design", async () => {
    const r = review();
    r.click(250, 50);
    await r.tell({ requests: [r.request()] });
    await r.press("Show change");
    await r.tell({ requests: [] });
    await r.press("Back to your view");
    expect(r.selected()).toEqual(["D"]);
    await r.tell({ requests: [r.request()] });
    await r.press("Show change");
    r.load();
    await r.tell({ requests: [] });
    expect(r.button("Back to your view")).toBeUndefined();
  });
});

describe("work that comes in", () => {
  test("leaves the way back, and the keys on it, however many requests and wherever its board goes", async () => {
    const r = review();
    const mine = r.request({ key: { kind: "change", revision: 1 } });
    await r.tell({ requests: [r.request({ board: r.far, calls: [] }), mine] });
    await r.press("Show change", r.groups()[1]);
    const back = r.focused();
    expect(back.textContent).toBe("Back to your view");
    const newer = Array.from({ length: 6 }, (_, i) =>
      r.request({ key: { kind: "change", revision: 10 + i }, calls: [] }),
    );
    await r.tell({ requests: [...newer, r.request({ board: r.far, calls: [] }), mine] });
    expect(back.isConnected).toBe(true);
    expect(r.focused()).toBe(back);
    // Pressed, it is the same button, and its line stays under the keys.
    await r.press("Back to your view");
    expect(r.focused()).toBe(back);
    expect(back.textContent).toBe("Show change");
    await r.press("Show change", back.closest("li")!);
    // The server forgot the request: another button has the way back, and the keys.
    await r.tell({ requests: newer });
    expect(r.focused().textContent).toBe("Back to your view");
  });

  test("moves neither the page, the camera, the selection nor the focus", async () => {
    const r = review();
    r.click(250, 50);
    r.wheel(50, 50, { deltaY: 40 });
    await r.tell({ requests: [r.request()] });
    r.button("1 call").focus();
    const before = [r.shownCamera(), r.selected()];
    const button = r.focused();
    r.run("setStyles", {
      nodeIds: [r.far],
      declarations: [{ property: "color", value: "red" }],
    });
    await r.tell({
      requests: [r.request({ board: r.far, nodeIds: [r.far] }), r.request({ changes: 2 })],
      checks: [r.check()],
    });
    expect([r.shownCamera(), r.selected()]).toEqual(before);
    expect(r.focused()).toBe(button);
    expect(button.isConnected).toBe(true);
  });

  test("is said once: what was there at first is not, nor what waits for its save", async () => {
    const r = review();
    await r.tell({ requests: [r.request()] });
    expect(r.said()).toBe("");
    const next = (partial: Partial<AgentRequest>) => ({
      requests: [r.request({ board: r.far, calls: [], ...partial }), r.request()],
    });
    await r.tell(next({ saved: "pending" }));
    expect(r.said()).toBe("");
    await r.tell(next({}));
    expect(r.said()).toBe("claude changed Far, saved.");
    // Two changes more, each saved in turn: nothing new is said of it.
    await r.tell(next({ saved: "pending", changes: 2 }));
    await r.tell(next({ changes: 3 }));
    await r.tell({ ...next({ changes: 3 }), checks: [r.check()] });
    expect(r.said()).toEndWith("of A: nothing found.");
    await r.tell({ ...next({ changes: 3, saved: "failed" }), checks: [r.check()] });
    expect(r.said()).toBe("claude's changes to Far could not be saved.");
    await r.tell({ ...next({ changes: 3, undone: 3 }), checks: [r.check()] });
    expect(r.said()).toBe("claude's changes to Far were undone.");
  });

  test("a check that could not look is said once, though its call is told as failed later", async () => {
    const r = review();
    const failure = { reason: "timeout", message: "Too slow." };
    const calls = [call(9, { tool: "lint", failure }), call(1)];
    const requests = [r.request()];
    await r.tell({ requests }, calls.slice(1));
    const unavailable = { state: "unavailable", reason: "timeout" } as const;
    await r.tell({ requests, checks: [r.check({ result: unavailable })] }, calls);
    const said = r.said();
    expect(said).toEndWith("not available (timeout).");
    const failures = [{ call: 9, agent: "claude", board: r.ids.A }];
    await r.tell({ requests, failures }, calls);
    expect(r.said()).toBe(said);
  });
});
