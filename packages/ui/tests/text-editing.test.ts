import { afterEach, describe, expect, test } from "bun:test";
import {
  type AgentRequest,
  type AgentsReport,
  type Author,
  type BridgeApi,
  type Document,
  getChildren,
  type MainMessage,
  type MenuAction,
  type Platform,
  type RendererMessage,
  validateDocument,
} from "@opendesign/core";
import type { Window } from "happy-dom";
import { GESTURE_IDLE_MS, type Renderer, startRenderer } from "../src/app.ts";
import type { Rect } from "../src/camera.ts";
import { EMPTY_METRICS } from "../src/metrics.ts";
import { createTextEditor } from "../src/text-editor.ts";
import { manualTimers, page, settle } from "./helpers.ts";
import { type Asked, LOCAL_DOCUMENT, localHost } from "./local-host.ts";

const AGENT: Author = { kind: "agent", id: "claude" };

/**
 * The tests that press the platform modifier run as on a Mac and as elsewhere, whatever machine
 * runs them: the editor is told its platform, and never reads the machine's (#177).
 */
const PLATFORMS: Platform[] = ["mac", "other"];

/** The pages opened by the tests of this file, closed after each. */
const opened: Window[] = [];

afterEach(async () => {
  for (const window of opened.splice(0)) {
    // oxlint-disable-next-line no-await-in-loop -- one page per test
    await window.happyDOM.abort();
  }
  // ProseMirror reads `window` and `document` as globals: they are the test's page, for the test.
  Reflect.deleteProperty(globalThis, "window");
  Reflect.deleteProperty(globalThis, "document");
});

/**
 * A renderer on a fake bridge, with a document an agent built: artboard A (0, 0, 300 × 200) holding
 * Title, a `p` Text "Hello" (10, 10, 100 × 20); Row, a flex frame (10, 50, 200 × 40) holding the
 * `span` Texts One (10, 50, 40 × 20) and Two (60, 50, 40 × 20); and Box, an empty frame
 * (10, 100, 100 × 50). Boxes come from `layout`, by node name: happy-dom lays nothing out.
 */
