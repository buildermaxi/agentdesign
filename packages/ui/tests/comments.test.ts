import { describe, expect, test } from "bun:test";
import {
  type AgentsReport,
  type Comment,
  type Document,
  HISTORY_LIMIT,
  serializeDocument,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import { authorName, createCommentLayer } from "../src/comments.ts";
import { editor, HUMAN, page, settle } from "./helpers.ts";
import { AGENT, editorOn } from "./renderer.ts";

type E = ReturnType<typeof editorOn>;

/** What the Agents panel shows, for the tests where it takes the thread's place. */
const AGENTS: AgentsReport = {
  server: { state: "on", url: "http://x", remote: false },
  bridge: "/b.mjs",
  client: "codex",
  agents: [],
  calls: [],
  work: null,
  setup: null,
};

function doc(e: E): Document {
  return (e.ask({ kind: "read" }) as { document: Document }).document;
}

function onlyComment(e: E): [string, Comment] {
  const entries = Object.entries(doc(e).comments);
  expect(entries).toHaveLength(1);
  return entries[0]!;
}

const query = <T extends Element>(e: E, selector: string) =>
  e.container.querySelector(selector) as T | null;
const panel = (e: E) => query<HTMLElement>(e, ".od-comment-panel")!;
const field = (e: E) => query<HTMLTextAreaElement>(e, ".od-comment-field")!;
const pins = (e: E) => [...e.container.querySelectorAll<HTMLElement>(".od-comment-pin")];
const pin = (e: E, id: string) => query<HTMLButtonElement>(e, `[data-od-comment="${id}"]`);

function buttonNamed(e: E, label: string): HTMLButtonElement {
  const found = [...panel(e).querySelectorAll("button")].find(
    (candidate) =>
      (candidate.textContent || candidate.getAttribute("aria-label")) === label &&
      !candidate.hidden,
  );
  if (found === undefined) throw new Error(`No button ${label}.`);
  return found;
}

function press(e: E, target: Element, key: string, init: { shiftKey?: boolean } = {}): void {
  target.dispatchEvent(
    new e.window.KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      shiftKey: init.shiftKey ?? false,
    }) as unknown as Event,
  );
}

function pointerDownOn(e: E, target: Element): void {
  target.dispatchEvent(
    new e.window.PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
    }) as unknown as Event,
  );
}

/** Writes `text` in the panel's field and sends it with Enter. */
function write(e: E, text: string): void {
  field(e).value = text;
  press(e, field(e), "Enter");
}

/** The comment tool (`C`), then a click at (x, y): the panel of a new comment there. */
function commentAt(e: E, x: number, y: number): void {
  e.key("c");
  e.click(x, y);
}

