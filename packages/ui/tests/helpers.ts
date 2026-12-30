import {
  type Author,
  type CachedFontFace,
  type ChosenImage,
  createDocument,
  createSession,
  type Document,
  type FontAdded,
  type FontFamilies,
  getPages,
  type Patch,
  type Session,
  type Timers,
} from "@opendesign/core";
import { signal } from "@preact/signals";
import { onTestFinished } from "bun:test";
import { Window } from "happy-dom";
import { options as preactOptions } from "preact";
import type { CommandRun, SelectedText } from "../src/editor.ts";
import type { Rect } from "../src/camera.ts";
import type { PanelHost } from "../src/panel-host.ts";
import { EMPTY_METRICS, type NodeMetrics } from "../src/metrics.ts";
import { createNotesDraft } from "../src/notes-draft.ts";
import { createPanelStore } from "../src/panel-store.ts";
import { pruneSelection } from "../src/selection.ts";
import { createScene, type Scene } from "../src/scene.ts";
import type { ToolbarHost } from "../src/toolbar.tsx";

export const HUMAN: Author = { kind: "human" };

const opened = new Set<Window>();

async function closePages(): Promise<void> {
  const pages = [...opened];
  opened.clear();
  await Promise.all(pages.map((window) => window.happyDOM.close()));
}

/**
 * A fresh happy-dom page, closed once its test ended: happy-dom keeps each page that is not, with all
 * that it shows, for as long as the process lives (#130). Its elements are typed as the DOM's: the scene
 * only uses the DOM API. Not for a test that runs with others at once (`--concurrent`): Bun refuses it the
 * end of its own.
 */
export function page(): { window: Window; container: HTMLElement } {
  const window = new Window();
  opened.add(window);
  // Not a function of this page's own: Bun keeps what it is given here, and the page with it.
  onTestFinished(closePages);
  const container = window.document.createElement("div");
  window.document.body.append(container);
  return { window, container: container as unknown as HTMLElement };
}

/** A session on `doc`, whose `run` returns the output of a command that must succeed. */
export function editor(doc: Document = createDocument(), options: { merge?: boolean } = {}) {
  // With `merge`, every command joins the same history entry until an undo or a redo.
  const mergeWindowMs = options.merge === true ? Number.POSITIVE_INFINITY : 0;
  const session = createSession({ document: doc, sessionSuffix: "t", mergeWindowMs });
  let time = 0;
  function execute(
    name: string,
    input: unknown,
  ): { output: Record<string, string>; patches: Patch[] } {
    const result = session.execute(name, input, { author: HUMAN, time: (time += 1000) });
    if (!result.ok) throw new Error(`${name} failed (${result.reason}): ${result.message}`);
    return { output: result.output as Record<string, string>, patches: result.patches };
  }
  return { session, doc: session.document, execute };
}

/** A scene on a document, with the editor that changes it and hands the patches over. */
export function sceneOn(
  doc: Document = createDocument(),
  options: { merge?: boolean; onModeShown?: (mode: string) => void } = {},
) {
  const { container, window } = page();
  const { session, execute } = editor(doc, options.merge ? { merge: true } : {});
  const scene = createScene(
    container,
    session.document,
    options.onModeShown === undefined ? {} : { onModeShown: options.onModeShown },
  );
  return {
    window,
    container,
    session,
    scene,
    doc: session.document,
    /** Runs a command and hands its patches to the scene. */
    run(name: string, input: unknown): Record<string, string> {
      const { output, patches } = execute(name, input);
      scene.applyPatches(patches);
      return output;
    },
    undo(): void {
      apply(scene, session, session.undo());
    },
    redo(): void {
      apply(scene, session, session.redo());
    },
  };
}

function apply(scene: Scene, _session: Session, result: ReturnType<Session["undo"]>): void {
  if (!result.ok) throw new Error(result.message);
  scene.applyPatches(result.patches);
}

/** The scene's root: the inert element holding the artboards. */
export function sceneRoot(container: HTMLElement): HTMLElement {
  const root = container.querySelector<HTMLElement>("[inert]");
  if (root === null) throw new Error("No scene root.");
  return root;
}

export function element(container: HTMLElement, id: string): HTMLElement {
  const found = container.querySelector<HTMLElement>(`[data-od-id="${id}"]`);
  if (found === null) throw new Error(`No element for ${id}.`);
  return found;
}

