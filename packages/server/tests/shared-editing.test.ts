// A person who edits a document of the service from a view (#267), agents and other views beside
// them: the real document of a view, client and host, on a link and a clock of the test. The editor
// itself on such a document: `packages/ui/tests/latency.test.ts`.

import {
  AGENT_WAIT_MS,
  createDocument,
  createSession,
  createSharedDocument,
  type Document,
  getChildren,
  openDocument,
  type Patch,
  RESERVATION_MS,
  serializeDocument,
  type SharedDocument,
  type SyncFeature,
  type SyncOutcomeFailure,
  validateDocument,
} from "@opendesign/core";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SaveOutcome, ServedDocument } from "../src/document.ts";
import { createDocumentService, type DocumentService } from "../src/document-service.ts";
import { createSyncHub, type SyncHub } from "../src/sync-hub.ts";
import {
  type Clock,
  connectView,
  createClock,
  createNetwork,
  type Network,
  settled,
} from "./sync-link.ts";

const AGENT = { kind: "agent", id: "a" } as const;
const HUMAN = { kind: "human" } as const;
const PATH = "/designs/card.opendesign";

/** A page, and an artboard that holds a card with a text in it, and a note. */
const DESIGN = (() => {
  const session = createSession({ document: createDocument(), sessionSuffix: "file" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: HUMAN, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as { pageId: string; nodeId: string };
  };
  const { pageId } = run("createPage", { name: "Page 1" });
  const { nodeId: board } = run("createArtboard", { pageId, name: "B", width: 90, height: 90 });
  const card = run("createNode", { parent: board, type: "Frame", tag: "div" }).nodeId;
  const text = (parent: string, value: string) =>
    run("createNode", { parent, type: "Text", tag: "p", text: value }).nodeId;
  const [title, note] = [text(card, "Title"), text(board, "Note")] as [string, string];
  return { text: session.serialize(), pageId, board, card, title, note };
})();
const { pageId: PAGE, board, card, title, note } = DESIGN;

let clock: Clock;
let service: DocumentService;
let hub: SyncHub;
let network: Network;
let disk: string;
let saving: () => Promise<SaveOutcome>;
let views: View[];

function startHost(): void {
  service = createDocumentService({
    savesFirst: true,
    clock: () => clock.now,
    timers: clock.timers,
  });
  hub = createSyncHub({
    service,
    viewFile: async (path, options) => ({
      ok: true,
      view: service.view(service.at(path) ?? (await load()), options),
    }),
    features: ["write", "presence", "state"],
    timers: clock.timers,
  });
}

async function load(): Promise<ServedDocument> {
  const text = disk;
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  const loaded = await service.load({
    path: PATH,
    document: opened.document,
    text,
    read: async () => ({ ok: true, text: disk }),
    async save(_path, _known, next) {
      const saved = await saving();
      if (saved.ok || saved.unknown === true) disk = next;
      return saved;
    },
  });
  if (loaded === null) throw new Error("It has changes that are not saved.");
  return loaded;
}
const there = () => service.at(PATH) as ServedDocument;

beforeEach(async () => {
  clock = createClock();
  disk = DESIGN.text;
  saving = async () => ({ ok: true });
  views = [];
  startHost();
  network = createNetwork(hub, clock);
  network.delay = 75;
  service.open(await load());
});
afterEach(async () => {
  for (const { doc } of views) doc.client.close();
  await service.end({ discard: true });
});

/** A view as an editor uses it: it changes its canvas by the patches it is given, and only them. */
type View = {
  readonly doc: SharedDocument;
  canvas: Document | null;
  stopped: number;
  refused: SyncOutcomeFailure[];
  run(name: string, input: unknown): Record<string, unknown>;
  begin(): void;
  commit(): void;
  cancel(): void;
  undo(): void;
};
const copy = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;

/** By hand: whatever a list of patches says, and in whatever order, is what a canvas is given. */
function applyTo(canvas: Document, patch: Patch): void {
  let at = canvas as unknown as Record<string, unknown>;
  for (const key of patch.path.slice(0, -1)) at = at[key] as Record<string, unknown>;
  const last = patch.path.at(-1) as string;
  if (patch.op === "remove") delete at[last];
  else at[last] = copy(patch.value);
}

function open(editing = true, features?: readonly SyncFeature[]): View {
  const apply = (patches: readonly Patch[]) => {
    for (const patch of patches) applyTo(view.canvas as Document, patch);
  };
  const doc = createSharedDocument({
    connect: (of) => connectView(network, clock, of),
    document: { path: PATH },
    editing,
    ...(features === undefined ? {} : { features }),
    idSuffix: `v${String(views.length).padStart(5, "0")}`,
    onReset: (shown) => (view.canvas = copy(shown)),
    onShown: apply,
    onStopped: () => view.stopped++,
    onStepRefused: (_kind, refusal) => view.refused.push(refusal),
  });
  const view: View = {
    doc,
    canvas: null,
    stopped: 0,
    refused: [],
    run(name, input) {
      const ran = doc.execute(name, input, { time: clock.now });
      if (!ran.ok) throw new Error(ran.message);
      apply(ran.patches);
      expectSame(view.canvas, doc.document);
      return ran.output as Record<string, unknown>;
    },
    begin: () => doc.beginGesture({ time: clock.now }),
    commit: () => void doc.commitGesture(),
    cancel() {
      apply(doc.cancelGesture().patches);
      expectSame(view.canvas, doc.document);
    },
    undo() {
      const undone = doc.undo();
      if (undone.ok) apply(undone.patches);
    },
  };
  views.push(view);
  return view;
}
async function joined(editing = true, features?: readonly SyncFeature[]): Promise<View> {
  const view = open(editing, features);
  await clock.pass(1_000);
  expect(view.doc.client.status).toEqual({ state: "live" });
  return view;
}

const bytes = (document: Document | null) => document && serializeDocument(document);
const expectSame = (a: Document | null, b: Document | null) => expect(bytes(a)).toBe(bytes(b));
/** Once all is answered: what the view shows, what it knows and what the host has, to the byte. */
async function expectConverged(view: View): Promise<void> {
  const host = (await there().snapshot())?.text as string;
  expect(view.doc.client.pending).toBe(0);
  expect(bytes(view.doc.document)).toBe(host);
  expect(bytes(view.doc.client.document)).toBe(host);
  expect(bytes(view.canvas)).toBe(host);
  const checked = validateDocument(JSON.parse(host));
  expect(checked.ok).toBe(true);
}

const textIn = (document: Document | null, nodeId: string) => {
  const node = document?.nodes[nodeId];
  return node?.type === "Text" ? node.text : undefined;
};
const styleIn = (document: Document | null, nodeId: string, property: string) =>
  document?.nodes[nodeId]?.styles[property];
const onDisk = () => {
  const opened = openDocument(disk);
  if (!opened.ok) throw new Error(opened.message);
  return opened.document;
};
const setText = (nodeId: string, text: string) => ["setText", { nodeId, text }] as const;
const setLeft = (nodeId: string, left: number) =>
  [
    "setStyles",
    { nodeIds: [nodeId], declarations: [{ property: "left", value: `${left}px` }] },
  ] as const;
const agentWrites = (nodeId: string, text: string) =>
  there().host.execute("setText", { nodeId, text }, AGENT);
const sent = (type: string) =>
  network.log.filter((one) => one.direction === "toHost" && one.message.type === type);
const lastOperation = () => sent("operation").at(-1)?.message.operation as { commands: unknown[] };
const reasons = ({ doc }: View) => doc.client.drafts.map(({ refusal }) => refusal.reason);
/** What a promise gave, or `undefined` while it gave nothing. */
function track<T>(promise: Promise<T>): { readonly value: T | undefined } {
  const tracked: { value: T | undefined } = { value: undefined };
  void promise.then((value) => (tracked.value = value));
  return tracked;
}

const comment = (view: View) =>
  view.run("addComment", { nodeId: card, text: "Wider" }).commentId as string;
const statesSent = () => network.log.filter(({ message }) => message.type === "state").length;

describe("what the host says of a document beside its text", () => {
  const STATE = ["write", "presence", "state"] as const;
  test("is told to a view that asked for it, and only when it changed", async () => {
    const [view, other] = [await joined(true, STATE), await joined(false)];
    const nothing = {
      path: PATH,
      canUndo: false,
      canRedo: false,
      unsaved: false,
      saveError: null,
      working: [],
      claims: [],
      comments: [],
    };
    expect(view.doc.client.state).toEqual(nothing);
    expect(other.doc.client.state).toBeNull();
    expect(statesSent()).toBe(1);
    await agentWrites(title, "By an agent");
    await agentWrites(title, "By an agent, again");
    await clock.pass(1_000);
    expect(view.doc.client.state).toEqual({ ...nothing, canUndo: true });
    const told = statesSent();
    await agentWrites(title, "Nothing new of its state");
    await clock.pass(1_000);
    expect(statesSent()).toBe(told);
  });

  test("says whether there is something to undo, before the answer that changes it", async () => {
    const view = await joined(true, STATE);
    expect([view.doc.canUndo, view.doc.canRedo]).toEqual([false, false]);
    view.run(...setText(title, "Mine"));
    // The host does not know it yet: there is something to undo all the same.
    expect(view.doc.canUndo).toBe(true);
    await clock.pass(1_000);
    expect([view.doc.canUndo, view.doc.canRedo]).toEqual([true, false]);
    view.undo();
    await clock.pass(1_000);
    expect([view.doc.canUndo, view.doc.canRedo]).toEqual([false, true]);
    // With no word of it, it is always asked.
    const other = await joined(true);
    other.doc.client.takeOver();
    await clock.pass(1_000);
    expect([other.doc.canUndo, other.doc.canRedo]).toEqual([true, true]);
  });

  test("has the agents' marks, on artboards, and their claims, until they end by themselves", async () => {
    const view = await joined(true, STATE);
    const id = comment(view);
    await clock.pass(1_000);
    const { host } = there();
    await host.setWorking("a", [title, note]);
    expect(await host.claimComment("a", id)).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(view.doc.client.state).toMatchObject({
      working: [{ agent: "a", nodeIds: [board] }],
      claims: [{ commentId: id, agent: "a" }],
    });
    await host.setWorking("a", null);
    view.run("resolveComment", { commentId: id, resolved: true });
    await clock.pass(1_000);
    expect(view.doc.client.state).toMatchObject({ working: [], claims: [] });
  });

  test("tells what was done for a comment, which the person can undo alone", async () => {
    const view = await joined(true, STATE);
    const id = comment(view);
    await clock.pass(1_000);
    const known = (entries: number) => [{ id, entries, olderDropped: false, beforeOpen: false }];
    expect(view.doc.client.state?.comments).toEqual(known(0));
    const forComment = { forComment: id };
    await there().host.execute("setText", { nodeId: title, text: "Done" }, AGENT, forComment);
    view.run(...setText(note, "Mine"));
    await clock.pass(1_000);
    expect(view.doc.client.state?.comments).toEqual(known(1));
    const undone = track(view.doc.undoComment(id));
    await clock.pass(1_000);
    expect(undone.value).toMatchObject({ ok: true, output: { entries: 1, changeCount: 1 } });
    expect([textIn(view.canvas, title), textIn(view.canvas, note)]).toEqual(["Title", "Mine"]);
    expect(view.doc.client.state?.comments).toEqual(known(0));
    await expectConverged(view);
    // Over later work, it is refused, and nothing changes.
    await there().host.execute("setText", { nodeId: title, text: "Again" }, AGENT, forComment);
    await clock.pass(1_000);
    view.run(...setText(title, "Over it"));
    const refused = track(view.doc.undoComment(id));
    await clock.pass(1_000);
    expect(refused.value).toMatchObject({ ok: false, reason: "conflict" });
    const unknown = track(view.doc.undoComment("nope"));
    await clock.pass(1_000);
    expect(unknown.value).toMatchObject({ ok: false, reason: "unknown-comment" });
    await expectConverged(view);
  });

  test("of a comment the file had when it was opened, what was done before is not known", async () => {
    const view = await joined(true, STATE);
    const id = comment(view);
    await clock.pass(1_000);
    await load();
    await clock.pass(1_000);
    expect(view.doc.client.state?.comments).toEqual([]);
    const forComment = { forComment: id };
    await there().host.execute("setText", { nodeId: title, text: "Done" }, AGENT, forComment);
    await clock.pass(1_000);
    expect(view.doc.client.state?.comments).toEqual([
      { id, entries: 1, olderDropped: false, beforeOpen: true },
    ]);
  });

  test("an undo for a comment is not asked of a host that does not tell of them", async () => {
    const view = await joined(true);
    const asked = track(view.doc.undoComment("c"));
    await clock.pass(1_000);
    expect(asked.value).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(sent("operation")).toHaveLength(0);
  });
});

describe("a gesture", () => {
  test("shows at once, is one step of the history, and one change for everyone", async () => {
    const [view, other] = [await joined(), await joined(false)];
    view.begin();
    for (let left = 1; left <= 50; left++) view.run(...setLeft(card, left));
    expect(styleIn(view.doc.document, card, "left")).toBe("50px");
    expect(sent("operation")).toHaveLength(0);
    view.commit();
    await clock.pass(1_000);
    // Fifty moves, of which the last one says it all.
    expect(lastOperation().commands).toHaveLength(1);
    expect(there().revision).toBe(1);
    expect(styleIn(other.doc.document, card, "left")).toBe("50px");
    await expectConverged(view);
    view.undo();
    await clock.pass(1_000);
    expect(disk).toBe(DESIGN.text);
    await expectConverged(view);
  });

  test("cancelled, by Escape or by an undo, never was: the host only hears that it is over", async () => {
    const view = await joined();
    for (const end of ["cancel", "undo"] as const) {
      view.begin();
      view.run(...setLeft(card, 7));
      view[end]();
      expect(bytes(view.doc.document)).toBe(DESIGN.text);
      expect(view.doc.gesture).toBe(null);
    }
    await clock.pass(1_000);
    expect(sent("operation")).toHaveLength(0);
    expect(there().revision).toBe(0);
    expect(await agentWrites(note, "Agent")).toMatchObject({ ok: true });
  });

  test("creates what it goes on to change: the host gives it the same IDs", async () => {
    const view = await joined();
    view.begin();
    const made = view.run("createNode", { parent: board, type: "Text", tag: "p", text: "" });
    const nodeId = made.nodeId as string;
    // One that fails and one that changes nothing leave no trace, not even a number.
    expect(view.doc.execute("deleteNodes", { nodeIds: ["no"] }, { time: 0 }).ok).toBe(false);
    view.run(...setText(note, "Note"));
    for (const text of ["N", "Ne", "New"]) view.run(...setText(nodeId, text));
    const copied = view.run("duplicateNodes", { nodeIds: [nodeId, card] });
    view.commit();
    // The next one, before any answer.
    const [copyOfText, copyOfCard] = copied.nodeIds as [string, string];
    view.run(...setText(copyOfText, "Copy"));
    view.run("deleteNodes", { nodeIds: [copyOfCard] });
    expect(sent("operation")).toHaveLength(3);
    await clock.pass(1_000);
    expect(textIn(onDisk(), nodeId)).toBe("New");
    expect(textIn(onDisk(), copyOfText)).toBe("Copy");
    expect(view.doc.client.drafts).toEqual([]);
    await expectConverged(view);
  });

  test("is not in what an agent reads; its writes wait for it, in order, then come after it", async () => {
    const view = await joined();
    view.begin();
    view.run(...setText(note, "Half"));
    await clock.pass(100);
    const read = await there().host.read();
    expect(read.ok && textIn(read.document, note)).toBe("Note");
    const writes = ["1", "2", "3"].map((text) => track(agentWrites(title, text)));
    await clock.pass(1_000);
    expect(writes.map(({ value }) => value)).toEqual([undefined, undefined, undefined]);
    view.commit();
    await clock.pass(1_000);
    expect(writes.map(({ value }) => value?.ok)).toEqual([true, true, true]);
    expect(textIn(onDisk(), title)).toBe("3");
    // The person's came first: it is under the agents'.
    expect(there().revision).toBe(4);
    await expectConverged(view);
  });

  test("that goes on makes an agent's write `busy`, which never lands after", async () => {
    const view = await joined();
    view.begin();
    await clock.pass(100);
    const write = track(agentWrites(title, "Late"));
    const undo = track(there().host.undoAuthor(AGENT));
    for (let waited = 0; waited < AGENT_WAIT_MS + 1_000; waited += 500) {
      view.run(...setLeft(card, waited + 1));
      view.doc.renewGesture(clock.now);
      // oxlint-disable-next-line no-await-in-loop -- the pointer moves
      await clock.pass(500);
    }
    expect(write.value).toMatchObject({ ok: false, reason: "busy" });
    expect(undo.value).toMatchObject({ ok: false, reason: "busy" });
    view.commit();
    await clock.pass(20_000);
    expect(textIn(onDisk(), title)).toBe("Title");
    expect(there().revision).toBe(1);
  });

  test("over in time, but whose save takes long, leaves an agent's write `busy` all the same", async () => {
    const view = await joined();
    view.begin();
    view.run(...setLeft(card, 5));
    await clock.pass(100);
    const write = track(agentWrites(title, "Late"));
    await clock.pass(AGENT_WAIT_MS - 1_000);
    let saved: (() => void) | null = null;
    saving = () => new Promise((resolve) => (saved = () => resolve({ ok: true })));
    view.commit();
    await clock.pass(500);
    expect(write.value).toBe(undefined);
    await clock.pass(1_000);
    expect(write.value).toMatchObject({ ok: false, reason: "busy" });
    saving = async () => ({ ok: true });
    saved!();
    await clock.pass(1_000);
    expect(textIn(onDisk(), title)).toBe("Title");
    expect(there().revision).toBe(1);
    await expectConverged(view);
  });

  test("nobody goes on with holds nothing after a while, and is still made over what came", async () => {
    const view = await joined();
    view.begin();
    view.run(...setLeft(card, 5));
    await clock.pass(RESERVATION_MS - 1_000);
    const write = track(agentWrites(title, "Agent"));
    await clock.pass(500);
    expect(write.value).toBe(undefined);
    await clock.pass(1_000);
    expect(write.value).toMatchObject({ ok: true });
    expect(textIn(view.doc.document, title)).toBe("Agent");
    expect(styleIn(view.doc.document, card, "left")).toBe("5px");
    view.commit();
    await clock.pass(1_000);
    expect(styleIn(onDisk(), card, "left")).toBe("5px");
    await expectConverged(view);
  });

  test("begun while an agent's write was in the queue lets that one wait again, in its place", async () => {
    const view = await joined();
    let saved: (() => void) | null = null;
    saving = () => new Promise((resolve) => (saved = () => resolve({ ok: true })));
    const [first, second] = [
      track(agentWrites(title, "First")),
      track(agentWrites(title, "Second")),
    ];
    await settled();
    view.begin();
    await clock.pass(100);
    const third = track(agentWrites(title, "Third"));
    saving = async () => ({ ok: true });
    saved!();
    await clock.pass(500);
    expect([first.value?.ok, second.value, third.value]).toEqual([true, undefined, undefined]);
    view.cancel();
    await clock.pass(500);
    expect([second.value?.ok, third.value?.ok]).toEqual([true, true]);
    expect(textIn(onDisk(), title)).toBe("Third");
  });

  test("lets go of the document as its link is cut, and takes it again with the next one", async () => {
    const view = await joined();
    view.begin();
    view.run(...setLeft(card, 5));
    await clock.pass(200);
    const waiting = track(agentWrites(title, "Agent"));
    await clock.pass(200);
    network.cut();
    await clock.pass(10);
    expect(waiting.value).toMatchObject({ ok: true });
    await clock.pass(1_500);
    expect(view.doc.client.status.state).toBe("live");
    const again = track(agentWrites(title, "Again"));
    await clock.pass(200);
    expect(again.value).toBe(undefined);
    view.run(...setLeft(card, 6));
    view.commit();
    await clock.pass(1_000);
    expect(again.value).toMatchObject({ ok: true });
    expect(styleIn(onDisk(), card, "left")).toBe("6px");
    await expectConverged(view);
  });
});

describe("a change of someone else", () => {
  test("on the same thing, before the gesture held the document, stops it: it is kept", async () => {
    const view = await joined();
    // Made already, and on its way to the view as the person begins.
    await agentWrites(note, "Agent");
    view.begin();
    view.run(...setText(note, "Mine"));
    view.run(...setLeft(card, 5));
    await clock.pass(500);
    expect(view.stopped).toBe(1);
    expect(view.doc.gesture).toBe(null);
    expect(textIn(view.doc.document, note)).toBe("Agent");
    expect(styleIn(view.doc.document, card, "left")).toBe(undefined);
    expect(reasons(view)).toEqual(["conflict"]);
    expect(sent("operation")).toHaveLength(0);
    // It holds nothing any more, and does not come back by itself.
    expect(await agentWrites(note, "After")).toMatchObject({ ok: true });
    await clock.pass(20_000);
    expect(textIn(onDisk(), note)).toBe("After");
    // The person asks for it: over what is there now.
    const n = view.doc.client.drafts[0]?.n ?? 0;
    expect(view.doc.again(n, { time: clock.now })).toEqual({ ok: true });
    expect(textIn(view.doc.document, note)).toBe("Mine");
    expect(view.doc.client.drafts).toEqual([]);
    await clock.pass(1_000);
    expect(styleIn(onDisk(), card, "left")).toBe("5px");
    await expectConverged(view);
  });

  test("on something else goes under it", async () => {
    const view = await joined();
    await agentWrites(title, "Agent");
    view.begin();
    view.run(...setText(note, "Mine"));
    await clock.pass(500);
    expect(textIn(view.doc.document, title)).toBe("Agent");
    expect(textIn(view.doc.document, note)).toBe("Mine");
    expect(view.stopped).toBe(0);
    view.commit();
    await clock.pass(500);
    await expectConverged(view);
  });

  test("unseen when the gesture is committed refuses it, though it held the document", async () => {
    const view = await joined();
    view.begin();
    view.run(...setText(note, "Mine"));
    await clock.pass(500);
    // Past the agents' writes: a change no reservation holds.
    await there().human.execute("setText", { nodeId: note, text: "Theirs" });
    view.commit();
    expect(textIn(view.doc.document, note)).toBe("Mine");
    await clock.pass(500);
    expect(reasons(view)).toEqual(["conflict"]);
    expect(textIn(view.doc.document, note)).toBe("Theirs");
    await expectConverged(view);
  });

  test("in what is copied refuses the copy: its nodes would have each other's IDs", async () => {
    const view = await joined();
    const added = await there().host.execute(
      "createNode",
      { parent: card, type: "Text", tag: "p", text: "New", index: 0 },
      AGENT,
    );
    expect(added.ok).toBe(true);
    view.begin();
    view.run("duplicateNodes", { nodeIds: [card] });
    view.commit();
    await clock.pass(1_000);
    expect(reasons(view)).toEqual(["conflict"]);
    await expectConverged(view);
  });

  test("in what pasted HTML clones refuses it too, though it makes as many nodes", async () => {
    const view = await joined();
    const { nodeId: second } = (await there()
      .host.execute("createNode", { parent: card, type: "Text", tag: "p", text: "Second" }, AGENT)
      .then((made) => made.ok && made.output)) as { nodeId: string };
    await clock.pass(500);
    network.up = false;
    network.cut();
    await clock.pass(10);
    const html = `<od-clone node="${card}"></od-clone>`;
    const [copied] = view.run("insertHtml", { parent: board, html }).nodeIds as [string];
    const shown = view.doc.document as Document;
    const [first] = Object.keys(shown.nodes).filter(
      (id) => shown.relations[id]?.parent === copied && textIn(shown, id) === "Title",
    ) as [string];
    view.run(...setText(first, "Mine"));
    await there().host.execute("moveNodes", { nodeIds: [second], parent: card, index: 0 }, AGENT);
    network.up = true;
    await clock.pass(5_000);
    expect(reasons(view)).toEqual(["conflict", "rejected"]);
    expect(disk).not.toContain("Mine");
    await expectConverged(view);
  });

  test.each([
    ["a duplicate", "duplicateNodes", { nodeIds: [board] }],
    ["pasted HTML", "insertHtml", { parent: PAGE, html: `<od-clone node="${board}"></od-clone>` }],
  ] as const)(
    "in %s of nested nodes, that would swap two of them, refuses it",
    async (_, name, input) => {
      const view = await joined();
      network.up = false;
      network.cut();
      await clock.pass(10);
      view.run(name, input);
      const shown = view.doc.document as Document;
      const copied = Object.keys(shown.nodes).find(
        (id) => id !== title && textIn(shown, id) === "Title",
      ) as string;
      view.run(...setText(copied, "Mine"));
      // Out of the card and after the note: in the copy, each text would have the ID of the other.
      await there().host.execute("moveNodes", { nodeIds: [title], parent: board }, AGENT);
      network.up = true;
      await clock.pass(5_000);
      expect(reasons(view)).toEqual(["conflict", "rejected"]);
      expect(disk).not.toContain("Mine");
      await expectConverged(view);
    },
  );

  test("not seen yet refuses an undo, and so does an edit under it that was refused", async () => {
    const view = await joined();
    view.run(...setText(note, "One"));
    await clock.pass(1_000);
    await agentWrites(title, "Agent");
    view.undo();
    await clock.pass(1_000);
    expect(view.refused.map(({ reason }) => reason)).toEqual(["stale"]);
    expect(textIn(onDisk(), note)).toBe("One");

    // The person saw "Two" and takes it back; the host never had it. "One" must stay.
    saving = async () => ({ ok: false, message: "Full" });
    view.run(...setText(note, "Two"));
    view.undo();
    await clock.pass(80);
    saving = async () => ({ ok: true });
    await clock.pass(1_000);
    expect(view.refused.map(({ reason }) => reason)).toEqual(["stale", "stale"]);
    expect(reasons(view)).toEqual(["save-failed"]);
    expect(textIn(onDisk(), note)).toBe("One");
    await expectConverged(view);
  });
});

const first = (view: View) => view.doc.client.drafts[0]!.n;
const keep = (view: View, how: "mine" | "both" = "mine", n = first(view)) =>
  view.doc.again(n, { time: clock.now }, how);
/** The person types in `nodeId` while `theirs`, made just before, is on its way. */
async function overlapped(view: View, theirs: () => Promise<unknown>, own: () => void) {
  await theirs();
  view.begin();
  own();
  await clock.pass(500);
  expect(view.doc.client.drafts).toHaveLength(1);
}
const onHost = async () => JSON.parse((await there().snapshot())!.text) as Document;
const textsIn = (document: Document, parent: string) =>
  getChildren(document, parent).map((id) => textIn(document, id));

describe("a draft over what someone else did", () => {
  const AGENT_TOO = { by: AGENT, clashes: true } as const;

  test("says what keeping it would change, by whom it was beaten, and writes nothing", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => agentWrites(title, "Agent"),
      () => view.run(...setText(title, "Mine")),
    );
    const before = bytes(view.doc.document);
    expect(view.doc.overlap(first(view))).toMatchObject({
      ...AGENT_TOO,
      state: "differs",
      nodes: [title],
      changes: [{ op: "update", path: ["nodes", title, "text"], value: "Mine" }],
      lost: null,
      both: title,
    });
    expect(bytes(view.doc.document)).toBe(before);
    expect(view.doc.client.pending).toBe(0);
  });

  test("kept, is one step that an undo takes back to the agent's", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => agentWrites(title, "Agent"),
      () => view.run(...setText(title, "Mine")),
    );
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(textIn(await onHost(), title)).toBe("Mine");
    view.undo();
    await clock.pass(1_000);
    expect(textIn(await onHost(), title)).toBe("Agent");
    await expectConverged(view);
  });

  test("of a text, both are kept: the person's in a copy right after, in one step", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => agentWrites(title, "Agent"),
      () => view.run(...setText(title, "Mine")),
    );
    expect(keep(view, "both")).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(textsIn(await onHost(), card)).toEqual(["Agent", "Mine"]);
    await expectConverged(view);
    view.undo();
    await clock.pass(1_000);
    expect(textsIn(await onHost(), card)).toEqual(["Agent"]);
    await expectConverged(view);
  });

  test("offers no copy of what would lie over the first, or is more than a text", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => agentWrites(title, "Agent"),
      () => {
        view.run(...setText(title, "Mine"));
        view.run(...setLeft(title, 4));
      },
    );
    expect(view.doc.overlap(first(view))?.both).toBe(null);
    expect(keep(view, "both").ok).toBe(false);
    view.doc.client.discard(first(view));
    view.run("setStyles", {
      nodeIds: [note],
      declarations: [{ property: "position", value: "absolute" }],
    });
    await clock.pass(1_000);
    await overlapped(
      view,
      () => agentWrites(note, "Agent"),
      () => view.run(...setText(note, "Mine")),
    );
    expect(view.doc.overlap(first(view))).toMatchObject({ state: "differs", both: null });
  });

  test("of what the agent deleted brings it back, with all it had, where it was", async () => {
    const view = await joined();
    view.run("setNodeProps", { nodeIds: [card], name: "Hero" });
    view.run(...setLeft(card, 7));
    await clock.pass(1_000);
    await overlapped(
      view,
      () => there().host.execute("deleteNodes", { nodeIds: [card] }, AGENT),
      () => view.run(...setText(title, "Mine")),
    );
    expect(view.doc.overlap(first(view))).toMatchObject({
      ...AGENT_TOO,
      state: "differs",
      nodes: [],
      lost: { name: "Title", within: "Hero" },
      both: null,
    });
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    const now = await onHost();
    const [hero, after] = getChildren(now, board) as [string, string];
    expect(now.nodes[hero]).toMatchObject({ name: "Hero", styles: { left: "7px" } });
    expect(textsIn(now, hero)).toEqual(["Mine"]);
    expect(after).toBe(note);
    await expectConverged(view);
    view.undo();
    await clock.pass(1_000);
    expect(getChildren(await onHost(), board)).toEqual([note]);
  });

  test("on the same deleted thing as another is made on what the first brought back", async () => {
    const view = await joined();
    await there().host.execute("deleteNodes", { nodeIds: [card] }, AGENT);
    view.run(...setText(title, "Mine"));
    view.run(...setLeft(card, 9));
    await clock.pass(500);
    expect(view.doc.client.drafts).toHaveLength(2);
    expect(keep(view)).toEqual({ ok: true });
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    const now = await onHost();
    const [back, ...others] = getChildren(now, board) as [string, string];
    expect(others).toEqual([note]);
    expect(styleIn(now, back, "left")).toBe("9px");
    expect(textsIn(now, back)).toEqual(["Mine"]);
    await expectConverged(view);
  });

  test("of an artboard that the agent deleted puts it back at its place", async () => {
    const view = await joined();
    view.run("setArtboardPositions", { positions: [{ nodeId: board, x: 340, y: 120 }] });
    await clock.pass(1_000);
    await overlapped(
      view,
      () => there().host.execute("deleteNodes", { nodeIds: [board] }, AGENT),
      () => view.run(...setText(note, "Mine")),
    );
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    const now = await onHost();
    const [back] = getChildren(now, PAGE) as [string];
    expect(now.relations[back]).toMatchObject({ position: { x: 340, y: 120 } });
    await expectConverged(view);
  });

  test("of a place, when both moved it: the person's is where they put it", async () => {
    const view = await joined();
    const move = (parent: string, index: number) =>
      ["moveNodes", { nodeIds: [title], parent, index }] as const;
    await overlapped(
      view,
      () => there().host.execute(...move(board, 0), AGENT),
      () => view.run(...move(board, 2)),
    );
    const told = view.doc.overlap(first(view));
    expect(told).toMatchObject({ ...AGENT_TOO, state: "differs", nodes: [title], both: null });
    expect(told!.changes.every(({ path }) => path[0] === "relations" && path[1] === title)).toBe(
      true,
    );
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(getChildren(await onHost(), board)).toEqual([card, note, title]);
    await expectConverged(view);
  });

  test("that someone changes later on is told of them, not only at the time", async () => {
    const view = await joined();
    view.begin();
    view.run(...setText(title, "Mine"));
    const other = await joined();
    other.doc.client.takeOver();
    await clock.pass(500);
    expect(reasons(view)).toEqual(["not-editing"]);
    expect(view.doc.overlap(first(view))).toMatchObject({ clashes: false, by: null });
    await agentWrites(title, "Agent");
    await clock.pass(500);
    expect(view.doc.overlap(first(view))).toMatchObject(AGENT_TOO);
  });

  test("typed key by key tells what is left in the end, not each value on the way", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => agentWrites(title, "Agent"),
      () => {
        for (const typed of ["P", "Pe", "Per", "Pers", "Perso", "Person"]) {
          view.run(...setText(title, typed));
        }
      },
    );
    expect(view.doc.overlap(first(view))?.changes).toEqual([
      { op: "update", path: ["nodes", title, "text"], value: "Person" },
    ]);
  });

  test("of what was deleted, then what it was in, brings both back", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => there().host.execute("deleteNodes", { nodeIds: [title] }, AGENT),
      () => view.run(...setText(title, "Mine")),
    );
    await there().host.execute("deleteNodes", { nodeIds: [card] }, AGENT);
    await clock.pass(500);
    await there().host.execute("deleteNodes", { nodeIds: [board] }, AGENT);
    await clock.pass(500);
    expect(view.doc.overlap(first(view))).toMatchObject({
      state: "differs",
      lost: { name: "Title", within: "B" },
    });
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    const now = await onHost();
    const [back] = getChildren(now, PAGE) as [string];
    const [hero] = getChildren(now, back) as [string];
    expect(textsIn(now, hero)).toEqual(["Mine"]);
    await expectConverged(view);
    view.undo();
    await clock.pass(1_000);
    expect(getChildren(await onHost(), PAGE)).toEqual([]);
  });

  test("whose words are the ID of a layer has nothing to do with that layer", async () => {
    const view = await joined();
    await overlapped(
      view,
      () => agentWrites(title, "Agent"),
      () => view.run(...setText(title, note)),
    );
    await there().host.execute("deleteNodes", { nodeIds: [note] }, AGENT);
    await clock.pass(500);
    expect(view.doc.overlap(first(view))).toMatchObject({ state: "differs", lost: null });
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(getChildren(await onHost(), board)).toEqual([card]);
  });

  test("beaten since by the person's own change blames nobody", async () => {
    const view = await joined();
    network.up = false;
    network.cut();
    await clock.pass(10);
    view.run(...setText(title, "One"));
    view.run(...setText(title, "Two"));
    await agentWrites(title, "Agent");
    network.up = true;
    await clock.pass(5_000);
    expect(reasons(view)).toEqual(["conflict", "conflict"]);
    expect(keep(view)).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(view.doc.overlap(first(view))).toMatchObject({ by: "self", clashes: true });
  });

  test.each([
    ["page", "deletePage", { pageId: PAGE }, []],
    [
      "token",
      "deleteToken",
      { name: "--ink" },
      [["setToken", { name: "--ink", type: "color", value: "#000000" }]],
    ],
    ["mode", "deleteMode", { name: "dark" }, [["addMode", { name: "dark" }]]],
  ] as const)(
    "that deletes a %s that is gone has nothing left to do",
    async (_, name, input, made) => {
      const view = await joined();
      for (const [before, given] of made) view.run(before, given);
      await clock.pass(500);
      view.begin();
      view.run(name, input);
      const other = await joined();
      other.doc.client.takeOver();
      await clock.pass(500);
      const n = first(view);
      expect(view.doc.overlap(n)).not.toMatchObject({ state: "landed" });
      await there().host.execute(name, input, AGENT);
      await clock.pass(500);
      expect(view.doc.overlap(n)).toMatchObject({ state: "landed" });
    },
  );

  test("that the design has already says so, and asked for again is not made twice", async () => {
    const view = await joined();
    // The page is told nothing of its own changes, then the host forgets who asked for them.
    network.meddle = (direction, text) =>
      direction === "toView" && /"(change|result)"/.test(text) ? [] : [{ text }];
    view.run("duplicateNodes", { nodeIds: [title] });
    view.run(...setLeft(card, 3));
    await clock.pass(500);
    await service.end();
    startHost();
    network.hub = hub;
    network.meddle = (_direction, text) => [{ text }];
    network.cut();
    await clock.pass(30_000);
    expect(reasons(view)).toEqual(["uncertain", "uncertain"]);
    for (const { n } of view.doc.client.drafts) {
      expect(view.doc.overlap(n)).toMatchObject({ state: "landed" });
      expect(keep(view, "mine", n)).toEqual({ ok: true });
    }
    await clock.pass(1_000);
    expect(view.doc.client.drafts).toEqual([]);
    expect(textsIn(await onHost(), card)).toEqual(["Title", "Title"]);
    await expectConverged(view);
  });
});