function textOn(platform: Platform = "other") {
  const { window, container } = page();
  opened.push(window);
  Object.assign(globalThis, { window, document: window.document });
  const sent: RendererMessage[] = [];
  let listener: ((message: unknown) => void) | undefined;
  const bridge: BridgeApi = {
    send: (message) => sent.push(structuredClone(message)),
    onMessage: (callback) => {
      listener = callback;
    },
  };
  const layout: Record<string, Rect> = {
    A: { x: 0, y: 0, width: 300, height: 200 },
    Title: { x: 10, y: 10, width: 100, height: 20 },
    Row: { x: 10, y: 50, width: 200, height: 40 },
    One: { x: 10, y: 50, width: 40, height: 20 },
    Two: { x: 60, y: 50, width: 40, height: 20 },
    Box: { x: 10, y: 100, width: 100, height: 50 },
    // What the `T` tool makes: an empty text has a place, and no size yet.
    Text: { x: 55, y: 50, width: 0, height: 20 },
  };
  const names = new Map<string, string>();
  const clock = manualTimers();
  let time = 0;
  /** The name of node `id`: a node made after the setup is a text of the `T` tool. */
  const nameOf = (id: string) => names.get(id) ?? "Text";
  const host = localHost(() => renderer, { now: () => time, timers: clock.timers });
  const renderer: Renderer = startRenderer({
    bridge,
    container,
    now: () => time,
    timers: clock.timers,
    editor: {
      isMac: platform === "mac",
      timers: clock.timers,
      metrics: () => EMPTY_METRICS,
      measure: (_layer, elements) =>
        new Map(
          [...elements.keys()].flatMap((id) => {
            const box = layout[nameOf(id)];
            return box === undefined ? [] : [[id, box] as const];
          }),
        ),
    },
  });
  const deliver = (message: MainMessage) => listener?.(message);
  host.load();
  const ask = (asked: Asked) => host.ask(asked);
  function read(): Document {
    return (ask({ kind: "read" }) as { document: Document }).document;
  }
  const run = (name: string, input: unknown, author: Author = AGENT): Record<string, string> => {
    const result = ask({ kind: "execute", name, input, author });
    if (result.ok !== true) throw new Error(`${name} failed: ${JSON.stringify(result)}`);
    return result.output as Record<string, string>;
  };
  const ids: Record<string, string> = {};
  const named = (name: string, nodeId: string) => {
    ids[name] = nodeId;
    names.set(nodeId, name);
    return nodeId;
  };
  const pageId = run("createPage", { name: "Home" }).pageId as string;
  const board = named(
    "A",
    run("createArtboard", { pageId, name: "A", width: 300, height: 200 }).nodeId as string,
  );
  const node = (parent: string, type: string, tag: string, name: string, text?: string) =>
    named(name, run("createNode", { parent, type, tag, name, text }).nodeId as string);
  node(board, "Text", "p", "Title", "Hello");
  const row = node(board, "Frame", "div", "Row");
  run("setStyles", { nodeIds: [row], declarations: [{ property: "display", value: "flex" }] });
  node(row, "Text", "span", "One", "One");
  node(row, "Text", "span", "Two", "Two");
  node(board, "Frame", "div", "Box");
  // Past any merge window: the setup is history of its own.
  time += 3_600_000;

  const viewport = container.querySelector<HTMLElement>(".od-viewport") as HTMLElement;
  const pointer = (type: string, x: number, y: number) =>
    viewport.dispatchEvent(
      new window.PointerEvent(type, {
        clientX: x,
        clientY: y,
        button: 0,
        pointerId: 1,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
  /** The layer of the text being edited, or `null`. */
  const layer = () => container.querySelector<HTMLElement>(".od-text");
  const editing = () => {
    const found = layer();
    if (found === null) throw new Error("No text is being edited.");
    return found;
  };
  return {
    ids,
    pageId,
    container,
    clock,
    sent,
    ask,
    run,
    request: host.request,
    replyTo: host.replyTo,
    load: host.load,
    unload: renderer.leave,
    deliver,
    layer,
    read,
    now: () => time,
    advance(ms: number) {
      time += ms;
      clock.advance(ms);
    },
    click(x: number, y: number) {
      pointer("pointerdown", x, y);
      pointer("pointerup", x, y);
    },
    /** Two presses and releases, then `dblclick`: the whole sequence a double-click sends. */
    doubleClick(x: number, y: number) {
      for (let i = 0; i < 2; i++) {
        pointer("pointerdown", x, y);
        pointer("pointerup", x, y);
      }
      viewport.dispatchEvent(
        new window.MouseEvent("dblclick", { clientX: x, clientY: y, bubbles: true }) as never,
      );
    },
    /** A key pressed with the keyboard on the canvas: nothing is being edited. */
    key(key: string) {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key, cancelable: true }));
      window.dispatchEvent(new window.KeyboardEvent("keyup", { key }));
    },
    /** A key pressed in the text being edited. `mod` is ⌘ on a Mac, Ctrl elsewhere. */
    editorKey(key: string, init: { mod?: boolean; shiftKey?: boolean } = {}) {
      const event = new window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ctrlKey: init.mod === true && platform === "other",
        metaKey: init.mod === true && platform === "mac",
        shiftKey: init.shiftKey ?? false,
      });
      editing().dispatchEvent(event as unknown as Event);
      return event.defaultPrevented;
    },
    /**
     * Text put in at the caret. happy-dom has no native input, so it arrives as a paste: the same
     * transaction a typed character is.
     */
    type(text: string) {
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
      editing().dispatchEvent(event as unknown as Event);
    },
    /** What an input method does before the editor reads it: text written straight to the layer. */
    compose(text: string) {
      editing().append(window.document.createTextNode(text) as never);
    },
    /** A press at `from`, the pointer moved to `to`, then released there. */
    drag(from: [number, number], to: [number, number]) {
      pointer("pointerdown", from[0], from[1]);
      pointer("pointermove", to[0], to[1]);
      pointer("pointerup", to[0], to[1]);
    },
    /** A frame of tag `tag` an agent adds to artboard A, laid out at `box`. */
    addFrame(name: string, tag: string, box: Rect): string {
      layout[name] = box;
      return node(board, "Frame", tag, name);
    },
    /** The page goes away: a reload, or the window closed. */
    hide() {
      window.dispatchEvent(new window.Event("pagehide"));
    },
    /** A press outside the canvas: on the page around it. */
    pressOutside() {
      window.document.body.dispatchEvent(
        new window.PointerEvent("pointerdown", {
          button: 0,
          pointerId: 1,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    /** Node `name` no longer renders (`display: none`, say): it has no box. */
    unrender(name: string) {
      Reflect.deleteProperty(layout, name);
    },
    menu(action: MenuAction) {
      deliver({ type: "menu", action });
    },
    /** How many changes of the document were made so far. */
    saves: () => host.made,
    /** The document as the last one left it. */
    saved: () => host.last,
    text(name: string): string {
      return (read().nodes[ids[name] as string] as { text: string }).text;
    },
    selected(): string[] {
      return (ask({ kind: "selection" }).nodeIds as string[]).map(nameOf);
    },
    /** How many times Undo succeeds from here; everything is redone after. */
    historyDepth(): number {
      let depth = 0;
      while (ask({ kind: "undo" }).ok === true) depth++;
      for (let i = 0; i < depth; i++) ask({ kind: "redo" });
      return depth;
    },
    /** The children of node `name` in the document, as the history knows it. */
    childNames(name: string): string[] {
      const doc = read();
      return getChildren(doc, ids[name] as string).map(nameOf);
    },
    /** The children of node `name` as the scene shows them: the open gesture included. */
    shownNames(name: string): string[] {
      const element = container.querySelector(`[data-od-id="${ids[name]}"]`) as Element;
      return Array.from(element.children, (child) =>
        nameOf(child.getAttribute("data-od-id") ?? ""),
      );
    },
  };
}

describe("entering and leaving the text editor", () => {
  test("a double-click on a text opens the editor over it; Escape leaves and commits nothing", () => {
    const t = textOn();
    const depth = t.historyDepth();
    const saves = t.saves();
    t.doubleClick(20, 15);
    expect(t.selected()).toEqual(["Title"]);
    const layer = t.layer();
    expect(layer?.textContent).toBe("Hello");
    expect(layer?.getAttribute("contenteditable")).toBe("true");
    // In the camera container, next to the inert scene: it moves and zooms with it.
    expect(layer?.parentElement?.className).toBe("od-camera");
    expect(layer?.style.left).toBe("10px");
    expect(layer?.style.top).toBe("10px");
    expect(layer?.style.width).toBe("100px");
    expect(layer?.style.height).toBe("20px");
    expect(layer?.style.color).toBe("transparent");

    expect(t.editorKey("Escape")).toBe(true);
    expect(t.layer()).toBe(null);
    expect(t.selected()).toEqual(["Title"]);
    expect(t.saves()).toBe(saves);
    expect(t.historyDepth()).toBe(depth);
    expect(t.text("Title")).toBe("Hello");
  });

  test.each(PLATFORMS)(
    "Enter on a selected text opens the editor with its text selected; Mod+Enter leaves (%s)",
    (platform) => {
      const t = textOn(platform);
      t.click(20, 15);
      t.key("Enter");
      expect(t.layer()?.textContent).toBe("Hello");
      // The whole text is selected: what is typed replaces it.
      t.type("Bye");
      expect(t.text("Title")).toBe("Hello");
      expect(t.editorKey("Enter", { mod: true })).toBe(true);
      expect(t.layer()).toBe(null);
      expect(t.text("Title")).toBe("Bye");
    },
  );

  test("Enter and Shift+Enter break the line, in one gesture with the typing around them", () => {
    const t = textOn();
    const depth = t.historyDepth();
    t.click(20, 15);
    t.key("Enter");
    t.type("one");
    expect(t.editorKey("Enter")).toBe(true);
    t.type("two");
    expect(t.editorKey("Enter", { shiftKey: true })).toBe(true);
    t.type("three");
    expect(t.layer()).not.toBe(null);
    expect(t.layer()?.textContent).toBe("one\ntwo\nthree");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("one\ntwo\nthree");
    expect(t.historyDepth()).toBe(depth + 1);
    expect(validateDocument(t.read()).ok).toBe(true);
  });

  test("Enter on a frame, or on several nodes, opens nothing; a double-click on a frame goes deeper", () => {
    const t = textOn();
    t.click(150, 150);
    expect(t.selected()).toEqual(["A"]);
    t.key("Enter");
    expect(t.layer()).toBe(null);
    // Each double-click goes one level deeper: Row, a frame, then its child One, a text.
    t.doubleClick(20, 55);
    expect(t.selected()).toEqual(["Row"]);
    expect(t.layer()).toBe(null);
    t.doubleClick(20, 55);
    expect(t.selected()).toEqual(["One"]);
    expect(t.layer()?.textContent).toBe("One");
  });

  test("a click outside leaves, commits and selects what was clicked; one inside stays", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type(" there");
    const layer = t.layer() as HTMLElement;
    layer.dispatchEvent(
      new (layer.ownerDocument.defaultView as unknown as Window).PointerEvent("pointerdown", {
        clientX: 20,
        clientY: 15,
        button: 0,
        pointerId: 1,
        bubbles: true,
        cancelable: true,
      }) as never,
    );
    expect(t.layer()).toBe(layer);
    const saves = t.saves();
    t.click(20, 120);
    expect(t.layer()).toBe(null);
    expect(t.selected()).toEqual(["Box"]);
    expect(t.text("Title")).toBe("Hello there");
    expect(t.saves()).toBe(saves + 1);
  });

  test("a locked text is not edited; a text an agent deletes or hides closes its editor", () => {
    const t = textOn();
    t.click(20, 15);
    t.run("setNodeProps", { nodeIds: [t.ids.Title], locked: true });
    t.key("Enter");
    expect(t.layer()).toBe(null);
    t.run("setNodeProps", { nodeIds: [t.ids.Title], locked: false });

    t.doubleClick(20, 15);
    expect(t.layer()).not.toBe(null);
    t.run("setNodeProps", { nodeIds: [t.ids.Title], hidden: true });
    expect(t.layer()).toBe(null);
    t.run("setNodeProps", { nodeIds: [t.ids.Title], hidden: false });

    t.doubleClick(20, 15);
    t.run("deleteNodes", { nodeIds: [t.ids.Title] });
    expect(t.layer()).toBe(null);
  });
});

describe("typing: the gesture contract", () => {
  test("a burst of typing is one history entry and one save, when the editor is left", () => {
    const t = textOn();
    const depth = t.historyDepth();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(",");
    t.advance(1000);
    t.type(" world");
    t.advance(1000);
    t.type("!");
    // The document follows live, and nothing is saved during the burst.
    expect(t.layer()?.textContent).toBe("Hello, world!");
    expect(t.saves()).toBe(saves);
    // An agent reads the document without the gesture.
    expect(t.text("Title")).toBe("Hello");

    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hello, world!");
    expect(t.saves()).toBe(saves + 1);
    expect(t.historyDepth()).toBe(depth + 1);
    expect(validateDocument(t.read()).ok).toBe(true);

    // One Undo takes the whole burst back.
    t.ask({ kind: "undo" });
    expect(t.text("Title")).toBe("Hello");
  });

  test("what is typed is collapsed as an import would, in the layer as in the document", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type("  two   spaces ");
    expect(t.layer()?.textContent).toBe("Hello  two   spaces ");
    // A line break pasted stays one, and the spaces next to it go.
    t.type("\nnext \r\nline");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hello two spaces\nnext\nline");
    expect(validateDocument(t.read()).ok).toBe(true);
  });

  test("a space typed at the end changes nothing yet, and the next word follows it", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" ");
    expect(t.layer()?.textContent).toBe("Hello ");
    t.type("you");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hello you");
    expect(t.saves()).toBe(saves + 1);
  });

  test("an editing session left idle commits on its own; typing again is a new entry", () => {
    const t = textOn();
    const depth = t.historyDepth();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" one");
    t.advance(GESTURE_IDLE_MS);
    expect(t.saves()).toBe(saves + 1);
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello one" });
    // The editor stays open: the person goes on.
    expect(t.layer()?.textContent).toBe("Hello one");
    t.type(" two");
    t.editorKey("Escape");
    expect(t.saves()).toBe(saves + 2);
    expect(t.historyDepth()).toBe(depth + 2);
    t.ask({ kind: "undo" });
    expect(t.text("Title")).toBe("Hello one");
    t.ask({ kind: "undo" });
    expect(t.text("Title")).toBe("Hello");
  });

  test.each(PLATFORMS)(
    "Undo inside the editor is the session's: it cancels the burst, then undoes an entry (%s)",
    (platform) => {
      const t = textOn(platform);
      const saves = t.saves();
      t.doubleClick(20, 15);
      t.type(" one");
      t.advance(GESTURE_IDLE_MS);
      t.type(" two");
      expect(t.layer()?.textContent).toBe("Hello one two");

      // During the burst: the gesture is cancelled, nothing else, and the editor shows it.
      expect(t.editorKey("z", { mod: true })).toBe(true);
      expect(t.layer()?.textContent).toBe("Hello one");
      expect(t.text("Title")).toBe("Hello one");
      expect(t.saves()).toBe(saves + 1);

      // No gesture open: the last entry, the first burst.
      t.editorKey("z", { mod: true });
      expect(t.layer()?.textContent).toBe("Hello");
      expect(t.text("Title")).toBe("Hello");
      expect(t.saves()).toBe(saves + 2);

      // Redo, by either shortcut; the caret is still valid: typing goes on.
      t.editorKey("y", { mod: true });
      expect(t.layer()?.textContent).toBe("Hello one");
      t.editorKey("z", { mod: true });
      t.editorKey("z", { mod: true, shiftKey: true });
      expect(t.layer()?.textContent).toBe("Hello one");
      t.type("!");
      t.editorKey("Escape");
      expect(t.text("Title")).toBe("Hello one!");
    },
  );

  test("the menu's Undo during a burst cancels it and the editor shows the text again", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type(" more");
    expect(t.ask({ kind: "undo" })).toMatchObject({ ok: true });
    expect(t.layer()?.textContent).toBe("Hello");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hello");
  });

  test("closing the document while typing saves what was typed first", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" saved");
    t.unload();
    expect(t.saves()).toBe(saves + 1);
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello saved" });
    expect(t.layer()).toBe(null);
  });

  test("opening another document while typing saves what was typed first", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" kept");
    t.load();
    expect(t.saves()).toBe(saves + 1);
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello kept" });
  });

  test("a hold commits the typing and saves it before its reply; the editor closes", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" held");
    expect(t.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(t.saves()).toBe(saves + 1);
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello held" });
    expect(t.layer()).toBe(null);
  });

  test("a document that goes behind another tab commits the typing; agents' writes go on (#167)", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type(" behind");
    const write = t.request({
      kind: "execute",
      name: "createPage",
      input: { name: "Agent" },
      author: AGENT,
    });
    t.deliver({ type: "background" });
    expect(t.layer()).toBe(null);
    expect(t.replyTo(write)).toMatchObject({ ok: true });
    expect(t.text("Title")).toBe("Hello behind");
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello behind" });
  });

  test("an unfinished composition is committed as the text it shows", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type(" né");
    // The input method wrote to the layer, and the editor has not read it yet.
    t.compose("e");
    expect(t.text("Title")).toBe("Hello");
    expect(t.ask({ kind: "hold" })).toEqual({ ok: true, refused: [] });
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello née" });
  });

  test("an unfinished composition alone, with nothing typed before, is committed too", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.compose("は");
    t.unload();
    expect(t.saves()).toBe(saves + 1);
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Helloは" });
  });

  test("a held document refuses typing: the editor closes and nothing changes", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    const saves = t.saves();
    // Held from outside the editor's knowledge: the hold found nothing typed.
    t.ask({ kind: "hold" });
    t.doubleClick(20, 15);
    expect(t.layer()).not.toBe(null);
    t.type(" late");
    expect(t.layer()).toBe(null);
    expect(t.text("Title")).toBe("Hello");
    expect(t.saves()).toBe(saves);
  });
});

