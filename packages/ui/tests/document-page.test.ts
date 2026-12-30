// The page of a document open in the app (#268), on a clock the test moves: its bridge as the main
// process uses it, and a host in memory by the rules of the server at the other end of its links.
// The real ones are in `packages/desktop/smoke`.

import {
  type AgentRequest,
  type AgentsReport,
  type CommandName,
  createDocument,
  hostListPath,
  type MainMessage,
  type NodeId,
  parseRendererMessage,
  type PlaceConnection,
  type RendererMessage,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { startDocumentPage, SETTLE_MS } from "../src/document-page.ts";
import { BRIEF_OUTAGE_MS, QUIET_LINK_MS } from "../src/following.ts";
import { editor, manualTimers, page, settle } from "./helpers.ts";
import { createHost } from "./latency/host.ts";
import { createLink } from "./latency/link.ts";

const PATH = "/designs/card.opendesign";
const DELAY_MS = 10;

/** The page, with `open` false before the main process said which document it is about. */
async function opened({ open = true, state = true } = {}) {
  const { window, container } = page();
  const clock = manualTimers();
  const made = editor(createDocument());
  const { pageId } = made.execute("createPage", { name: "Home" }).output;
  const artboard = made.execute("createArtboard", { pageId, name: "A", width: 100, height: 100 })
    .output.nodeId as NodeId;
  const host = createHost({
    document: made.doc,
    sessionSuffix: "h",
    timers: clock.timers,
    now: () => 0,
  });
  if (state) host.tells({ path: PATH });
  const link = createLink({ delayMs: DELAY_MS, timers: clock.timers, host });
  /** What the server tells of the agents' work; none: it has no such list. */
  const work: { requests: AgentRequest[] | null } = { requests: null };
  const get: typeof link.transport.get = async (path) => {
    if (path !== hostListPath("work")) return link.transport.get(path);
    if (work.requests === null) return { status: 404, body: "" };
    const told = { document: "document", generation: 1, revision: host.revision };
    const rest = { requests: work.requests, checks: [], failures: [], reads: [] };
    return { status: 200, body: JSON.stringify([{ ...told, ...rest }]) };
  };
  const sent: RendererMessage[] = [];
  let hear: ((message: unknown) => void) | null = null;
  const deliver = (message: MainMessage) => hear?.(message);
  const sockets = new Map<number, ReturnType<typeof link.transport.open>>();
  const { following, renderer } = (() => {
    const started = startDocumentPage({
      bridge: {
        onMessage: (listener) => (hear = listener),
        send(message) {
          const parsed = parseRendererMessage(message);
          if (!parsed.ok) throw new Error(parsed.message);
          sent.push(parsed.value);
          const said = parsed.value;
          if (said.type === "link-open") {
            sockets.set(
              said.link,
              link.transport.open({
                opened: () => deliver({ type: "link-opened", link: said.link }),
                received: (text) => deliver({ type: "link-text", link: said.link, text }),
                closed: () => deliver({ type: "link-closed", link: said.link }),
              }),
            );
          } else if (said.type === "link-text") sockets.get(said.link)?.send(said.text);
          else if (said.type === "link-close") sockets.get(said.link)?.close();
        },
      },
      container,
      get,
      timers: clock.timers,
      now: () => 0,
      newSuffix: () => "view01",
      editor: { isMac: false, timers: clock.timers },
    });
    return { following: () => started.following!, renderer: started.renderer };
  })();
  /** Lets `ms` pass, with what the page and the host do of each message on its way. */
  async function pass(ms = 10 * DELAY_MS, step = DELAY_MS): Promise<void> {
    for (let gone = 0; gone < ms; gone += step) {
      clock.advance(step);
      // oxlint-disable-next-line no-await-in-loop -- what an answer starts comes before the next
      await settle();
    }
  }
  if (open) {
    deliver({ type: "document", path: PATH });
    deliver({ type: "in-front", is: true });
    await pass();
  }
  const shownIn = (selector: string) => {
    const element = container.querySelector<HTMLElement>(selector);
    return element === null || element.hidden ? null : element.textContent;
  };
  return {
    window,
    container,
    host,
    link,
    sent,
    deliver,
    pass,
    following,
    renderer,
    artboard,
    pageId: pageId as string,
    /** An agent's change, told as one of its requests: on `board`, or on none. */
    agentDoes(name: CommandName, input: unknown, board?: string | null) {
      const { result } = host.write({ kind: "agent", id: "claude" }, name, input);
      if (result?.ok !== true) throw new Error("The agent's change was refused.");
      if (board === undefined) return result.output as Record<string, string>;
      const { revision } = host;
      const request: AgentRequest = {
        agent: "claude",
        board,
        key: { kind: "change", revision },
        time: new Date(0).toISOString(),
        revision,
        changes: 1,
        undone: 0,
        nodeIds: board === null ? [] : [board],
        saved: "saved",
        calls: [],
      };
      work.requests = [request, ...(work.requests ?? [])];
      return result.output as Record<string, string>;
    },
    button: (words: string, within = ".od-away") =>
      [...container.querySelectorAll<HTMLButtonElement>(`${within} button`)].find(
        (one) => (one.getAttribute("aria-label") ?? one.textContent) === words,
      ),
    async press(words: string, within?: string) {
      this.button(words, within)!.click();
      await settle();
    },
    status: () => shownIn(".od-status"),
    notice: () => shownIn(".od-notice"),
    of: <T extends RendererMessage["type"]>(type: T) =>
      sent.filter((one): one is Extract<RendererMessage, { type: T }> => one.type === type),
    /** The person renames the artboard. */
    rename: (name: string) =>
      following().shared.execute("setNodeProps", { nodeIds: [artboard], name }, { time: 0 }),
    name: () => host.session.document.nodes[artboard]?.name,
    /** What the page answers to the main process, once `ms` has passed. */
    async settled(ms?: number) {
      deliver({ type: "settle", id: 7 });
      await pass(ms);
      return sent.findLast((one) => one.type === "settled");
    },
  };
}

describe("the page of a document in the app", () => {
  test("follows the design it is told, through the main process alone", async () => {
    const p = await opened({ open: false });
    expect(p.of("ready")).toHaveLength(1);
    expect(p.of("link-open")).toEqual([]);
    p.deliver({ type: "document", path: PATH });
    await p.pass();
    expect(p.of("link-open")).toHaveLength(1);
    expect(p.container.querySelector(`[data-od-id="${p.artboard}"]`)).not.toBeNull();
    expect(p.rename("Hero")).toMatchObject({ ok: true });
    await p.pass();
    expect(p.name()).toBe("Hero");
    p.host.write({ kind: "agent", id: "claude" }, "setNodeProps", {
      nodeIds: [p.artboard],
      name: "Theirs",
    });
    await p.pass();
    expect(p.following().shared.document?.nodes[p.artboard]?.name).toBe("Theirs");
  });

  test("tells its tab what is unsaved and who works on it, only when that changes", async () => {
    const p = await opened();
    const last = () => p.of("document-state").at(-1);
    expect(last()).toEqual({ type: "document-state", path: PATH, unsaved: false, agents: [] });
    p.rename("Hero");
    p.renderer.settle();
    await p.pass();
    p.host.tells({
      unsaved: true,
      working: [
        { agent: "claude", nodeIds: [p.artboard] },
        { agent: "claude", nodeIds: [] },
      ],
    });
    await p.pass();
    expect(last()).toEqual({
      type: "document-state",
      path: PATH,
      unsaved: true,
      agents: ["claude"],
    });
    const told = p.of("document-state").length;
    p.host.tells({ canUndo: true });
    await p.pass();
    expect(p.of("document-state")).toHaveLength(told);
  });

  test("a save that fails is said with the name of the file now, and taken back once one goes well", async () => {
    const p = await opened();
    p.host.tells({ path: "/designs/renamed.opendesign", saveError: "The disk is full." });
    await p.pass();
    expect(p.status()).toContain("Could not save renamed.opendesign: The disk is full.");
    p.host.tells({ saveError: null });
    await p.pass();
    expect(p.status()).toBeNull();
  });

  test("what the app says stays when the document is shown again: its server was started again", async () => {
    const p = await opened();
    const said = "agentdesign's server was started again: what was done before cannot be undone.";
    p.deliver({ type: "status", message: said });
    p.following().show();
    await p.pass();
    expect(p.status()).toBe(said);
  });

  test("told again, it goes on once the server lets the person in again, and not before", async () => {
    const p = await opened();
    p.deliver({ type: "document", path: PATH });
    await p.pass();
    expect(p.of("link-open")).toHaveLength(1);
    const text = JSON.stringify({ type: "refused", reason: "access-ended", message: "It ended." });
    p.deliver({ type: "link-text", link: 1, text });
    await p.pass(5000);
    expect(p.following().shared.client.status).toMatchObject({ reason: "access-ended" });
    expect(p.of("link-open")).toHaveLength(1);
    p.deliver({ type: "document", path: PATH });
    await p.pass();
    expect(p.of("link-open")).toHaveLength(2);
    expect(p.rename("Hero")).toMatchObject({ ok: true });
    await p.pass();
    expect(p.name()).toBe("Hero");
  });

  test("told again by a window whose server is back, it waits for its own next try no longer", async () => {
    const p = await opened();
    p.link.drop();
    await p.pass(900);
    p.link.restore();
    const tries = p.of("link-open").length;
    p.deliver({ type: "document", path: PATH });
    await p.pass(10 * DELAY_MS);
    expect(p.of("link-open")).toHaveLength(tries + 1);
    expect(p.following().shared.client.status.state).toBe("live");
  });
});

/** Types in the field labelled `label`, as a person does. */
function typeIn(p: Awaited<ReturnType<typeof opened>>, label: string, text: string) {
  const field = p.container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  field.value = text;
  field.dispatchEvent(new p.window.Event("input", { bubbles: true }) as unknown as Event);
  return field;
}

const HOST = "design.example.com";
const AWAY: PlaceConnection = {
  server: HOST,
  is: "away",
  away: {
    step: "network",
    since: "2026-12-29T14:32:00.000Z",
    message: `${HOST} does not answer (ECONNREFUSED).`,
    outage: true,
  },
  trying: false,
};
const THERE: PlaceConnection = { server: HOST, is: "there", away: null, trying: false };

/** A page of a design of a server elsewhere. */
async function elsewhere() {
  const p = await opened();
  const connection = async (told: PlaceConnection) => {
    p.deliver({ type: "connection", connection: told });
    await settle();
  };
  await connection(THERE);
  const text = () => p.container.querySelector(".od-connection-text")?.textContent ?? null;
  /** What is read aloud, each time it changes. */
  const heard: string[] = [];
  const region = p.container.querySelector('.od-connection-area [role="status"]')!;
  const listen = () => {
    const now = region.textContent ?? "";
    if (now !== (heard.at(-1) ?? "")) heard.push(now);
  };
  return {
    ...p,
    connection,
    text,
    heard,
    /** Seconds go by in larger steps: what is waited for there takes no exact time. */
    async pass(ms?: number) {
      await p.pass(ms, ms !== undefined && ms >= 1_000 ? 100 : undefined);
      listen();
    },
    buttons: () =>
      [...p.container.querySelectorAll(".od-connection button")].map((one) => one.textContent),
  };
}

describe("the connection of the design, on its canvas", () => {
  test("a brief interruption is not said, a longer one is, once, until the design is current", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS / 2);
    p.link.restore();
    await p.connection(THERE);
    await p.pass(BRIEF_OUTAGE_MS);
    expect([p.text(), p.heard]).toEqual([null, []]);

    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS + 100);
    expect(p.text()).toBe(
      `Reconnecting to ${HOST}…Go on: what you change here is sent once it is back.`,
    );
    expect(p.buttons()).toEqual(["Retry now", "Details"]);
    // It is tried again and again: nothing of that is read aloud.
    for (const trying of [true, false, true, false]) {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      await p.connection({ ...AWAY, trying });
      // oxlint-disable-next-line no-await-in-loop -- the same
      await p.pass(1_000);
    }
    expect(p.heard).toHaveLength(1);
    p.link.restore();
    await p.connection(THERE);
    await p.pass(12_000);
    expect(p.text()).toBeNull();
    expect(p.heard).toEqual([
      `Reconnecting to ${HOST}…. Go on: what you change here is sent once it is back.`,
      "Connected again: the design is up to date.",
    ]);
  });

  test("the app's own notice stays where it is meanwhile", async () => {
    const p = await elsewhere();
    p.deliver({ type: "notice", message: "Agents cannot connect." });
    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS + 100);
    expect(p.notice()).toBe("Agents cannot connect.");
    expect(p.status()).toBeNull();
    expect(p.text()).toContain("Reconnecting");
  });

  test("the server answers again: it is catching up until it has all, what the person did included", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS + 100);
    expect(p.rename("Hero")).toMatchObject({ ok: true });
    p.link.restore();
    await p.connection(THERE);
    const kinds = new Set<string | null>();
    const look = () =>
      kinds.add(p.container.querySelector(".od-connection")?.getAttribute("data-kind") ?? null);
    p.following().shared.client.retry();
    for (let i = 0; i < 20; i++) {
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      await p.pass(DELAY_MS);
      look();
      if (kinds.has(null)) break;
    }
    expect([...kinds]).toEqual(["reconnecting", "catching-up", null]);
    // Gone, the server has the change.
    expect(p.name()).toBe("Hero");
  });

  test("what is typed, the focus and the selection stay as it comes, is pressed and goes", async () => {
    const p = await elsewhere();
    const field = typeIn(p, "Project notes", "Half a sen");
    field.focus();
    const view = JSON.stringify(p.renderer.viewState());
    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS + 100);
    const isTyping = () => [
      field.isConnected,
      p.window.document.activeElement === (field as never),
    ];
    expect([field.value, ...isTyping()]).toEqual(["Half a sen", true, true]);
    // Nothing of the notice takes the focus by a press.
    const press = new p.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
    p.container.querySelector(".od-connection button")!.dispatchEvent(press as unknown as Event);
    expect(press.defaultPrevented).toBe(true);
    await p.press("Retry now", ".od-connection");
    p.link.restore();
    await p.connection(THERE);
    await p.pass(12_000);
    expect(p.text()).toBeNull();
    expect([field.value, ...isTyping()]).toEqual(["Half a sen", true, true]);
    expect(JSON.stringify(p.renderer.viewState())).toBe(view);
  });

  test("retry asks the main process and the design; the details are the main process's", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS + 100);
    const tries = p.of("link-open").length;
    await p.press("Retry now", ".od-connection");
    expect(p.of("reconnect")).toHaveLength(1);
    expect(p.of("link-open")).toHaveLength(tries + 1);
    await p.press("Details", ".od-connection");
    expect(p.of("connection-details")).toHaveLength(1);
  });

  test("a pause is said at once, as a pause; only the person ends it", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.connection({ ...AWAY, is: "paused" });
    await p.pass(100);
    expect(p.text()).toBe(
      `Reconnecting to ${HOST} is pausedGo on: what you change here is sent once you resume.`,
    );
    expect(p.buttons()).toEqual(["Resume", "Details"]);
    await p.press("Resume", ".od-connection");
    expect(p.of("reconnect")).toHaveLength(1);
  });

  test("what somebody has to repair is said at once, and never as a mere outage", async () => {
    const p = await elsewhere();
    p.link.drop();
    const { outage: _, ...away } = AWAY.away!;
    await p.connection({
      ...AWAY,
      away: { ...away, step: "server", message: "Update agentdesign to use this server." },
    });
    await p.pass(100);
    expect(p.text()).toBe(`${HOST} cannot be used nowUpdate agentdesign to use this server.`);
  });

  test("an access that ended is no outage: only the sign-in speaks", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.connection(AWAY);
    await p.pass(BRIEF_OUTAGE_MS + 100);
    await p.connection({ server: HOST, is: "asks", away: null, trying: false });
    await p.pass(BRIEF_OUTAGE_MS);
    expect(p.text()).toBeNull();
    // Nor is it said to be back.
    expect(p.heard.at(-1)).toBe("");
  });

  test("with its server there for all the rest, the design alone is waited for, with no details", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.pass(BRIEF_OUTAGE_MS + 100);
    // Settings would say that the server is connected, and have nothing to do about it.
    expect(p.text()).toContain("Reconnecting this design…");
    expect(p.buttons()).toEqual(["Retry now"]);
  });

  test("the server of this machine has no details: Settings list those elsewhere", async () => {
    const p = await elsewhere();
    p.link.drop();
    await p.connection({ ...AWAY, server: null });
    await p.pass(BRIEF_OUTAGE_MS + 100);
    expect(p.text()).toContain("Reconnecting…");
    expect(p.buttons()).toEqual(["Retry now"]);
  });
});