describe("ordinary commands", () => {
  test("close in time are one step, unless a gesture or someone else comes between", async () => {
    const view = await joined();
    view.run(...setLeft(card, 1));
    await clock.pass(100);
    view.run(...setLeft(card, 2));
    await clock.pass(1_000);
    view.undo();
    await clock.pass(1_000);
    expect(disk).toBe(DESIGN.text);

    view.run(...setLeft(card, 1));
    view.begin();
    view.run(...setLeft(card, 2));
    view.commit();
    view.run(...setLeft(card, 3));
    await clock.pass(1_000);
    view.undo();
    await clock.pass(1_000);
    expect(styleIn(onDisk(), card, "left")).toBe("2px");
    view.undo();
    await clock.pass(1_000);
    expect(styleIn(onDisk(), card, "left")).toBe("1px");

    view.run(...setLeft(card, 4));
    await clock.pass(80);
    await agentWrites(title, "Agent");
    view.run(...setLeft(card, 5));
    await clock.pass(1_000);
    view.undo();
    await clock.pass(1_000);
    expect(styleIn(onDisk(), card, "left")).toBe("4px");
    await expectConverged(view);
  });

  test("right after one that was not made are not one step with those before it", async () => {
    const view = await joined();
    view.run(...setText(note, "First"));
    await clock.pass(2_000);
    saving = async () => ({ ok: false, message: "The disk is full." });
    view.run(...setText(title, "Lost"));
    await clock.pass(100);
    saving = async () => ({ ok: true });
    view.run(...setLeft(card, 5));
    await clock.pass(2_000);
    expect(reasons(view)).toEqual(["save-failed"]);
    view.undo();
    await clock.pass(1_000);
    expect(styleIn(onDisk(), card, "left")).toBe(undefined);
    expect(textIn(onDisk(), note)).toBe("First");
    await expectConverged(view);
  });

  test("not made are kept in the order they were asked, with what was going on over them", async () => {
    const view = await joined();
    saving = async () => ({ ok: false, message: "The disk is full." });
    const { nodeId } = view.run("createNode", { parent: board, type: "Text", tag: "p", text: "" });
    view.begin();
    view.run(...setText(nodeId as string, "Typed"));
    await clock.pass(1_000);
    saving = async () => ({ ok: true });
    expect(view.doc.gesture).toBe(null);
    const drafts = view.doc.client.drafts.map(({ n }) => n);
    expect(drafts).toEqual(drafts.toSorted((a, b) => a - b));
    for (const n of drafts) expect(view.doc.again(n, { time: clock.now })).toEqual({ ok: true });
    await clock.pass(1_000);
    expect(textIn(onDisk(), nodeId as string)).toBe("Typed");
    await expectConverged(view);
  });

  test("undone past the first one, quicker than the answers, can all the same be redone", async () => {
    const view = await joined();
    view.run(...setText(note, "Mine"));
    await clock.pass(1_000);
    for (let i = 0; i < 3; i++) view.undo();
    view.doc.redo();
    view.doc.redo();
    await clock.pass(1_000);
    expect(view.refused.map(({ reason }) => reason)).toEqual([]);
    expect(textIn(onDisk(), note)).toBe("Mine");
    await expectConverged(view);
  });

  test("whose answer is lost are made once", async () => {
    const view = await joined();
    network.meddle = (direction, text) =>
      direction === "toView" && /"(change|result)"/.test(text) ? [] : [{ text }];
    view.run("createNode", { parent: board, type: "Text", tag: "p", text: "Once" });
    view.run(...setText(note, "After"));
    await clock.pass(200);
    expect(there().revision).toBe(2);
    network.meddle = (_direction, text) => [{ text }];
    network.cut();
    await clock.pass(2_000);
    expect(there().revision).toBe(2);
    expect(view.doc.client.drafts).toEqual([]);
    await expectConverged(view);
  });

  test("made with no link are sent with the next; over another opening, they are kept", async () => {
    const view = await joined();
    network.up = false;
    network.cut();
    await clock.pass(10);
    view.run(...setText(note, "Offline"));
    expect(textIn(view.doc.document, note)).toBe("Offline");
    await clock.pass(5_000);
    network.up = true;
    await clock.pass(15_000);
    expect(textIn(onDisk(), note)).toBe("Offline");
    await expectConverged(view);

    network.up = false;
    network.cut();
    await clock.pass(10);
    view.run(...setText(note, "Lost?"));
    view.begin();
    view.run(...setText(title, "Typing"));
    await load();
    network.up = true;
    await clock.pass(30_000);
    expect(reasons(view)).toEqual(["expired-generation", "expired-generation"]);
    expect(view.doc.gesture).toBe(null);
    await expectConverged(view);
    // In the order they were made, the person makes them again.
    for (const { n } of view.doc.client.drafts) {
      expect(view.doc.again(n, { time: clock.now })).toEqual({ ok: true });
    }
    await clock.pass(1_000);
    expect(textIn(onDisk(), note)).toBe("Lost?");
    expect(textIn(onDisk(), title)).toBe("Typing");
    await expectConverged(view);
  });

  test("a draft made on a thing another draft creates is made again after it, not before", async () => {
    const view = await joined();
    network.up = false;
    network.cut();
    await clock.pass(10);
    const { nodeId } = view.run("createNode", { parent: board, type: "Text", tag: "p", text: "" });
    view.run(...setText(nodeId as string, "Typed"));
    await load();
    network.up = true;
    await clock.pass(30_000);
    const [created, typed] = view.doc.client.drafts.map(({ n }) => n) as [number, number];
    expect(view.doc.again(typed, { time: clock.now })).toMatchObject({ ok: false });
    expect(view.doc.client.drafts).toHaveLength(2);
    for (const n of [created, typed]) {
      expect(view.doc.again(n, { time: clock.now })).toEqual({ ok: true });
    }
    await clock.pass(1_000);
    expect(textIn(onDisk(), nodeId as string)).toBe("Typed");
    await expectConverged(view);
  });
});