describe("comments on the canvas", () => {
  test("the comment tool writes a comment on the deepest node; Enter sends it, its thread opens", () => {
    const e = editorOn();
    commentAt(e, 25, 25);
    expect(panel(e).hidden).toBe(false);
    expect(panel(e).getAttribute("aria-label")).toBe("New comment");
    // Shift+Enter is a new line, not a send.
    field(e).value = "Wider?";
    press(e, field(e), "Enter", { shiftKey: true });
    expect(doc(e).comments).toEqual({});
    write(e, "  Wider?\nBy 40px  ");
    const [id, comment] = onlyComment(e);
    expect(comment).toMatchObject({
      node: e.ids.Inner,
      text: "Wider?\nBy 40px",
      author: { kind: "human" },
      resolved: false,
      replies: {},
    });
    expect(e.changes().at(-1)).toMatchObject({
      author: { kind: "human" },
      summary: { nodes: [], comments: [{ id, changes: ["created"] }] },
    });
    // Its thread is open, for a reply; its pin is shown.
    expect(panel(e).getAttribute("aria-label")).toBe("Comment");
    expect(panel(e).textContent).toContain("Wider?\nBy 40px");
    expect(field(e).getAttribute("aria-label")).toBe("Reply");
    expect(pin(e, id)?.getAttribute("aria-expanded")).toBe("true");
    // The click selected nothing: the tool is not a selection.
    expect(e.selected()).toEqual([]);
  });

  test("a click with the comment tool on empty canvas writes nothing; Escape leaves the tool", () => {
    const e = editorOn();
    commentAt(e, 150, 50);
    expect(panel(e).hidden).toBe(true);
    e.key("c");
    e.key("Escape");
    e.click(25, 25);
    expect(panel(e).hidden).toBe(true);
    expect(e.selected()).toEqual(["Card"]);
  });

  test("a reply, a resolve, a reopen and a delete from the panel, each an undoable change", () => {
    const e = editorOn();
    commentAt(e, 25, 25);
    write(e, "Wider?");
    const [id] = onlyComment(e);
    write(e, "Done");
    expect(field(e).value).toBe("");
    expect(Object.values(onlyComment(e)[1].replies)).toEqual([
      expect.objectContaining({ text: "Done", author: { kind: "human" } }),
    ]);
    expect(pin(e, id)?.textContent).toBe("2");
    buttonNamed(e, "Resolve thread").click();
    expect(onlyComment(e)[1].resolved).toBe(true);
    expect(pin(e, id)?.hasAttribute("data-od-resolved")).toBe(true);
    buttonNamed(e, "Reopen").click();
    expect(onlyComment(e)[1].resolved).toBe(false);
    expect(pin(e, id)?.hasAttribute("data-od-resolved")).toBe(false);
    // Past the merge window: the delete is an entry of its own.
    e.advance(3_600_000);
    buttonNamed(e, "Delete the comment").click();
    expect(doc(e).comments).toEqual({});
    expect(pin(e, id)).toBe(null);
    expect(panel(e).hidden).toBe(true);
    // Undone: the comment and its pin come back.
    e.ask({ kind: "undo" });
    expect(onlyComment(e)[0]).toBe(id);
    expect(pin(e, id)).not.toBe(null);
  });

  test("an empty comment is refused in the panel, which stays as it was", () => {
    const e = editorOn();
    commentAt(e, 25, 25);
    const saves = e.saves();
    write(e, "   ");
    expect(doc(e).comments).toEqual({});
    expect(e.saves()).toBe(saves);
    const error = query<HTMLElement>(e, ".od-comment-error")!;
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain("empty");
    expect(panel(e).hidden).toBe(false);
  });

  test("an agent's comment shows a pin; its resolve updates the pin; a click opens the thread", () => {
    const e = editorOn();
    const { commentId } = e.run("addComment", { nodeId: e.ids.Card, text: "Is this right?" });
    const shown = pin(e, commentId!)!;
    expect(shown.title).toBe("claude: Is this right?");
    expect(shown.hasAttribute("data-od-resolved")).toBe(false);
    e.run("resolveComment", { commentId });
    expect(shown.hasAttribute("data-od-resolved")).toBe(true);
    expect(shown.title).toBe("claude: Is this right? (resolved)");
    const selected = e.selected();
    pointerDownOn(e, shown);
    shown.click();
    expect(panel(e).hidden).toBe(false);
    expect(panel(e).textContent).toContain("claude");
    expect(buttonNamed(e, "Reopen")).toBeDefined();
    // The press on the pin was not the canvas's.
    expect(e.selected()).toEqual(selected);
    // A second click closes it.
    shown.click();
    expect(panel(e).hidden).toBe(true);
  });

  test("Escape or a press elsewhere closes the thread; what was typed is dropped", () => {
    const e = editorOn();
    commentAt(e, 25, 25);
    field(e).value = "draft";
    press(e, field(e), "Escape");
    expect(panel(e).hidden).toBe(true);
    commentAt(e, 25, 25);
    expect(field(e).value).toBe("");
    e.click(150, 50);
    expect(panel(e).hidden).toBe(true);
    expect(doc(e).comments).toEqual({});
  });

  test("a comment whose node was deleted is kept and shown detached; undone, it is attached again", () => {
    const e = editorOn();
    const { commentId } = e.run("addComment", { nodeId: e.ids.Inner, text: "Hm" });
    e.advance(3_600_000);
    e.run("deleteNodes", { nodeIds: [e.ids.Card] }, HUMAN);
    expect(Object.keys(doc(e).comments)).toEqual([commentId!]);
    const shown = pin(e, commentId!)!;
    expect(shown.hasAttribute("data-od-detached")).toBe(true);
    expect(shown.hidden).toBe(false);
    shown.click();
    const note = query<HTMLElement>(e, ".od-comment-note")!;
    expect(note.hidden).toBe(false);
    // With the panel's field focused, Undo is the field's: the document stays.
    expect(e.ask({ kind: "undo" })).toEqual({ ok: true, patches: [] });
    expect(shown.hasAttribute("data-od-detached")).toBe(true);
    press(e, field(e), "Escape");
    e.ask({ kind: "undo" });
    expect(shown.hasAttribute("data-od-detached")).toBe(false);
    shown.click();
    expect(note.hidden).toBe(true);
  });

  test("only the page shown has pins; detached comments show on every page", async () => {
    const e = editorOn();
    const { commentId: onA } = e.run("addComment", { nodeId: e.ids.A, text: "On A" });
    const { commentId: onCard } = e.run("addComment", { nodeId: e.ids.Card, text: "Gone" });
    e.run("deleteNodes", { nodeIds: [e.ids.Card] });
    expect(pins(e).map((shown) => shown.dataset.odComment)).toEqual([onA, onCard]);
    // The human adds a page: it is shown, and only the detached pin stays.
    await settle();
    e.container.querySelector<HTMLButtonElement>('[aria-label="Add a page"]')!.click();
    await settle();
    expect(pins(e).map((shown) => shown.dataset.odComment)).toEqual([onCard]);
  });

  test("an agent's name is shortened in the window", () => {
    expect(authorName({ kind: "human" })).toBe("You");
    expect(authorName({ kind: "agent", id: "a".repeat(50) })).toBe(`${"a".repeat(40)}…`);
  });
});