/** The characters the layer holds and does not lay out: the scene shows none of them. */
function collapsed(layer: HTMLElement | null): (string | null)[] {
  return Array.from(
    layer?.querySelectorAll(".od-text-collapsed") ?? [],
    (span) => span.textContent,
  );
}

describe("the layer shows the text as the scene does", () => {
  test("spaces stay as typed in the layer; those the scene collapses take no room", () => {
    const t = textOn();
    t.click(20, 15);
    t.key("Enter");
    t.type("a     bc");
    expect(t.layer()?.textContent).toBe("a     bc");
    expect(collapsed(t.layer())).toEqual(["    "]);
    // One space at the end waits for a word, laid out; more of them take no room.
    t.type("   ");
    expect(t.layer()?.textContent).toBe("a     bc   ");
    expect(collapsed(t.layer())).toEqual(["    ", "  "]);
    t.type("d");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("a bc d");
    // A block's text starts at its first character: spaces typed there take no room.
    t.key("Enter");
    t.type("  x");
    expect(t.layer()?.textContent).toBe("  x");
    expect(collapsed(t.layer())).toEqual(["  "]);
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("x");
  });

  test.each(PLATFORMS)(
    "an inline text keeps one space at each end, as its document text does (%s)",
    (platform) => {
      const t = textOn(platform);
      t.doubleClick(20, 55);
      t.doubleClick(20, 55);
      t.editorKey("a", { mod: true });
      t.type("  x  ");
      expect(t.layer()?.textContent).toBe("  x  ");
      expect(collapsed(t.layer())).toEqual([" ", " "]);
      t.editorKey("Escape");
      expect(t.text("One")).toBe(" x ");
    },
  );
});