/** Every node element by ID. */
export function elementsById(container: HTMLElement): Map<string, Element> {
  const map = new Map<string, Element>();
  for (const found of container.querySelectorAll<HTMLElement>("[data-od-id]")) {
    map.set(found.dataset.odId as string, found);
  }
  return map;
}

/**
 * The whole scene as text: the root's tokens, then each element with its tag, attributes, styles
 * and text, children indented. Equal for two scenes that show the same thing.
 */
export function describeScene(container: HTMLElement): string {
  const lines: string[] = [];
  const root = sceneRoot(container);
  const tokens = Array.from({ length: root.style.length }, (_, i) => root.style.item(i))
    .filter((name) => name.startsWith("--"))
    .toSorted()
    .map((name) => `${name}: ${root.style.getPropertyValue(name)}`);
  lines.push(`tokens ${tokens.join("; ")}`);
  lines.push(`empty ${container.querySelector<HTMLElement>(".od-scene-empty")?.hidden === false}`);
  const walk = (node: Element, depth: number) => {
    const attributes = node
      .getAttributeNames()
      .toSorted()
      .map((name) => `${name}="${node.getAttribute(name)}"`)
      .join(" ");
    const text =
      node.children.length === 0 && node.textContent !== "" ? ` "${node.textContent}"` : "";
    lines.push(`${"  ".repeat(depth)}<${node.localName} ${attributes}>${text}`);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const child of root.children) walk(child, 0);
  return lines.join("\n");
}