describe("the thread's panel", () => {
  test("takes the place of the right panel while a thread is open", async () => {
    const e = editorOn();
    const { commentId } = e.run("addComment", { nodeId: e.ids.Inner, text: "Hm" });
    await settle();
    const right = () => query<HTMLElement>(e, 'aside[data-side="right"]');
    const area = query<HTMLElement>(e, ".od-thread-area")!;
    expect([right() === null, area.hidden]).toEqual([false, true]);
    pin(e, commentId!)!.click();
    await settle();
    expect([right() === null, area.hidden]).toEqual([true, false]);
    expect(area.contains(panel(e))).toBe(true);
    buttonNamed(e, "Close").click();
    await settle();
    expect([right() === null, area.hidden]).toEqual([false, true]);
  });

  test("takes the Agents panel's place as it opens, with the keys, and waits behind one opened later", async () => {
    const e = editorOn();
    const areas = () => [
      query<HTMLElement>(e, ".od-agents-area")!.hidden,
      query<HTMLElement>(e, ".od-thread-area")!.hidden,
    ];
    const asked = () => e.sent.filter(({ type }) => type === "run-action");
    e.deliver({ type: "agents", report: AGENTS, focus: false });
    await settle();
    expect(areas()).toEqual([false, true]);
    commentAt(e, 25, 25);
    await settle();
    expect(areas()).toEqual([true, false]);
    expect(e.container.ownerDocument.activeElement).toBe(field(e));
    expect(asked()).toEqual([{ type: "run-action", action: "agents" }]);
    // A report on its way when it was closed does not bring it back.
    e.deliver({ type: "agents", report: AGENTS, focus: false });
    expect(areas()).toEqual([true, false]);
    e.deliver({ type: "agents", report: null, focus: false });
    field(e).value = "Half a th";
    e.deliver({ type: "agents", report: AGENTS, focus: true });
    await settle();
    expect(areas()).toEqual([false, true]);
    // What is pressed in it, its own way out too, leaves the thread as it was.
    pointerDownOn(e, query(e, ".od-agents")!);
    e.deliver({ type: "agents", report: null, focus: false });
    await settle();
    expect(areas()).toEqual([true, false]);
    expect(field(e).value).toBe("Half a th");
    expect(asked()).toHaveLength(1);
    // Behind it, a press on a pin brings the thread forward.
    write(e, "Wider?");
    e.deliver({ type: "agents", report: AGENTS, focus: false });
    field(e).value = "Or not";
    pin(e, onlyComment(e)[0])!.click();
    expect(areas()).toEqual([true, false]);
    expect(field(e).value).toBe("Or not");
    expect(asked()).toHaveLength(2);
  });

  test("what stands at the top left of the canvas is beside the left panel, or its button", async () => {
    const e = editorOn();
    const left = () =>
      query<HTMLElement>(e, ".od-canvas")!.style.getPropertyValue("--od-canvas-left");
    await settle();
    expect(left()).toBe("246px");
    query<HTMLButtonElement>(e, 'aside[data-side="left"] .od-panel-toggle')!.click();
    await settle();
    expect(left()).toBe("58px");
  });

  test("says which layer it is about, in its artboard, and when each message was written", () => {
    const e = editorOn();
    const { commentId } = e.run("addComment", { nodeId: e.ids.Inner, text: "Hm" });
    e.advance(5 * 60_000);
    pin(e, commentId!)!.click();
    const place = () =>
      [...query(e, ".od-comment-place")!.children].map((part) => part.textContent);
    expect(place()).toEqual(["A", "Inner"]);
    expect(query(e, ".od-comment-meta time")?.textContent).toBe("5 min ago");
    const { commentId: onA } = e.run("addComment", { nodeId: e.ids.A, text: "Hm" });
    pin(e, onA!)!.click();
    expect(place()).toEqual(["A"]);
  });

  test("a press on the bars or on the splitter keeps it, and what was typed", async () => {
    const e = editorOn();
    commentAt(e, 25, 25);
    field(e).value = "draft";
    await settle();
    for (const selector of [".od-bars button", ".od-splitter"]) {
      pointerDownOn(e, query(e, selector)!);
      expect([panel(e).hidden, field(e).value]).toEqual([false, "draft"]);
    }
  });
});