const who = (...of: View[]) => of.map(({ doc }) => doc.client.editor);

describe("one editor", () => {
  test("at a time: the first view, until another takes over, whose gesture then ends", async () => {
    const [a, b] = [await joined(), await joined()];
    expect(who(a, b)).toEqual(["self", "other"]);
    expect([a.doc.editable, b.doc.editable]).toEqual([true, false]);
    expect(b.doc.execute(...setText(note, "B"), { time: 0 }).ok).toBe(false);
    a.begin();
    a.run(...setText(note, "A"));
    await clock.pass(200);
    const agent = track(agentWrites(title, "Agent"));
    b.doc.client.takeOver();
    // Asked before it knows: refused, and kept as what it was in the middle of is.
    await clock.pass(80);
    expect(agent.value).toMatchObject({ ok: true });
    a.commit();
    a.run(...setLeft(card, 3));
    await clock.pass(500);
    expect(who(a, b)).toEqual(["other", "self"]);
    expect(reasons(a)).toEqual(["not-editing", "not-editing"]);
    await expectConverged(a);

    b.begin();
    b.run(...setText(note, "B"));
    a.doc.client.takeOver();
    await clock.pass(500);
    expect(b.stopped).toBe(1);
    expect(reasons(b)).toEqual(["not-editing"]);
    expect(who(a, b)).toEqual(["self", "other"]);
    expect(textIn(onDisk(), note)).toBe("Note");
    await expectConverged(b);
  });

  test("no longer changes anything by what it asked before, once another took over", async () => {
    const [a, b] = [await joined(), await joined()];
    let saved: (() => void) | null = null;
    saving = () => new Promise((resolve) => (saved = () => resolve({ ok: true })));
    const agent = track(agentWrites(title, "Agent"));
    await settled();
    a.run(...setText(note, "From a"));
    await clock.pass(200);
    b.doc.client.takeOver();
    await clock.pass(1_000);
    expect(who(a, b)).toEqual(["other", "self"]);
    saving = async () => ({ ok: true });
    saved!();
    await clock.pass(1_000);
    expect(agent.value).toMatchObject({ ok: true });
    expect(reasons(a)).toEqual(["not-editing"]);
    expect(textIn(onDisk(), note)).toBe("Note");
    await expectConverged(a);
  });

  test("whose link is cut is it still when it comes back, unless a new view came meanwhile", async () => {
    const [a, b] = [await joined(), await joined()];
    network.up = false;
    network.cut();
    await clock.pass(10);
    a.run(...setText(note, "Offline"));
    network.up = true;
    await clock.pass(20_000);
    expect(who(a, b)).toEqual(["self", "other"]);
    expect(textIn(onDisk(), note)).toBe("Offline");

    // As a page loaded again: the former view is gone, and the one that looks on does not step in.
    a.doc.client.close();
    await clock.pass(200);
    expect(who(b)).toEqual(["nobody"]);
    const again = await joined();
    expect(who(again, b)).toEqual(["self", "other"]);
    await expectConverged(again);
  });

  test("after a restart of the host is the one that was", async () => {
    const [a, b] = [await joined(), await joined()];
    await service.end();
    startHost();
    network.hub = hub;
    network.cut();
    await clock.pass(30_000);
    expect(who(a, b)).toEqual(["self", "other"]);
    a.run(...setText(note, "After"));
    await clock.pass(1_000);
    expect(textIn(onDisk(), note)).toBe("After");
    await expectConverged(b);
  });
});