const ranges = (t: ReturnType<typeof textOn>, name: string) =>
  (t.read().nodes[t.ids[name] as string] as { ranges?: unknown }).ranges;

describe("formatting a part of a text", () => {
  test.each(PLATFORMS)(
    "Mod+B, Mod+I and Mod+U toggle on the selection, each one history entry (%s)",
    (platform) => {
      const t = textOn(platform);
      const depth = t.historyDepth();
      t.click(20, 15);
      t.key("Enter");
      // The whole text is selected.
      expect(t.editorKey("b", { mod: true })).toBe(true);
      expect(ranges(t, "Title")).toEqual([{ start: 0, end: 5, styles: { "font-weight": "700" } }]);
      // The layer places the glyphs as the scene does: bold is wider.
      expect(t.layer()?.innerHTML).toContain('style="font-weight: 700;"');
      t.editorKey("i", { mod: true });
      t.editorKey("u", { mod: true });
      expect(ranges(t, "Title")).toEqual([
        {
          start: 0,
          end: 5,
          styles: {
            "font-style": "italic",
            "font-weight": "700",
            "text-decoration-line": "underline",
          },
        },
      ]);
      // Once more: off again.
      t.editorKey("b", { mod: true });
      t.editorKey("i", { mod: true });
      t.editorKey("u", { mod: true });
      expect(ranges(t, "Title")).toBe(undefined);
      expect(t.layer()?.innerHTML).not.toContain("font-weight");
      t.editorKey("Escape");
      expect(t.text("Title")).toBe("Hello");
      expect(t.historyDepth()).toBe(depth + 6);
    },
  );

  test.each(PLATFORMS)(
    "a toggle ends the burst of typing first; a caret toggles nothing (%s)",
    (platform) => {
      const t = textOn(platform);
      const depth = t.historyDepth();
      t.click(20, 15);
      t.key("Enter");
      t.type("Bye");
      // A caret after the typing: nothing selected.
      expect(t.editorKey("b", { mod: true })).toBe(true);
      expect(ranges(t, "Title")).toBe(undefined);
      t.editorKey("a", { mod: true });
      t.editorKey("b", { mod: true });
      expect(ranges(t, "Title")).toEqual([{ start: 0, end: 3, styles: { "font-weight": "700" } }]);
      t.editorKey("Escape");
      // The typing, then the bold: Undo takes the bold back first.
      expect(t.historyDepth()).toBe(depth + 2);
      t.ask({ kind: "undo" });
      expect(ranges(t, "Title")).toBe(undefined);
      expect(t.text("Title")).toBe("Bye");
    },
  );

  test("the Typography section keeps the editor open and its Size writes to the part selected", async () => {
    const t = textOn();
    t.click(20, 15);
    t.key("Enter");
    await settle();
    const section = t.container.querySelector('[data-section="typography"]');
    if (section === null) throw new Error("No Typography section.");
    const size = section.querySelector<HTMLInputElement>('[aria-label="Size"]');
    if (size === null) throw new Error("No Size field.");
    size.dispatchEvent(
      new window.PointerEvent("pointerdown", { bubbles: true, button: 0 }) as unknown as Event,
    );
    expect(t.layer()).not.toBe(null);
    size.dispatchEvent(new window.FocusEvent("focus") as unknown as Event);
    size.value = "30px";
    size.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    size.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(ranges(t, "Title")).toEqual([{ start: 0, end: 5, styles: { "font-size": "30px" } }]);
    expect(t.layer()?.innerHTML).toContain("font-size: 30px");
    // A press anywhere else outside the canvas leaves, as before.
    t.pressOutside();
    expect(t.layer()).toBe(null);
  });

  test.each(PLATFORMS)(
    "a toggle after a burst that changed nothing (a space the document drops) is kept (%s)",
    (platform) => {
      const t = textOn(platform);
      const depth = t.historyDepth();
      t.doubleClick(20, 15);
      t.type(" ");
      t.editorKey("a", { mod: true });
      t.editorKey("b", { mod: true });
      expect(ranges(t, "Title")).toEqual([{ start: 0, end: 5, styles: { "font-weight": "700" } }]);
      t.editorKey("Escape");
      expect(ranges(t, "Title")).toEqual([{ start: 0, end: 5, styles: { "font-weight": "700" } }]);
      expect(t.historyDepth()).toBe(depth + 1);
    },
  );

  test.each(PLATFORMS)(
    "a toggle after an Undo that cancelled the burst is kept (%s)",
    (platform) => {
      const t = textOn(platform);
      t.doubleClick(20, 15);
      t.type("!");
      t.editorKey("z", { mod: true });
      expect(t.text("Title")).toBe("Hello");
      t.editorKey("a", { mod: true });
      t.editorKey("b", { mod: true });
      t.editorKey("Escape");
      expect(ranges(t, "Title")).toEqual([{ start: 0, end: 5, styles: { "font-weight": "700" } }]);
    },
  );

  test.each(PLATFORMS)(
    "underline toggles only its own keyword: a strikethrough stays (%s)",
    (platform) => {
      const t = textOn(platform);
      t.run("setTextStyles", {
        nodeId: t.ids.Title,
        start: 0,
        end: 2,
        declarations: [{ property: "text-decoration-line", value: "line-through" }],
      });
      t.click(20, 15);
      t.key("Enter");
      t.editorKey("u", { mod: true });
      expect(ranges(t, "Title")).toEqual([
        { start: 0, end: 2, styles: { "text-decoration-line": "underline line-through" } },
        { start: 2, end: 5, styles: { "text-decoration-line": "underline" } },
      ]);
      t.editorKey("u", { mod: true });
      expect(ranges(t, "Title")).toEqual([
        { start: 0, end: 2, styles: { "text-decoration-line": "line-through" } },
      ]);
      t.editorKey("Escape");
    },
  );

  test("ranges an agent writes show in the layer while the text is edited, and typing keeps them", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.run("setTextStyles", {
      nodeId: t.ids.Title,
      start: 1,
      end: 3,
      declarations: [{ property: "font-style", value: "italic" }],
    });
    expect(t.layer()?.innerHTML).toBe('H<span style="font-style: italic;">el</span>lo');
    t.type("!");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hello!");
    expect(ranges(t, "Title")).toEqual([{ start: 1, end: 3, styles: { "font-style": "italic" } }]);
  });
});