describe("review of #103: pins, panel and keys", () => {
  test("keys and editing menu items from a focused panel button never reach the canvas", () => {
    const e = editorOn();
    const { commentId } = e.run("addComment", { nodeId: e.ids.A, text: "Hm" });
    e.click(25, 25);
    expect(e.selected()).toEqual(["Card"]);
    pin(e, commentId!)!.click();
    const resolveButton = buttonNamed(e, "Resolve thread");
    resolveButton.focus();
    for (const key of ["Backspace", "Delete", "ArrowRight", "t"]) press(e, resolveButton, key);
    e.menu("duplicate");
    e.menu("delete");
    e.menu("select-all");
    expect(e.node("Card").relation).toBeDefined();
    expect(e.childNames("A")).toEqual(["Card"]);
    expect(e.selected()).toEqual(["Card"]);
    // Escape from a button closes the thread.
    press(e, resolveButton, "Escape");
    expect(panel(e).hidden).toBe(true);
  });
});

describe("review of #156: the palette over a comment draft", () => {
  test("a click on a palette row keeps the thread and what was typed", async () => {
    const e = editorOn();
    commentAt(e, 25, 25);
    field(e).value = "draft";
    e.menu("command-palette");
    await settle();
    const row = query<HTMLElement>(e, '[data-action="zoom-in"]')!;
    pointerDownOn(e, row);
    row.click();
    await settle();
    expect(query(e, ".od-palette-input")).toBe(null);
    expect(panel(e).hidden).toBe(false);
    expect(field(e).value).toBe("draft");
  });
});

const CLAUDE_WORKS = "claude is working on it";
const claimNote = (e: E) => query<HTMLElement>(e, ".od-comment-claim")!;
const claimed = (e: E, id: string) => pin(e, id)!.hasAttribute("data-od-claimed");
/** A comment of the human on A, its thread closed. */
function commented() {
  const e = editorOn();
  const { commentId } = e.run("addComment", { nodeId: e.ids.A, text: "Wider" }, HUMAN);
  return { e, id: commentId! };
}
const claim = (e: E, id: string, agent = "claude") =>
  e.ask({ kind: "claim", agent, commentId: id });