describe("before a page closes", () => {
  test("what was just done is on the server when it answers, and nothing more is changed", async () => {
    const p = await opened();
    p.rename("Hero");
    expect(p.name()).toBe("A");
    expect(await p.settled()).toEqual({ type: "settled", id: 7, lost: null, last: null });
    expect(p.name()).toBe("Hero");
    // Held: the keys do nothing until the main process says that the page stays.
    p.renderer.history("undo");
    await p.pass();
    expect(p.name()).toBe("Hero");
    p.deliver({ type: "release" });
    p.renderer.history("undo");
    await p.pass();
    expect(p.name()).toBe("A");
  });

  test("a server that does not answer is said, after a while", async () => {
    const p = await opened();
    p.link.drop();
    p.rename("Hero");
    expect(await p.settled()).toBeUndefined();
    await p.pass(SETTLE_MS);
    expect(p.of("settled")).toEqual([
      {
        type: "settled",
        id: 7,
        lost: "the server does not answer about your last changes",
        last: "view01 1",
      },
    ]);
    // Told again, the same; one more change, and it is about another.
    await p.settled(SETTLE_MS);
    expect(p.of("settled").at(-1)?.last).toBe("view01 1");
    p.deliver({ type: "release" });
    p.rename("Hero 2");
    await p.settled(SETTLE_MS);
    expect(p.of("settled").at(-1)).toEqual({
      type: "settled",
      id: 7,
      lost: "the server does not answer about your last changes",
      last: "view01 2",
    });
  }, 60_000);

  test("a pending desktop field survives takeover and is reported before close", async () => {
    const p = await opened();
    const field = p.container.querySelector<HTMLInputElement>('input[aria-label="Page name"]')!;
    field.focus();
    field.value = "Desktop pending";
    field.dispatchEvent(new p.window.Event("input", { bubbles: true }) as unknown as Event);
    const link = p.of("link-open")[0]!.link;
    p.deliver({ type: "link-text", link, text: JSON.stringify({ type: "editor", who: "other" }) });
    await settle();
    expect(p.container.querySelector(".od-sharing")?.textContent).toContain("Desktop pending");
    expect(p.of("document-state").at(-1)?.unsaved).toBe(true);
    expect((await p.settled())?.lost).toContain("field");
    expect(p.following().shared.client.drafts).toHaveLength(0);
  });

  test("notes someone replaced while they were written are reported before close, and kept", async () => {
    const p = await opened();
    const notes = () =>
      p.container.querySelector<HTMLTextAreaElement>('[aria-label="Project notes"]')!;
    notes().value = "Mine";
    notes().dispatchEvent(new p.window.Event("input", { bubbles: true }) as unknown as Event);
    p.host.write({ kind: "agent", id: "claude" }, "setNotes", { text: "Theirs" });
    await p.pass();
    expect(notes().value).toBe("Mine");
    expect((await p.settled())?.lost).toContain("the project notes changed while you wrote them");
    expect(p.host.session.document.meta.notes).toBe("Theirs");
    // Someone else edits it here: what was written is still the person's, about no page.
    const link = p.of("link-open")[0]!.link;
    p.deliver({ type: "link-text", link, text: JSON.stringify({ type: "editor", who: "other" }) });
    await settle();
    const kept = p.container.querySelector(".od-sharing")?.textContent;
    expect(kept).toContain("Unsaved project notes edit");
    expect(kept).toContain("Mine");
    expect(kept).not.toContain("Home");
    expect(notes().value).toBe("Theirs");
    expect(notes().readOnly).toBe(true);
  });

  test("notes sent as an agent's were on their way are refused, and kept to be made again", async () => {
    const p = await opened();
    p.host.write({ kind: "agent", id: "claude" }, "setNotes", { text: "Theirs" });
    p.following().shared.execute("setNotes", { text: "Mine" }, { time: 0 });
    expect((await p.settled())?.lost).toBe("the server did not take a change of yours");
    expect(p.host.session.document.meta.notes).toBe("Theirs");
    expect(p.container.querySelector(".od-sharing")?.textContent).toContain("Mine");
  });

  test.each([
    ["replaced meanwhile", "Mine", "Mine, and more"],
    ["too long", "a".repeat(8_001), "b".repeat(8_001)],
  ])(
    "notes %s and written again since the warning are news, unchanged they are not",
    async (why, first, then) => {
      const p = await opened();
      typeIn(p, "Project notes", first);
      if (why === "replaced meanwhile") {
        p.host.write({ kind: "agent", id: "claude" }, "setNotes", { text: "Theirs" });
        await p.pass();
      }
      const warned = await p.settled();
      expect(warned?.lost).toContain("project notes");
      p.deliver({ type: "release" });
      expect(await p.settled()).toEqual(warned!);
      p.deliver({ type: "release" });
      typeIn(p, "Project notes", then);
      const again = await p.settled();
      expect(again?.lost).toBe(warned!.lost);
      expect(again?.last).not.toBe(warned!.last);
    },
  );

  test("what is typed while a close waits for the server is not lost in silence", async () => {
    const p = await opened();
    const notes = typeIn(p, "Project notes", "First");
    p.deliver({ type: "settle", id: 7 });
    await settle();
    expect(notes.readOnly).toBe(true);
    // An input method may still end its word there.
    typeIn(p, "Project notes", "First, then more");
    typeIn(p, "Page name", "Late");
    await p.pass();
    const { lost } = p.of("settled").at(-1)!;
    expect(lost).toContain("project notes");
    expect(lost).toContain("Page name");
    expect(p.host.session.document.meta.notes).toBe("First");
    // Kept, and sent at the next close.
    p.deliver({ type: "release" });
    await settle();
    expect(notes.readOnly).toBe(false);
    expect((await p.settled())?.lost).toBeNull();
    expect(p.host.session.document.meta.notes).toBe("First, then more");
  });

  test("a change the server did not take is said", async () => {
    const p = await opened();
    // Deleted there while the person renames it here.
    p.host.write({ kind: "agent", id: "claude" }, "deleteNodes", { nodeIds: [p.artboard] });
    p.rename("Hero");
    expect(await p.settled()).toEqual({
      type: "settled",
      id: 7,
      lost: "the server did not take a change of yours",
      last: "view01 1",
    });
  });

  test("a page that has no document yet has nothing to lose", async () => {
    const p = await opened({ open: false });
    expect(await p.settled()).toEqual({ type: "settled", id: 7, lost: null, last: null });
  });
});