describe("the editor says where each change was made (#241)", () => {
  test("a text whose tag changes while it is edited: its spaces are read with its tag now", () => {
    const t = textOn();
    t.run("setTag", { nodeId: t.ids.One, tag: "p" });
    t.doubleClick(20, 55);
    expect(t.layer()).not.toBe(null);
    // Back to a `span`, which keeps the space its text starts with.
    t.run("setTag", { nodeId: t.ids.One, tag: "span" });
    t.run("setText", { nodeId: t.ids.One, html: `<span style="color: #ff0000"> AA</span>C` });
    expect(t.layer()?.textContent).toBe(" AAC");
    // All of it typed over: what replaces it takes the styles of its first character.
    t.editorKey("a", { mod: true });
    t.type("C");
    t.editorKey("Escape");
    expect(t.text("One")).toBe("C");
    expect(ranges(t, "One")).toEqual([{ start: 0, end: 1, styles: { color: "#ff0000" } }]);
  });

  test("the part of the document's text replaced, past the spaces the layer holds", () => {
    const { window, container } = page();
    opened.push(window);
    Object.assign(globalThis, { window, document: window.document });
    const inputs: [string, unknown][] = [];
    const editor = createTextEditor({
      layer: container,
      tag: () => "p",
      preserve: () => false,
      rich: { text: "x", ranges: [] },
      rangeCss: () => "",
      onToggle: () => {},
      onInput: (text, edited) => inputs.push([text, edited]),
      onSelect: () => {},
      onLeave: () => {},
      onHistory: () => {},
      platform: "other",
    });
    const paste = (text: string) => {
      const event = new window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { getData: () => text } });
      editor.element.dispatchEvent(event as unknown as Event);
    };
    // At the start of the text.
    editor.caretAt({ x: 0, y: 0 });
    paste("   ");
    paste("A");
    editor.selectAll();
    paste("B");
    // The document drops the spaces a block starts with: they are all at the start of its `x`.
    expect(inputs).toEqual([
      ["   x", { start: 0, end: 0 }],
      ["   Ax", { start: 0, end: 0 }],
      ["B", { start: 0, end: 2 }],
    ]);
    editor.destroy();
  });
});

