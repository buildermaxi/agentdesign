import { describe, expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  documentIds,
  heldIds,
  MAX_TAB_AGENTS,
  MAX_TABS,
  parseMainMessage,
  parseRendererMessage,
  type TabEntry,
} from "../src/index.ts";
import { MAX_LIBRARY_PATH_LENGTH } from "../src/library.ts";

const TAB: TabEntry = {
  id: 1,
  name: "Poster",
  path: "/a/Poster.opendesign",
  source: null,
  unsaved: false,
  agents: [],
};
/** One of the same name in a project of a server. */
const SHOP = { origin: "https://design.example.com", project: "5a0b", name: "Shop" };
const REPORT = {
  tabs: [TAB, { ...TAB, id: 2, source: SHOP }],
  active: 2,
  makes: { source: SHOP },
  windowButtons: true,
};
const tabs = (report: unknown) => parseMainMessage({ type: "tabs", report });

describe("the tabs the main process tells the bar", () => {
  test("a report is copied, Home shown or a tab", () => {
    const parsed = tabs(REPORT);
    expect<unknown>(parsed).toEqual({ ok: true, value: { type: "tabs", report: REPORT } });
    if (parsed.ok && parsed.value.type === "tabs") expect(parsed.value.report).not.toBe(REPORT);
    expect(tabs({ ...REPORT, active: null }).ok).toBe(true);
    expect(tabs({ tabs: [], active: null, makes: null, windowButtons: false }).ok).toBe(true);
    const many = Array.from({ length: MAX_TABS }, (_, i) => ({ ...TAB, id: i + 1 }));
    expect(tabs({ ...REPORT, tabs: many }).ok).toBe(true);
    expect(tabs({ ...REPORT, tabs: [...many, { ...TAB, id: 1000 }] }).ok).toBe(false);
  });

  test.each([
    { report: undefined },
    { report: [] },
    { report: { ...REPORT, extra: 1 } },
    { report: { tabs: REPORT.tabs, active: 2 } },
    { report: { ...REPORT, makes: undefined } },
    { report: { ...REPORT, makes: {} } },
    { report: { ...REPORT, makes: { source: { ...SHOP, origin: "file:///a" } } } },
    { report: { ...REPORT, windowButtons: 1 } },
    // The tab shown is one of the list, and an ID names one tab.
    { report: { ...REPORT, active: 3 } },
    { report: { ...REPORT, active: "2" } },
    { report: { ...REPORT, tabs: [TAB, TAB], active: 1 } },
  ])("rejects %j", ({ report }) => {
    expect(tabs(report).ok).toBe(false);
  });

  test.each([
    { id: 0 },
    { id: 1.5 },
    { name: 1 },
    { path: null },
    { path: "a".repeat(MAX_LIBRARY_PATH_LENGTH + 1) },
    { unsaved: "no" },
    { source: undefined },
    { source: "Shop" },
    { source: { ...SHOP, name: 1 } },
    { source: { ...SHOP, project: "../7c1d" } },
    { agents: "claude" },
    { agents: [1] },
    { agents: Array.from({ length: MAX_TAB_AGENTS + 1 }, () => "a") },
    { extra: 1 },
  ])("rejects a tab with %j", (change) => {
    const report = { tabs: [{ ...TAB, ...change }], active: null, windowButtons: false };
    expect(tabs(report).ok).toBe(false);
  });

  test("`background` says nothing more", () => {
    expect<unknown>(parseMainMessage({ type: "background" })).toEqual({
      ok: true,
      value: { type: "background" },
    });
    expect(parseMainMessage({ type: "background", extra: 1 }).ok).toBe(false);
  });

  test.each([
    { type: "tab-name", id: 2 },
    { type: "status-gone", message: "Could not rename it." },
  ])("%j is read as it is", (message) => {
    expect<unknown>(parseMainMessage(message)).toEqual({ ok: true, value: message });
  });

  test.each([
    { type: "tab-name" },
    { type: "tab-name", id: 0 },
    { type: "tab-name", id: null },
    { type: "tab-name", id: 1, name: "a" },
    { type: "status-gone" },
    { type: "status-gone", message: 1 },
  ])("rejects %j", (message) => {
    expect(parseMainMessage(message).ok).toBe(false);
  });
});

describe("what the window asks of the tabs", () => {
  test.each([
    { type: "tab-activate", id: 3 },
    { type: "tab-activate", id: null },
    { type: "tab-close", id: 3 },
    { type: "tab-edit", id: 3 },
    { type: "tab-rename", id: 3, name: "Landing" },
    { type: "tab-rename", id: 3, name: null },
    { type: "tab-move", id: 3, index: 0 },
    { type: "tab-move", id: 3, index: MAX_TABS - 1 },
  ])("accepts %j", (message) => {
    expect<unknown>(parseRendererMessage(message)).toEqual({ ok: true, value: message });
  });

  test.each([
    { type: "tab-activate" },
    { type: "tab-activate", id: 0 },
    { type: "tab-activate", id: 1, extra: 1 },
    { type: "tab-close", id: null },
    { type: "tab-edit", id: 0 },
    { type: "tab-edit", id: 1, name: "a" },
    { type: "tab-rename", id: 1 },
    { type: "tab-rename", id: "1", name: "a" },
    { type: "tab-rename", id: 1, name: 2 },
    { type: "tab-rename", id: 1, name: "a".repeat(MAX_LIBRARY_PATH_LENGTH + 1) },
    { type: "tab-close", id: "1" },
    { type: "tab-move", id: 1 },
    { type: "tab-move", id: 1, index: -1 },
    { type: "tab-move", id: 1, index: 0.5 },
    { type: "tab-move", id: 1, index: MAX_TABS },
  ])("rejects %j", (message) => {
    expect(parseRendererMessage(message).ok).toBe(false);
  });
});

describe("what a page tells of its document", () => {
  test("no more agents than a tab shows", () => {
    const told = [MAX_TAB_AGENTS, MAX_TAB_AGENTS + 1].map((count) =>
      parseRendererMessage({
        type: "document-state",
        path: "/a.opendesign",
        unsaved: false,
        agents: Array.from({ length: count }, () => "a"),
      }),
    );
    expect(told.map(({ ok }) => ok)).toEqual([true, false]);
  });
});

describe("which document holds an ID", () => {
  test("pages, nodes, comments and replies are held; names of the language are not", () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "t" });
    const author = { kind: "human" } as const;
    let time = 0;
    const run = (name: string, input: unknown) => {
      const result = session.execute(name, input, { author, time: ++time });
      if (!result.ok) throw new Error(result.message);
      return result.output as Record<string, string>;
    };
    const pageId = run("createPage", { name: "P" }).pageId as string;
    const nodeId = run("createArtboard", { pageId, name: "A", width: 10, height: 10 })
      .nodeId as string;
    const commentId = run("addComment", { nodeId, text: "Bigger" }).commentId as string;
    const replyId = run("replyToComment", { commentId, text: "Done" }).replyId as string;
    const held = [replyId, nodeId, pageId, commentId];
    expect(heldIds(session.document, ["9-z", ...held, "constructor", "__proto__"])).toEqual(held);
    expect(documentIds(session.document).toSorted()).toEqual(held.toSorted());
  });
});