type Opened = Awaited<ReturnType<typeof opened>>;
/** What the server was told last of who looks at the design. */
const focused = (p: Opened) =>
  p
    .of("link-text")
    .map(({ text }) => JSON.parse(text) as { type: string; focused?: boolean | "hidden" })
    .findLast(({ type }) => type === "focus" || type === "hello")?.focused;
/** Chromium hides the page, or shows it again: its tab is behind, or the window is covered. */
function becomes(p: Opened, state: "hidden" | "visible"): void {
  const { document } = p.window;
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new p.window.Event("visibilitychange"));
}

describe("what the server is told of who looks at the design", () => {
  test("a window covered hides the design in front, and another tab takes its place", async () => {
    const p = await opened();
    expect(focused(p)).toBe(true);
    becomes(p, "hidden");
    expect(focused(p)).toBe("hidden");
    becomes(p, "visible");
    expect(focused(p)).toBe(true);
    p.deliver({ type: "in-front", is: false });
    becomes(p, "hidden");
    expect(focused(p)).toBe(false);
    // In front again while the window is covered: Chromium says nothing more.
    p.deliver({ type: "in-front", is: true });
    expect(focused(p)).toBe("hidden");
  });

  test("let in again, a design is looked at as it was before", async () => {
    const p = await opened();
    const letInAgain = async () => {
      const { link } = p.of("link-open").at(-1)!;
      const text = JSON.stringify({ type: "refused", reason: "access-ended", message: "Ended." });
      p.deliver({ type: "link-text", link, text });
      p.deliver({ type: "document", path: PATH });
      await p.pass();
      expect(p.of("link-open").at(-1)!.link).toBe(link + 1);
      return focused(p);
    };
    expect(await letInAgain()).toBe(true);
    becomes(p, "hidden");
    expect(await letInAgain()).toBe("hidden");
    p.deliver({ type: "in-front", is: false });
    expect(await letInAgain()).toBe(false);
  });

  test("a page behind is not looked at, though Chromium has it for visible as it loads", async () => {
    const p = await opened({ open: false });
    p.deliver({ type: "document", path: PATH });
    await p.pass();
    expect(focused(p)).toBe(false);
    p.window.dispatchEvent(new p.window.Event("focus"));
    expect(focused(p)).toBe(false);
  });

  test("back on the window, its design is the one looked at again", async () => {
    const p = await opened();
    const count = p.of("link-text").length;
    p.window.dispatchEvent(new p.window.Event("focus"));
    expect(p.of("link-text")).toHaveLength(count + 1);
    expect(focused(p)).toBe(true);
  });
});