describe("a claimed comment (#202)", () => {
  test("its pin and its thread name the agent, until it is released", () => {
    const { e, id } = commented();
    expect(claimed(e, id)).toBe(false);
    pin(e, id)!.click();
    expect(claimNote(e).hidden).toBe(true);
    field(e).value = "half typed";
    const saves = e.saves();
    expect(claim(e, id)).toEqual({ ok: true });
    expect(claimed(e, id)).toBe(true);
    expect(pin(e, id)!.title).toContain(CLAUDE_WORKS);
    expect(pin(e, id)!.getAttribute("aria-label")).toContain(CLAUDE_WORKS);
    expect(claimNote(e).hidden).toBe(false);
    expect(claimNote(e).textContent).toBe(CLAUDE_WORKS);
    expect(field(e).value).toBe("half typed");
    expect(e.ask({ kind: "unclaim", agent: "claude", commentId: id })).toEqual({ ok: true });
    expect(claimed(e, id)).toBe(false);
    expect(pin(e, id)!.title).not.toContain("working");
    expect(claimNote(e).hidden).toBe(true);
    expect(e.saves()).toBe(saves);
  });

  test("one that ended on its own leaves the pin and the thread", () => {
    const { e, id } = commented();
    pin(e, id)!.click();
    claim(e, id);
    expect(claimNote(e).textContent).toBe(CLAUDE_WORKS);
    e.advance(WORKING_MARK_TTL_MS);
    expect(claimed(e, id)).toBe(false);
    expect(claimNote(e).hidden).toBe(true);
  });

  test("resolved, nobody works on it; reopened, nobody has it", () => {
    const { e, id } = commented();
    pin(e, id)!.click();
    claim(e, id);
    buttonNamed(e, "Resolve thread").click();
    expect(claimed(e, id)).toBe(false);
    expect(claimNote(e).hidden).toBe(true);
    buttonNamed(e, "Reopen").click();
    expect(claimed(e, id)).toBe(false);
  });

  test("a new comment's panel shows no claim", () => {
    const { e, id } = commented();
    pin(e, id)!.click();
    claim(e, id);
    press(e, panel(e), "Escape");
    commentAt(e, 250, 50);
    expect(claimNote(e).hidden).toBe(true);
  });

  test("a long agent name is shortened", () => {
    const { e, id } = commented();
    claim(e, id, "x".repeat(100));
    pin(e, id)!.click();
    expect(claimNote(e).textContent).toBe(`${"x".repeat(40)}… is working on it`);
  });
});

const undoButton = (e: E) => query<HTMLButtonElement>(e, ".od-comment-undo")!;
const goneNote = (e: E) => query<HTMLElement>(e, ".od-comment-gone")!;
const errorNote = (e: E) => query<HTMLElement>(e, ".od-comment-error")!;
const color = (e: E, name: "A" | "Card") => doc(e).nodes[e.ids[name]]?.styles.color;
/** The agent colors node `name` for comment `forComment` (for none without). */
const paint = (e: E, name: "A" | "Card", value: string, forComment?: string, author = AGENT) =>
  e.ask({
    kind: "execute",
    name: "setStyles",
    input: { nodeIds: [e.ids[name]], declarations: [{ property: "color", value }] },
    author,
    ...(forComment === undefined ? {} : { forComment }),
  });