describe("a burst that changes nothing", () => {
  test.each(PLATFORMS)(
    "typing back to the text it started from is no entry and no save: Redo is kept (%s)",
    (platform) => {
      const t = textOn(platform);
      t.click(20, 15);
      t.key("Enter");
      t.type("Good");
      t.editorKey("Escape");
      expect(t.ask({ kind: "undo" }).ok).toBe(true);
      expect(t.text("Title")).toBe("Hello");
      const saves = t.saves();

      t.key("Enter");
      t.type("Hellox");
      t.editorKey("a", { mod: true });
      t.type("Hello");
      t.editorKey("Escape");
      expect(t.saves()).toBe(saves);
      expect(t.ask({ kind: "redo" }).ok).toBe(true);
      expect(t.text("Title")).toBe("Good");
    },
  );

  test.each(PLATFORMS)(
    "left idle on the text it started from, it is no entry and no save either (%s)",
    (platform) => {
      const t = textOn(platform);
      t.click(20, 15);
      t.key("Enter");
      t.type("Good");
      t.editorKey("Escape");
      expect(t.ask({ kind: "undo" }).ok).toBe(true);
      const saves = t.saves();

      t.key("Enter");
      t.type("Hellox");
      t.editorKey("a", { mod: true });
      t.type("Hello");
      t.advance(GESTURE_IDLE_MS);
      expect(t.saves()).toBe(saves);
      expect(t.ask({ kind: "redo" }).ok).toBe(true);
      expect(t.layer()?.textContent).toBe("Good");
    },
  );

  test.each(PLATFORMS)(
    "an agent's write that waits is not let in by a correction back to the first text (%s)",
    (platform) => {
      const t = textOn(platform);
      t.doubleClick(20, 15);
      t.type("x");
      const id = t.request({
        kind: "execute",
        name: "setText",
        input: { nodeId: t.ids.Title, text: "Agent" },
        author: AGENT,
      });
      // Back on "Hello", in the middle of the burst: the burst goes on.
      t.editorKey("a", { mod: true });
      t.type("Hello");
      expect(t.replyTo(id)).toBe(null);
      expect(t.layer()?.textContent).toBe("Hello");
      t.type("!");
      expect(t.replyTo(id)).toBe(null);
      t.editorKey("Escape");
      // The burst is one entry, then the agent's write.
      expect(t.replyTo(id)).toMatchObject({ ok: true });
      expect(t.text("Title")).toBe("Agent");
      expect(t.ask({ kind: "undo" }).ok).toBe(true);
      expect(t.text("Title")).toBe("Hello!");
    },
  );

  test("the menu's Undo after a space typed alone takes the space back, and nothing else", () => {
    const t = textOn();
    t.click(20, 15);
    t.key("Enter");
    t.type("Good");
    t.editorKey("Escape");
    const saves = t.saves();

    t.doubleClick(20, 15);
    t.type(" ");
    expect(t.layer()?.textContent).toBe("Good ");
    expect(t.ask({ kind: "undo" })).toMatchObject({ ok: true });
    expect(t.layer()?.textContent).toBe("Good");
    expect(t.saves()).toBe(saves);
    t.type("!");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Good!");
  });

  test.each(PLATFORMS)(
    "Undo after a space typed alone takes the space back, and nothing else (%s)",
    (platform) => {
      const t = textOn(platform);
      t.doubleClick(20, 15);
      t.type(" one");
      t.editorKey("Escape");
      const saves = t.saves();

      t.doubleClick(20, 15);
      t.type(" ");
      expect(t.layer()?.textContent).toBe("Hello one ");
      t.editorKey("z", { mod: true });
      expect(t.layer()?.textContent).toBe("Hello one");
      expect(t.text("Title")).toBe("Hello one");
      expect(t.saves()).toBe(saves);
      t.type("!");
      t.editorKey("Escape");
      expect(t.text("Title")).toBe("Hello one!");
    },
  );
});

describe("the editor and the rest of the window", () => {
  test("a press outside the canvas leaves the editor and commits", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type("!");
    t.pressOutside();
    expect(t.layer()).toBe(null);
    expect(t.text("Title")).toBe("Hello!");
    expect(t.saves()).toBe(saves + 1);
  });

  test("the press that leaves the editor grabs no handle: none was shown", () => {
    const t = textOn();
    const styles = () => (t.read().nodes[t.ids.Title as string] as { styles: unknown }).styles;
    const before = styles();
    t.doubleClick(20, 15);
    t.type("!");
    // Just off the text's corner, where its resize handle is when it is not edited.
    t.drag([112, 32], [140, 60]);
    expect(t.layer()).toBe(null);
    expect(t.text("Title")).toBe("Hello!");
    expect(styles()).toEqual(before);
  });

  test("the page going away while a text is edited commits and saves what was typed", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" there");
    t.hide();
    expect(t.saves()).toBe(saves + 1);
    expect(t.saved().nodes[t.ids.Title as string]).toMatchObject({ text: "Hello there" });
  });

  test("a key that misses the text being edited runs no canvas command; Escape leaves", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type("!");
    // The focus went elsewhere without a press: the keys reach the window.
    t.key("Backspace");
    t.key("t");
    expect(t.layer()).not.toBe(null);
    expect(t.childNames("A")).toEqual(["Title", "Row", "Box"]);
    t.key("Escape");
    expect(t.layer()).toBe(null);
    expect(t.text("Title")).toBe("Hello!");
    // The `T` tool was not picked up: a click selects.
    t.click(20, 110);
    expect(t.layer()).toBe(null);
    expect(t.selected()).toEqual(["Box"]);
  });

  test("a text an agent's styles stop rendering closes its editor", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    expect(t.layer()).not.toBe(null);
    t.unrender("Title");
    t.run("setStyles", {
      nodeIds: [t.ids.Title],
      declarations: [{ property: "display", value: "none" }],
    });
    expect(t.layer()).toBe(null);
  });

  test("a text an agent's styles make invisible closes its editor, from an ancestor too", () => {
    const t = textOn();
    const hide = (name: string) =>
      t.run("setStyles", {
        nodeIds: [t.ids[name]],
        declarations: [{ property: "visibility", value: "hidden" }],
      });
    t.doubleClick(20, 15);
    expect(t.layer()).not.toBe(null);
    hide("Title");
    expect(t.layer()).toBe(null);

    t.doubleClick(20, 55);
    t.doubleClick(20, 55);
    expect(t.layer()?.textContent).toBe("One");
    hide("Row");
    expect(t.layer()).toBe(null);
  });
});