/** The link is cut, the agent changes two boards of another page and resolves a comment, and it is back. */
async function backFromAway() {
  const p = await opened();
  p.agentDoes("createArtboard", {
    pageId: p.pageId,
    name: "Pay",
    width: 100,
    height: 100,
  });
  const { commentId } = p.agentDoes("addComment", { nodeId: p.artboard, text: "Wider?" });
  await p.pass();
  const notes = typeIn(p, "Project notes", "Half a sen");
  notes.focus();
  p.link.drop();
  await p.pass(QUIET_LINK_MS + 10 * DELAY_MS);
  const { pageId: far } = p.agentDoes("createPage", { name: "Far" }, null);
  const { nodeId: done } = p.agentDoes(
    "createArtboard",
    { pageId: far, name: "Done", width: 100, height: 100 },
    undefined,
  );
  p.agentDoes("setNodeProps", { nodeIds: [done], name: "Done 2" }, done);
  p.agentDoes("setNodeProps", { nodeIds: [p.artboard], name: "Cart" }, p.artboard);
  p.agentDoes("resolveComment", { commentId });
  const view = () =>
    JSON.stringify([p.renderer.viewState()?.page, p.renderer.viewState()?.selection]);
  return {
    ...p,
    notes,
    view,
    done: done!,
    far: far!,
    /** The link is back, without the wait for the next try. */
    async returns() {
      p.link.restore();
      p.deliver({ type: "document", path: PATH });
      await p.pass(200);
    },
  };
}
const card = (p: { container: HTMLElement }) =>
  p.container.querySelector(".od-away-card")?.textContent ?? null;