test("whatever people, agents and the network do, everyone ends with the same document", async () => {
  const totals = { made: 0, drafts: 0, stopped: 0, steps: 0, again: 0, back: 0 };
  for (let seed = 1; seed <= 40; seed++) {
    let state = seed * 7919;
    const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
    const own = [open(), open()];
    // oxlint-disable-next-line no-await-in-loop -- one run after the other
    await clock.pass(2_000);
    network.meddle = (_direction, text) => {
      const roll = random();
      if (roll < 0.02) return [];
      const repeats = roll < 0.06 && !text.includes('"hello"');
      if (repeats) return [{ text }, { text, late: random() * 200 }];
      return [{ text, late: roll < 0.4 ? random() * 200 : 0 }];
    };
    saving = async () => (random() < 0.03 ? { ok: false, message: "Full" } : { ok: true });

    const nodesOf = (document: Document | null) =>
      Object.keys(document?.nodes ?? {}).filter((id) => id !== board);
    /** What a person or an agent may do to a document as they see it. */
    const work = (document: Document | null, by: string): readonly [string, unknown] => {
      const nodes = nodesOf(document);
      const node = nodes.length === 0 ? "none" : pick(nodes);
      const texts = nodes.filter((id) => document?.nodes[id]?.type === "Text");
      const roll = random();
      if (roll < 0.3 && texts.length > 0) return setText(pick(texts), `${by} ${random()}`);
      if (roll < 0.55) return setLeft(node, Math.floor(random() * 90));
      if (roll < 0.7) {
        const text = `${by} ${random()}`;
        return ["createNode", { parent: board, type: "Text", tag: "p", text }];
      }
      if (roll < 0.8) return ["duplicateNodes", { nodeIds: [node] }];
      if (roll < 0.92) return ["moveNodes", { nodeIds: [node], parent: board, index: 0 }];
      return ["deleteNodes", { nodeIds: [node] }];
    };
    /** Runs one as a person: what does not fit the document they see is refused there. */
    const act = (view: View) => {
      const [name, input] = work(view.doc.document, "P");
      const ran = view.doc.execute(name, input, { time: clock.now });
      if (!ran.ok) return;
      for (const patch of ran.patches) applyTo(view.canvas as Document, patch);
    };

    for (let step = 0; step < 120; step++) {
      const view = own.find(({ doc }) => doc.editable) ?? pick(own);
      const { doc } = view;
      const roll = random();
      if (doc.gesture !== null) {
        if (roll < 0.6) {
          act(view);
          doc.renewGesture(clock.now);
        } else if (roll < 0.75) view.commit();
        else if (roll < 0.82) view.cancel();
        else if (roll < 0.85) view.undo();
      } else if (doc.editable) {
        if (roll < 0.25) view.begin();
        else if (roll < 0.4) act(view);
        else if (roll < 0.5) {
          totals.steps++;
          if (random() < 0.7) doc.undo();
          else doc.redo();
        } else if (roll < 0.55 && doc.client.drafts.length > 0) {
          const { n } = pick(doc.client.drafts);
          // Looked at, nothing moves; whatever is chosen, it is one edit.
          const before = bytes(doc.document);
          const told = doc.overlap(n)!;
          expect(bytes(doc.document)).toBe(before);
          const how = told.both !== null && random() < 0.5 ? "both" : "mine";
          const asked = doc.client.pending;
          const made = doc.again(n, { time: clock.now }, how);
          expect(made.ok).toBe(told.state !== "refused");
          // While the file is read again, it is a draft again at once.
          if (doc.client.current) {
            expect(doc.client.pending - asked).toBe(told.state === "differs" ? 1 : 0);
          }
          if (told.lost !== null) totals.back++;
          if (made.ok) totals.again++;
          else doc.client.discard(n);
        }
      }
      const other = random();
      if (other < 0.2) {
        const host = there().host;
        const [name, input] = work(onDisk(), "A");
        void host.execute(name as "setText", input, AGENT);
      } else if (other < 0.23) void there().host.undoAuthor(AGENT);
      else if (other < 0.26) network.cut();
      else if (other < 0.28) pick(own).doc.client.takeOver();
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      else if (other < 0.285) await load().catch(() => undefined);
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      await clock.pass(random() * 150);
      for (const { doc: each, canvas } of own) expect(canvas).toEqual(each.document);
    }
    network.meddle = (_direction, text) => [{ text }];
    saving = async () => ({ ok: true });
    for (const view of own) if (view.doc.gesture !== null) view.commit();
    // oxlint-disable-next-line no-await-in-loop -- one run after the other
    await clock.pass(120_000);
    for (const view of own) {
      expect(view.doc.client.status.state).toBe("live");
      // oxlint-disable-next-line no-await-in-loop -- one run after the other
      await expectConverged(view);
      totals.drafts += view.doc.client.drafts.length;
      totals.stopped += view.stopped;
      view.doc.client.close();
    }
    totals.made += there().revision;
    // oxlint-disable-next-line no-await-in-loop -- one run after the other
    await clock.pass(1_000);
  }
  // It went through all of it, and most of what was made was taken.
  const { back, ...often } = totals;
  expect(back).toBeGreaterThan(0);
  for (const count of Object.values(often)) expect(count).toBeGreaterThan(10);
  expect(totals.made).toBeGreaterThan(totals.drafts * 2);
}, 60_000);