describe("undoing what was made for a comment (#206)", () => {
  test("its thread offers it while there is something to undo, as one change of the human", async () => {
    const { e, id } = commented();
    const { commentId: other } = e.run("addComment", { nodeId: e.ids.Card, text: "?" }, HUMAN);
    const start = serializeDocument(doc(e));
    pin(e, id)!.click();
    expect(undoButton(e).hidden).toBe(true);
    expect(goneNote(e).hidden).toBe(true);
    field(e).value = "half typed";
    expect(paint(e, "A", "red", id)).toMatchObject({ ok: true });
    paint(e, "Card", "blue", other);
    paint(e, "A", "green", id, { kind: "agent", id: "codex" });
    expect(undoButton(e).hidden).toBe(false);
    const saves = e.saves();
    undoButton(e).focus();
    undoButton(e).click();
    await settle();
    expect([color(e, "A"), color(e, "Card")]).toEqual([undefined, "blue"]);
    expect(undoButton(e).hidden).toBe(true);
    expect(errorNote(e).hidden).toBe(true);
    // The keys stay in the panel: on the body, a Backspace would delete the selection.
    expect(e.container.ownerDocument.activeElement).toBe(field(e));
    expect(field(e).value).toBe("half typed");
    expect(e.saves()).toBe(saves + 1);
    expect(e.changes().at(-1)).toMatchObject({
      author: HUMAN,
      summary: { nodes: [{ id: e.ids.A, changes: ["restyled"] }] },
    });
    press(e, field(e), "Escape");
    e.ask({ kind: "undo" });
    expect(color(e, "A")).toBe("green");
    pin(e, id)!.click();
    expect(undoButton(e).hidden).toBe(false);
    undoButton(e).click();
    await settle();
    pin(e, other!)!.click();
    undoButton(e).click();
    await settle();
    expect(serializeDocument(doc(e))).toBe(start);
  });

  test("work for no comment offers nothing, nor does a new comment", () => {
    const { e, id } = commented();
    paint(e, "A", "red");
    pin(e, id)!.click();
    expect(undoButton(e).hidden).toBe(true);
    press(e, field(e), "Escape");
    paint(e, "A", "blue", id);
    commentAt(e, 25, 25);
    expect(panel(e).getAttribute("aria-label")).toBe("New comment");
    expect(undoButton(e).hidden).toBe(true);
  });

  test("a conflict names what changed and who did it; nothing is undone", async () => {
    const { e, id } = commented();
    paint(e, "A", "red", id);
    e.advance(1000);
    e.run(
      "setStyles",
      { nodeIds: [e.ids.A], declarations: [{ property: "color", value: "blue" }] },
      HUMAN,
    );
    pin(e, id)!.click();
    const saves = e.saves();
    undoButton(e).click();
    await settle();
    expect(errorNote(e).hidden).toBe(false);
    expect(errorNote(e).textContent).toContain("Nothing was undone: “A” changed again since (You)");
    expect(errorNote(e).textContent).not.toContain(e.ids.A);
    expect(color(e, "A")).toBe("blue");
    expect(e.saves()).toBe(saves);
    expect(undoButton(e).hidden).toBe(false);
  });

  test("after a reopen, a comment says that changes made before can no longer be undone", () => {
    const { e, id } = commented();
    // Neither answered nor resolved: the agent was still at work.
    paint(e, "A", "red", id);
    pin(e, id)!.click();
    expect(undoButton(e).hidden).toBe(false);
    expect(goneNote(e).hidden).toBe(true);
    const text = serializeDocument(doc(e));
    e.load(text);
    pin(e, id)!.click();
    expect(undoButton(e).hidden).toBe(true);
    expect(goneNote(e).hidden).toBe(false);
    // The file does not say whether there were any.
    expect(goneNote(e).textContent).toStartWith(
      "Any changes made for this comment before the file was opened can no longer be undone",
    );
    // Work done since is there to undo; the note still says what is not.
    paint(e, "A", "blue", id);
    expect([undoButton(e).hidden, goneNote(e).hidden]).toEqual([false, false]);
    // A comment made since the file was opened has nothing behind it.
    const { commentId: since } = e.run("addComment", { nodeId: e.ids.A, text: "?" }, HUMAN);
    pin(e, since!)!.click();
    expect(goneNote(e).hidden).toBe(true);
  });

  test("once its entries passed the history's limit, the thread says so", () => {
    const { e, id } = commented();
    paint(e, "A", "red", id);
    for (let i = 0; i < HISTORY_LIMIT; i++) {
      e.advance(1000);
      e.run("renamePage", { pageId: Object.keys(doc(e).pages)[0], name: `${i}` }, HUMAN);
    }
    pin(e, id)!.click();
    expect(undoButton(e).hidden).toBe(true);
    expect(goneNote(e).textContent).toContain(`past the last ${HISTORY_LIMIT} steps`);
  });

  test("pressed twice, it is asked for once; closed meanwhile, the thread says nothing", async () => {
    const { container } = page();
    const { doc: document, execute } = editor();
    const { pageId } = execute("createPage", { name: "P" }).output;
    const board = execute("createArtboard", { pageId, name: "B", width: 9, height: 9 }).output;
    const { commentId } = execute("addComment", { nodeId: board.nodeId, text: "?" }).output;
    const asked: ((refused: { ok: false; reason: string; message: string }) => void)[] = [];
    const comments = createCommentLayer(container, document, {
      runCommand: () => ({ ok: false, reason: "invalid-input", message: "No." }),
      work: () => ({ entries: 1, olderDropped: false, beforeOpen: false }),
      undoWork: () => new Promise((resolve) => asked.push(resolve)),
    });
    comments.refresh(pageId!);
    comments.open(commentId!);
    const undo = container.querySelector<HTMLElement>(".od-comment-undo")!;
    undo.click();
    undo.click();
    expect(asked).toHaveLength(1);
    comments.close();
    asked[0]!({ ok: false, reason: "busy", message: "Too late." });
    await settle();
    comments.open(commentId!);
    expect(container.querySelector<HTMLElement>(".od-comment-error")!.hidden).toBe(true);
    // The answer came: it may be asked for again.
    undo.click();
    expect(asked).toHaveLength(2);
  });
});