const said = (p: { container: HTMLElement }) =>
  p.container.querySelector('.od-canvas-message-area > [role="status"]')?.textContent;

describe("what agents did while the person was away", () => {
  const HTTP = { state: "on", url: "http://127.0.0.1:7431/mcp", remote: false } as const;
  const report: AgentsReport = {
    server: HTTP,
    bridge: "/b.mjs",
    client: "codex",
    agents: [],
    calls: [],
    work: [],
    setup: null,
  };

  test("is said once the design is as on the server, and moves nothing until it is asked for", async () => {
    const p = await backFromAway();
    const before = p.view();
    expect(card(p)).toBeNull();
    await p.returns();
    const text = "claude changed 2 boards and the pages, tokens or notes and resolved 1 comment.";
    expect(card(p)).toContain(text);
    expect(said(p)).toBe(text);
    expect(p.view()).toBe(before);
    expect(p.notes.isConnected).toBe(true);
    expect(p.container.ownerDocument.activeElement).toBe(p.notes);
    expect(p.notes.value).toBe("Half a sen");
    expect(p.of("run-action")).toEqual([]);
    // Dismissed, the text goes on being typed, and the summary does not come back.
    await p.press("Dismiss");
    expect(card(p)).toBeNull();
    expect(p.container.ownerDocument.activeElement).toBe(p.notes);
    p.link.drop();
    await p.pass(QUIET_LINK_MS);
    await p.returns();
    expect(card(p)).toBeNull();
  }, 60_000);

  test("is said whole when they are back before the last changes are", async () => {
    const p = await opened();
    p.deliver({ type: "in-front", is: false });
    const { pageId } = p.agentDoes("createPage", { name: "Behind" }, null);
    const { nodeId } = p.agentDoes("createArtboard", {
      pageId,
      name: "Behind",
      width: 100,
      height: 100,
    });
    p.agentDoes("setNodeProps", { nodeIds: [nodeId], name: "Behind 2" }, nodeId);
    // The server has them, and the page has heard of none.
    expect(p.following().shared.client.revision).toBe(0);
    p.deliver({ type: "in-front", is: true });
    await settle();
    expect(card(p)).toBeNull();
    await p.pass();
    expect(card(p)).toContain("claude changed 1 board and the pages, tokens or notes.");
  });

  test("is gone through in the Agents panel, one thing after the other, and back", async () => {
    const p = await backFromAway();
    await p.returns();
    p.renderer.settle();
    p.window.dispatchEvent(
      new p.window.KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true }),
    );
    p.container.querySelector<HTMLElement>(".od-canvas")?.focus();
    const before = p.view();
    await p.press("Review changes");
    expect(p.of("run-action")).toEqual([{ type: "run-action", action: "agents" }]);
    expect(card(p)).toBeNull();
    p.deliver({ type: "agents", report, focus: true });
    await settle();
    const section = () => p.container.querySelector(".od-away-section")?.textContent;
    expect(section()).toContain("1 of 4");
    expect(section()).toContain("Cart");
    expect(said(p)).toBe("1 of 4. Cart. Changed by claude");
    expect(p.container.ownerDocument.activeElement).toBe(p.button("Next")!);
    expect(p.renderer.viewState()).toMatchObject({ page: p.pageId, selection: [p.artboard] });
    await p.press("Next");
    expect(p.renderer.viewState()).toMatchObject({ page: p.far, selection: [p.done] });
    // They look around it, and the way back is still the view they had before the first.
    p.window.dispatchEvent(new p.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(p.renderer.viewState()?.selection).toEqual([]);
    await p.press("Next");
    expect(section()).toContain("Pages, tokens and notes");
    expect(section()).toContain("Not on the canvas");
    await p.press("Next");
    expect(section()).toContain("“Wider?”");
    expect(section()).toContain("Resolved by claude");
    await p.press("Previous");
    await p.press("Previous");
    expect(section()).toContain("2 of 4");
    await p.press("Back to my view");
    expect(p.view()).toBe(before);
    expect(section()).toContain("claude changed 2 boards");
    expect(said(p)).toBe("");
    await p.press("Dismiss");
    expect(section()).toBeUndefined();
  }, 60_000);

  test("keeps what is typed in a field of the panels as the review begins, or does not begin", async () => {
    const p = await backFromAway();
    const name = () => p.host.session.document.pages[p.pageId]?.name;
    await p.returns();
    // What is refused is in its field alone, which would go with the selection: the review waits.
    const before = p.view();
    const field = typeIn(p, "Page name", "Ty\u0007ped");
    field.focus();
    await p.press("Review changes");
    expect(p.view()).toBe(before);
    expect(card(p)).toContain("claude changed 2 boards");
    expect(p.of("run-action")).toEqual([]);
    expect(p.container.ownerDocument.activeElement).toBe(field);
    expect(field.value).toBe("Ty\u0007ped");
    expect(p.container.querySelector(".od-canvas-message")?.textContent).toContain(
      "in the Page name field was refused",
    );
    // The press leaves the keys in the field, so nothing else commits it.
    typeIn(p, "Page name", "Typed");
    await p.press("Review changes");
    await p.pass(200);
    expect(name()).toBe("Typed");
    expect(p.renderer.viewState()?.selection).toEqual([p.artboard]);
    expect(p.following().shared.client.drafts).toEqual([]);
  }, 60_000);

  test("leaves what the server did not take", async () => {
    const p = await backFromAway();
    p.rename("Mine");
    await p.returns();
    expect(p.following().shared.client.drafts).toHaveLength(1);
    await p.press("Dismiss");
    expect(p.following().shared.client.drafts).toHaveLength(1);
    expect(bar(p)).toContain("You and claude both changed “Cart”.");
    expect(choice(p)).toContain("nameYoursMineclaudeCart");
  }, 60_000);
});