describe("typing and the other writers", () => {
  test("an agent's write waits for the typing to end, then runs after the typing's save", () => {
    const t = textOn();
    const saves = t.saves();
    t.doubleClick(20, 15);
    t.type(" typed");
    const id = t.request({
      kind: "execute",
      name: "setNodeProps",
      input: { nodeIds: [t.ids.Box], name: "Renamed" },
      author: AGENT,
    });
    expect(t.replyTo(id)).toBe(null);
    expect(t.read().nodes[t.ids.Box as string]?.name).toBe("Box");
    t.editorKey("Escape");
    expect(t.replyTo(id)).toMatchObject({ ok: true });
    expect(t.read().nodes[t.ids.Box as string]?.name).toBe("Renamed");
    // The typing's save, then the agent's.
    expect(t.saves()).toBe(saves + 2);
    expect(t.text("Title")).toBe("Hello typed");
  });

  test("what agents did, told in the Agents panel, leaves the typing alone (#22)", async () => {
    const t = textOn();
    const tell = async (revision: number) => {
      const request: AgentRequest = {
        agent: "claude",
        board: t.ids.A as string,
        key: { kind: "change", revision },
        time: new Date(0).toISOString(),
        revision,
        changes: 1,
        undone: 0,
        saved: "saved",
        nodeIds: [t.ids.Box as string],
        calls: [],
      };
      const work = { document: LOCAL_DOCUMENT, generation: 1, revision, requests: [request] };
      const report: AgentsReport = {
        server: { state: "on", url: "http://x", remote: false },
        bridge: "/b.mjs",
        client: "codex",
        agents: [],
        calls: [],
        work: [{ ...work, checks: [], failures: [], reads: [] }],
        setup: null,
      };
      t.deliver({ type: "agents", report, focus: false });
      await settle();
    };
    await tell(1);
    t.doubleClick(20, 15);
    t.key("Enter");
    t.type("Typed ");
    t.compose("half");
    const layer = t.layer();
    const saves = t.saves();
    const caret = () => {
      const { anchorNode, anchorOffset } = t.container.ownerDocument.getSelection()!;
      return [anchorNode, anchorOffset];
    };
    const before = caret();
    await tell(2);
    expect(t.container.querySelector(".od-review")?.textContent).toContain("1 change · Saved");
    expect(t.layer()).toBe(layer);
    expect(layer?.textContent).toContain("half");
    expect(t.container.ownerDocument.activeElement).toBe(layer);
    expect(caret()).toEqual(before);
    expect(t.saves()).toBe(saves);
  });

  test("an agent's set_text on the text being edited shows in the editor; the caret stays valid", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    // The caret is at the end. No gesture is open: the agent's write runs at once.
    t.run("setText", { nodeId: t.ids.Title, text: "Well, Hello" });
    expect(t.layer()?.textContent).toBe("Well, Hello");
    t.type("!");
    expect(t.layer()?.textContent).toBe("Well, Hello!");

    // A shorter text: the caret is brought back inside it.
    t.advance(GESTURE_IDLE_MS);
    t.run("setText", { nodeId: t.ids.Title, text: "Hi" });
    expect(t.layer()?.textContent).toBe("Hi");
    t.type("?");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hi?");
  });

  test("a selection keeps its text when an agent changes the text around it", () => {
    const t = textOn();
    t.click(20, 15);
    t.key("Enter");
    // "Hello" is selected; the agent writes before it.
    t.run("setText", { nodeId: t.ids.Title, text: "Oh Hello" });
    t.type("Bye");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Oh Bye");
  });

  test("an agent's set_text that only collapses to what was typed leaves the layer as typed", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.type(" ");
    t.advance(GESTURE_IDLE_MS);
    t.run("setStyles", {
      nodeIds: [t.ids.Title],
      declarations: [{ property: "color", value: "red" }],
    });
    // The trailing space is still there for the next word.
    expect(t.layer()?.textContent).toBe("Hello ");
  });
});

describe("the menu while a text is edited", () => {
  test("Select All selects the text; Delete and Duplicate leave the node alone", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    t.menu("select-all");
    expect(t.selected()).toEqual(["Title"]);
    t.menu("delete");
    t.menu("duplicate");
    expect(t.childNames("A")).toEqual(["Title", "Row", "Box"]);
    t.type("All new");
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("All new");
  });

  test("Tab is swallowed: no focus leaves", () => {
    const t = textOn();
    t.doubleClick(20, 15);
    expect(t.editorKey("Tab")).toBe(true);
    expect(t.layer()).not.toBe(null);
    t.editorKey("Escape");
    expect(t.text("Title")).toBe("Hello");
  });
});