const offer = (e: E) => query<HTMLElement>(e, ".od-comment-reopen")!;
const comment = (e: E, id: string) => doc(e).comments[id]!;
const focused = (e: E) => e.container.ownerDocument.activeElement;
/** An agent did what comment `id` asked, said so and resolved it; its thread is open. */
function answered() {
  const { e, id } = commented();
  paint(e, "A", "red", id);
  e.run("replyToComment", { commentId: id, text: "Done" });
  e.run("resolveComment", { commentId: id, resolved: true });
  pin(e, id)!.click();
  return { e, id };
}
const undo = async (e: E) => {
  undoButton(e).click();
  await settle();
};

describe("a comment whose changes were undone, still resolved (#22)", () => {
  test("Reopen asks it again, its replies kept, and writes no message", async () => {
    const { e, id } = answered();
    const { replies } = comment(e, id);
    expect(offer(e).hidden).toBe(true);
    await undo(e);
    expect(offer(e).hidden).toBe(false);
    expect(offer(e).querySelector('[role="status"]')?.textContent).toContain("still resolved");
    expect(comment(e, id).resolved).toBe(true);
    // By keyboard, it is the next thing to press.
    expect(focused(e)).toBe(buttonNamed(e, "Reopen comment"));
    const saves = e.saves();
    buttonNamed(e, "Reopen comment").click();
    expect(comment(e, id)).toMatchObject({ resolved: false, replies });
    expect(e.saves()).toBe(saves + 1);
    expect(offer(e).hidden).toBe(true);
    expect(focused(e)).toBe(field(e));
  });

  test("Leave it resolved changes nothing, and is not asked again", async () => {
    const { e, id } = answered();
    await undo(e);
    const saves = e.saves();
    buttonNamed(e, "Leave it resolved").click();
    expect(offer(e).hidden).toBe(true);
    expect(e.saves()).toBe(saves);
    expect(comment(e, id).resolved).toBe(true);
    expect(focused(e)).toBe(field(e));
    press(e, field(e), "Escape");
    pin(e, id)!.click();
    expect(offer(e).hidden).toBe(true);
  });

  test("reopened by someone else meanwhile, it is offered no more, nor once resolved again", async () => {
    const { e, id } = answered();
    await undo(e);
    e.run("resolveComment", { commentId: id, resolved: false });
    expect(offer(e).hidden).toBe(true);
    // The keys do not fall on the canvas with the button.
    expect(focused(e)).toBe(field(e));
    e.run("resolveComment", { commentId: id, resolved: true });
    expect(offer(e).hidden).toBe(true);
  });

  test("once its changes are back, by Undo or by new ones, it is offered no more", async () => {
    for (const again of [
      (e: E) => expect(e.ask({ kind: "undo" }).ok).toBe(true),
      (e: E, id: string) => paint(e, "A", "green", id),
    ]) {
      const { e, id } = answered();
      // oxlint-disable-next-line no-await-in-loop -- one editor after the other
      await undo(e);
      expect(offer(e).hidden).toBe(false);
      again(e, id);
      expect(color(e, "A")).toBeDefined();
      expect(undoButton(e).hidden).toBe(false);
      expect(offer(e).hidden).toBe(true);
    }
  });

  test("a comment that is open, or an undo refused, offers nothing and leaves the thread as it is", async () => {
    const open = commented();
    paint(open.e, "A", "red", open.id);
    pin(open.e, open.id)!.click();
    await undo(open.e);
    expect(color(open.e, "A")).toBeUndefined();
    expect(offer(open.e).hidden).toBe(true);

    const { e, id } = answered();
    e.advance(1000);
    e.run(
      "setStyles",
      { nodeIds: [e.ids.A], declarations: [{ property: "color", value: "blue" }] },
      HUMAN,
    );
    const thread = comment(e, id);
    await undo(e);
    expect(errorNote(e).hidden).toBe(false);
    expect(offer(e).hidden).toBe(true);
    expect(comment(e, id)).toEqual(thread);
  });

  test("is offered in its own thread alone, still there on the way back", async () => {
    const { e, id } = answered();
    const { commentId: other } = e.run("addComment", { nodeId: e.ids.Card, text: "?" }, HUMAN);
    await undo(e);
    pin(e, other!)!.click();
    expect(offer(e).hidden).toBe(true);
    pin(e, id)!.click();
    expect(offer(e).hidden).toBe(false);
  });
});