const bar = (p: { container: HTMLElement }) =>
  p.container.querySelector(".od-sharing")?.textContent;
const choice = (p: { container: HTMLElement }) =>
  p.container.querySelector(".od-layer-card")?.textContent;

/** A title both changed: the person's is kept aside, the agent's is in the design. */
async function bothChanged(own: string, then?: (p: Awaited<ReturnType<typeof opened>>) => void) {
  const p = await opened();
  const { nodeId } = p.agentDoes("createNode", {
    parent: p.artboard,
    type: "Text",
    tag: "p",
    text: "Title",
  });
  await p.pass();
  p.agentDoes("setText", { nodeId, text: "Agent" });
  p.following().shared.execute("setText", { nodeId, text: own }, { time: 0 });
  then?.(p);
  await p.pass(200);
  const texts = () =>
    Object.values(p.host.session.document.nodes).flatMap((node) =>
      node.type === "Text" ? [node.text] : [],
    );
  return { ...p, title: nodeId!, texts };
}

describe("what the person and an agent both changed", () => {
  test("shows both at the layer, moving nothing, and keeps the one that is chosen", async () => {
    const p = await bothChanged("Mine");
    expect(p.texts()).toEqual(["Agent"]);
    expect(bar(p)).toContain("You and claude both changed “Agent”.");
    expect(choice(p)).toBe(
      "You and claude both changed “Agent”.YoursMineclaudeAgentKeep mineKeep the agent’sKeep both",
    );
    expect(p.renderer.viewState()?.selection).toEqual([]);
    // The bar leads there, with the keys on the choice.
    await p.press("Show both", ".od-sharing");
    expect(p.renderer.viewState()?.selection).toEqual([p.title]);
    expect(p.container.ownerDocument.activeElement?.textContent).toBe("Keep mine");
    await p.press("Keep mine", ".od-layer-card");
    await p.pass();
    expect(p.texts()).toEqual(["Mine"]);
    expect(choice(p)).toBe("");
    expect(bar(p)).toBe("");
    expect(p.container.ownerDocument.activeElement?.classList).toContain("od-canvas");
    p.renderer.history("undo");
    await p.pass();
    expect(p.texts()).toEqual(["Agent"]);
  });

  test("the agent’s is kept by writing nothing, and both by a copy", async () => {
    const theirs = await bothChanged("Mine");
    const { revision } = theirs.host;
    await theirs.press("Keep the agent’s", ".od-layer-card");
    await theirs.pass();
    expect(theirs.texts()).toEqual(["Agent"]);
    expect(theirs.host.revision).toBe(revision);
    expect(bar(theirs)).toBe("");

    const p = await bothChanged("Mine");
    await p.press("Keep both", ".od-layer-card");
    await p.pass();
    expect(p.texts()).toEqual(["Agent", "Mine"]);
  });

  test("follows the design as it goes on: what is shown is what is there now", async () => {
    const p = await bothChanged("Mine");
    p.agentDoes("setText", { nodeId: p.title, text: "Agent, later" });
    await p.pass();
    expect(choice(p)).toContain("YoursMineclaudeAgent, later");
    // The agent writes the same: there is nothing left to choose.
    p.agentDoes("setText", { nodeId: p.title, text: "Mine" });
    await p.pass();
    expect(choice(p)).toBe("");
    expect(bar(p)).toBe("");
    expect(p.following().shared.client.drafts).toEqual([]);
  });

  test("is not settled by what they are typing, which they may take back", async () => {
    const p = await bothChanged("Mine");
    const { shared } = p.following();
    p.link.drop();
    await p.pass(50);
    shared.beginGesture({ time: 0 });
    shared.execute("setText", { nodeId: p.title, text: "Mine" }, { time: 0 });
    p.link.restore();
    p.deliver({ type: "document", path: PATH });
    await p.pass(200);
    expect(shared.client.current).toBe(true);
    expect(shared.client.drafts).toHaveLength(1);
    shared.undo();
    await p.pass();
    p.agentDoes("setNodeProps", { nodeIds: [p.artboard], name: "Later" });
    await p.pass(200);
    expect(p.texts()).toEqual(["Agent"]);
    expect(shared.client.drafts).toHaveLength(1);
    expect(choice(p)).toContain("YoursMineclaudeAgent");
  });

  test("is settled once the server has what they made by themselves", async () => {
    const p = await bothChanged("Mine");
    const { shared } = p.following();
    shared.beginGesture({ time: 0 });
    shared.execute("setText", { nodeId: p.title, text: "Mine" }, { time: 0 });
    shared.commitGesture();
    await p.pass(200);
    expect(p.texts()).toEqual(["Mine"]);
    expect(shared.client.drafts).toEqual([]);
    expect(choice(p)).toBe("");
    expect(bar(p)).toBe("");
  });

  test("waits for a field that is refused, as a review does", async () => {
    const p = await bothChanged("Mine");
    const field = typeIn(p, "Page name", "");
    const { selection } = p.renderer.viewState()!;
    await p.press("Show both", ".od-sharing");
    expect(p.renderer.viewState()?.selection).toEqual(selection);
    expect(field.isConnected).toBe(true);
    expect(p.container.textContent).toContain("Correct this first");
    expect(choice(p)).toContain("YoursMine");
  });

  test("of a deleted layer can still be brought back once their access is had again", async () => {
    const p = await bothChanged("Mine", (at) =>
      at.agentDoes("deleteNodes", { nodeIds: [at.artboard] }),
    );
    const text = JSON.stringify({ type: "refused", reason: "access-ended", message: "It ended." });
    p.deliver({ type: "link-text", link: 1, text });
    await p.pass(100);
    p.deliver({ type: "document", path: PATH });
    await p.pass(300);
    expect(bar(p)).toContain("claude deleted “A”, with “Agent” in it, which you changed.");
    await p.press("Keep mine", ".od-sharing");
    await p.pass(100);
    expect(p.texts()).toEqual(["Mine"]);
  });

  test("of a layer the agent deleted, is chosen in the bar, and brought back", async () => {
    const p = await bothChanged("Mine", (at) =>
      at.agentDoes("deleteNodes", { nodeIds: [at.artboard] }),
    );
    expect(choice(p)).toBe("");
    expect(bar(p)).toContain("claude deleted “A”, with “Agent” in it, which you changed.");
    expect(bar(p)).toContain("YoursMineclaudeDeleted");
    expect(p.texts()).toEqual([]);
    await p.press("Keep mine", ".od-sharing");
    await p.pass();
    expect(p.texts()).toEqual(["Mine"]);
    expect(bar(p)).toBe("");
  });

  test("of a layer that is hidden, is chosen in the bar once it cannot be shown", async () => {
    const p = await bothChanged("Mine", (at) =>
      at.agentDoes("setNodeProps", { nodeIds: [at.artboard], hidden: true }),
    );
    expect(bar(p)).toContain("Show both");
    await p.press("Show both", ".od-sharing");
    expect(bar(p)).toContain("YoursMineclaudeAgent");
    await p.press("Keep the agent’s", ".od-sharing");
    expect(bar(p)).toBe("");
  });
});