/** Records the DOM mutations of `container` until `take` is called. */
export function recordMutations(window: Window, container: HTMLElement) {
  const observer = new window.MutationObserver(() => {});
  observer.observe(container as never, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
  return {
    take() {
      const records = observer.takeRecords();
      observer.disconnect();
      return records.map((record) => {
        const target = record.target as unknown as Element;
        const id = target.getAttribute?.("data-od-id") ?? target.localName ?? "#text";
        if (record.type === "attributes") return `${id}: attribute ${record.attributeName}`;
        if (record.type === "characterData") return `${id}: text`;
        const added = record.addedNodes.length;
        const removed = record.removedNodes.length;
        return `${id}: children +${added} -${removed}`;
      });
    },
  };
}

// Preact runs effects after the next frame; Bun has no frames, so they run on the next task.
preactOptions.requestAnimationFrame = (callback) => setTimeout(callback, 0);

/**
 * Waits for the panels' pending renders and effects: Preact renders a change on a later
 * microtask, and runs effects on the next task, which may render again.
 */
export async function settle(): Promise<void> {
  await task();
  await task();
  await task();
  await task();
}

function task(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Timers the test runs by hand: `advance` fires every timer due by then. */
export function manualTimers() {
  let now = 0;
  let nextHandle = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers: Timers = {
    setTimeout(run, ms) {
      const handle = nextHandle++;
      pending.set(handle, { at: now + ms, run });
      return handle;
    },
    clearTimeout(handle) {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    advance(ms: number) {
      now += ms;
      for (const [handle, timer] of [...pending].toSorted((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue;
        pending.delete(handle);
        timer.run();
      }
    },
    get pending() {
      return pending.size;
    },
  };
}

/**
 * Panels on a session of their own, without a canvas: the selection keeps what the canvas could
 * select, and every command runs as the human and is followed by the store, as in the app.
 */
export function panelHost(doc: Document = createDocument()) {
  const { session } = editor(doc);
  /** Each run, its name and input, and whether it ran in a gesture. */
  const gestures: { kept: boolean; runs: number }[] = [];
  let gestureRuns = 0;
  /** What `measure` returns: no box for a node unless a test gives one. */
  const boxes = new Map<string, { box: Rect; metrics: NodeMetrics }>();
  /** What the next `chooseImage` answers. */
  let chosen: ChosenImage = { ok: false, reason: "canceled", message: "No image was picked." };
  /** What the canvas computes for a node: nothing unless a test says so. */
  const computed = new Map<string, Record<string, string>>();
  const fontFamilies = signal<FontFamilies | null>(null);
  const cachedFonts = signal<readonly CachedFontFace[]>([]);
  /** What the panels asked of the fonts, in order. */
  const fontCalls: string[] = [];
  /** What the next `fonts.add` answers. */
  let added: Promise<FontAdded> = Promise.resolve({ ok: true });
  const store = createPanelStore(session.document);
  const selection = signal<readonly string[]>([]);
  const shownPage = signal<string | null>(getPages(session.document)[0] ?? null);
  const shownMode = signal<string>(session.document.tokens.modes[0] as string);
  const working = signal<ReadonlyMap<string, readonly string[]>>(new Map());
  const selectedText = signal<SelectedText | null>(null);
  const runs: { name: string; input: unknown }[] = [];
  let time = 0;
  const run = (name: string, input: unknown): CommandRun => {
    runs.push({ name, input });
    const result = session.execute(name, input, { author: HUMAN, time: (time += 1000) });
    if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
    store.applyPatches(result.patches);
    selection.value = pruneSelection(session.document, selection.peek(), shownPage.peek());
    if (shownPage.peek() === null || !Object.hasOwn(session.document.pages, shownPage.peek()!)) {
      shownPage.value = getPages(session.document)[0] ?? null;
    }
    if (!session.document.tokens.modes.includes(shownMode.peek())) {
      shownMode.value = session.document.tokens.modes[0] as string;
    }
    return { ok: true, output: result.output };
  };
  const host: PanelHost = {
    writable: true,
    key: 1,
    store,
    notes: createNotesDraft(store.notes, (name, input) => host.run(name, input)),
    doc: session.document,
    selection,
    shownPage,
    shownMode,
    working,
    selectedText,
    select: (ids) => {
      selection.value = pruneSelection(session.document, ids, shownPage.peek());
    },
    showPage: (pageId) => {
      if (Object.hasOwn(session.document.pages, pageId)) shownPage.value = pageId;
    },
    showMode: (mode) => {
      if (session.document.tokens.modes.includes(mode)) shownMode.value = mode;
    },
    run: (name, input) => {
      // As the app: a change outside the gesture ends it first.
      if (session.gesture !== null) endGesture(true);
      return run(name, input);
    },
    moveNodes: (input) => host.run("moveNodes", input),
    gesture: {
      run(name, input) {
        if (session.gesture === null) {
          session.beginGesture({ author: HUMAN, time: (time += 1000) });
          gestureRuns = 0;
        }
        gestureRuns++;
        runs.push({ name, input });
        const result = session.execute(name, input, { author: HUMAN, time: (time += 1) });
        if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
        store.applyPatches(result.patches);
        return { ok: true, output: result.output };
      },
      end: (keep) => endGesture(keep),
      interrupted: signal(0),
    },
    measure: (id) => boxes.get(id) ?? null,
    computed: (id) => {
      const style = computed.get(id);
      return style === undefined ? null : { getPropertyValue: (name) => style[name] ?? "" };
    },
    chooseImage: () => Promise.resolve(chosen),
    fonts: {
      families: fontFamilies,
      cached: cachedFonts,
      load: () => void fontCalls.push("load"),
      preview: (family) => void fontCalls.push(`preview ${family}`),
      add: (family) => {
        fontCalls.push(`add ${family}`);
        return added;
      },
    },
  };
  function endGesture(keep: boolean): void {
    if (session.gesture === null) return;
    const ended = keep ? session.commitGesture() : session.cancelGesture();
    store.applyPatches(ended.patches);
    gestures.push({ kept: keep, runs: gestureRuns });
  }
  /** Runs a command that must succeed, as an agent would: not counted in `runs`. */
  const execute = (name: string, input: unknown): Record<string, string> => {
    const result = run(name, input);
    runs.pop();
    if (!result.ok) throw new Error(`${name} failed: ${result.message}`);
    return result.output as Record<string, string>;
  };
  return {
    host,
    session,
    doc: session.document,
    runs,
    execute,
    selection,
    shownPage,
    shownMode,
    working,
    selectedText,
    gestures,
    boxes,
    /** Sets what the next `chooseImage` answers. */
    choose(result: ChosenImage) {
      chosen = result;
    },
    computed,
    fontFamilies,
    cachedFonts,
    fontCalls,
    /** Sets what the next `fonts.add` answers. */
    adding(result: Promise<FontAdded>) {
      added = result;
    },
    measured: (id: string, box: Rect) => boxes.set(id, { box, metrics: EMPTY_METRICS }),
  };
}

/** A canvas toolbar where nothing can run, for a test of what is around it. */
export function toolbarHost(): ToolbarHost {
  return {
    platform: "other",
    tool: signal("move"),
    zoom: signal(1),
    message: signal(null),
    version: signal(0),
    has: () => true,
    available: () => false,
    arrangeable: () => "few",
    run: () => {},
    dismiss: () => {},
    design: signal(null),
    openAgents: null,
  };
}