describe("the T tool", () => {
  test("T then a click makes a text in the frame under the pointer, where the click is", () => {
    const t = textOn();
    const depth = t.historyDepth();
    const saves = t.saves();
    t.key("t");
    // Between One and Two, in the flex row.
    t.click(55, 60);
    expect(t.shownNames("Row")).toEqual(["One", "Text", "Two"]);
    expect(t.selected()).toEqual(["Text"]);
    expect(t.layer()).not.toBe(null);
    t.type("New");
    t.editorKey("Escape");
    const doc = t.read();
    const [, created] = getChildren(doc, t.ids.Row as string);
    expect(doc.nodes[created as string]).toMatchObject({ type: "Text", tag: "div", text: "New" });
    // Making it and typing in it are one gesture.
    expect(t.saves()).toBe(saves + 1);
    expect(t.historyDepth()).toBe(depth + 1);
    expect(validateDocument(doc).ok).toBe(true);
    // The tool is put down after one text.
    t.click(150, 150);
    expect(t.selected()).toEqual(["A"]);
  });

  test("where only inline content may go, the text is a span", () => {
    const t = textOn();
    const line = t.addFrame("Line", "p", { x: 10, y: 160, width: 100, height: 20 });
    t.key("t");
    t.click(20, 170);
    t.type("in");
    t.editorKey("Escape");
    const doc = t.read();
    const [created] = getChildren(doc, line);
    expect(doc.nodes[created as string]).toMatchObject({ type: "Text", tag: "span", text: "in" });
    expect(validateDocument(doc).ok).toBe(true);
  });

  test("a text left empty is not kept: no node, no history entry, no save", () => {
    const t = textOn();
    const depth = t.historyDepth();
    const saves = t.saves();
    t.key("t");
    t.click(55, 60);
    expect(t.shownNames("Row")).toEqual(["One", "Text", "Two"]);
    t.editorKey("Escape");
    expect(t.shownNames("Row")).toEqual(["One", "Two"]);
    expect(t.childNames("Row")).toEqual(["One", "Two"]);
    expect(t.saves()).toBe(saves);
    expect(t.historyDepth()).toBe(depth);
  });

  test("a text left empty after its creation was committed idle is deleted", () => {
    const t = textOn();
    t.key("t");
    t.click(55, 60);
    t.advance(GESTURE_IDLE_MS);
    expect(t.childNames("Row")).toEqual(["One", "Text", "Two"]);
    t.editorKey("Escape");
    expect(t.childNames("Row")).toEqual(["One", "Two"]);
    expect(validateDocument(t.read()).ok).toBe(true);
  });

  test("on empty canvas, the text is an artboard where the click is", () => {
    const t = textOn();
    t.key("T");
    t.click(400, 120);
    t.type("Note");
    t.editorKey("Escape");
    const doc = t.read();
    const created = getChildren(doc, t.pageId).at(-1) as string;
    expect(doc.nodes[created]).toMatchObject({ type: "Text", text: "Note" });
    expect(doc.relations[created]?.position).toEqual({ x: 400, y: 120 });
  });

  test("on a page with no room left right of its artboards, the text still goes where the click is", () => {
    const t = textOn();
    // A's right edge reaches the coordinate limit: no automatic place is left on the page.
    const width = [{ property: "width", value: "1000000px" }];
    t.run("setStyles", { nodeIds: [t.ids.A as string], declarations: width });
    t.key("T");
    t.click(400, 120);
    t.type("Note");
    t.editorKey("Escape");
    const doc = t.read();
    const created = getChildren(doc, t.pageId).at(-1) as string;
    expect(doc.nodes[created]).toMatchObject({ type: "Text", text: "Note" });
    expect(doc.relations[created]?.position).toEqual({ x: 400, y: 120 });
  });

  test.each(PLATFORMS)(
    "Escape puts the tool down; Undo of the creation closes its editor (%s)",
    (platform) => {
      const t = textOn(platform);
      t.key("t");
      t.key("Escape");
      t.click(55, 60);
      expect(t.layer()).toBe(null);
      expect(t.selected()).toEqual(["Row"]);

      t.key("t");
      t.click(55, 60);
      t.type("x");
      t.editorKey("z", { mod: true });
      expect(t.layer()).toBe(null);
      expect(t.childNames("Row")).toEqual(["One", "Two"]);
    },
  );
});

describe("review of #103: comments while text is edited", () => {
  test("a press on a comment pin leaves the text editor, what was typed committed", () => {
    const t = textOn();
    const { commentId } = t.run("addComment", { nodeId: t.ids.Box, text: "Hm" });
    t.doubleClick(20, 15);
    t.type(" there");
    expect(t.layer()).not.toBe(null);
    const pin = document.querySelector<HTMLElement>(`[data-od-comment="${commentId}"]`)!;
    pin.dispatchEvent(
      new window.PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 1,
      }) as unknown as Event,
    );
    pin.click();
    expect(t.layer()).toBe(null);
    const doc = (t.ask({ kind: "read" }) as { document: Document }).document;
    expect(doc.nodes[t.ids.Title!]).toMatchObject({ text: "Hello there" });
  });
});

describe("review of #156: the palette over a text being edited", () => {
  test("typing in the text runs no canvas shortcut", () => {
    const t = textOn();
    t.click(20, 15);
    t.key("Enter");
    const before = JSON.stringify(t.read());
    for (const key of ["t", "c", "Delete", "Backspace", "ArrowRight", " ", "Enter"]) {
      t.editorKey(key);
      t.editorKey(key, { shiftKey: true });
    }
    expect(t.layer()).not.toBe(null);
    expect(t.selected()).toEqual(["Title"]);
    expect(JSON.stringify(t.read())).toBe(before);
    t.menu("duplicate");
    t.menu("delete");
    expect(JSON.stringify(t.read())).toBe(before);
  });

  test("a click on a palette row keeps the text edited; Select All there selects its text", async () => {
    const t = textOn();
    t.click(20, 15);
    t.key("Enter");
    expect(t.layer()).not.toBe(null);
    t.menu("command-palette");
    await settle();
    const row = t.container.querySelector<HTMLElement>('[data-action="zoom-in"]')!;
    row.dispatchEvent(
      new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }) as never,
    );
    row.click();
    await settle();
    expect(t.container.querySelector(".od-palette-input")).toBe(null);
    expect(t.layer()).not.toBe(null);
    t.menu("command-palette");
    await settle();
    const all = t.container.querySelector<HTMLElement>('[data-action="select-all"]')!;
    all.dispatchEvent(
      new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }) as never,
    );
    all.click();
    await settle();
    expect(t.layer()).not.toBe(null);
    expect(t.selected()).toEqual(["Title"]);
  });
});
