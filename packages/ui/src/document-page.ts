import {
  type BridgeApi,
  imagePath,
  type MainMessage,
  MAX_TAB_AGENTS,
  parseMainMessage,
  type PlaceConnection,
  projectName,
  type SharedClientOptions,
  type SyncClient,
  type SyncTransport,
  createSyncClient,
  type Timers,
} from "@opendesign/core";
import { signal } from "@preact/signals";
import { h, render } from "preact";
import { type Renderer, type RendererOptions, startRenderer } from "./app.ts";
import { readWork } from "./away-work.ts";
import { ConnectionNotice } from "./connection-notice.tsx";
import {
  copyText,
  type Following,
  followDocument,
  NOT_SHARED,
  randomSuffix,
  trouble,
} from "./following.ts";
import { createShownLinkNotice, linkNotice } from "./link-notice.ts";
import { SERVER_RESOURCES } from "./resources.ts";
import { type Sharing, SharingBar } from "./sharing.tsx";

/**
 * The page of a document open in the app (#268): the view of a design of the server the app
 * reaches, as a tab of a browser is one. The main process stands between the two: the page has no
 * network, only the socket and the reads that go through it, and it says which design the page is
 * about, when its tab is to close and what the menu asks.
 */
export type DocumentPageOptions = Pick<
  RendererOptions,
  "container" | "editor" | "fonts" | "onSelection"
> & {
  bridge: BridgeApi;
  /** Reads an address of the server, at the page's own origin by default. */
  get?: SyncTransport["get"];
  timers?: Timers;
  now?: () => number;
  /** Tells the IDs of what this view creates from any other's: drawn at random by default. */
  newSuffix?: () => string;
};

export type DocumentPage = {
  readonly renderer: Renderer;
  /** The document, once the main process said which. */
  readonly following: Following | null;
};

/** How long a page about to close waits for the server's word on what was just done in it. */
export const SETTLE_MS = 5_000;

export function startDocumentPage(options: DocumentPageOptions): DocumentPage {
  const { bridge, container } = options;
  const dom = container.ownerDocument;
  const view = dom.defaultView!;
  const now = options.now ?? (() => Date.now());
  const timers: Timers = options.timers ?? {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  const newSuffix = options.newSuffix ?? randomSuffix;
  /** Tells what is done in this page from what was in the one before it, in the same tab. */
  const pageName = newSuffix();
  const transport = bridgeTransport(bridge, options.get ?? pageGet);

  let following: Following | null = null;
  /** The renderer shows it: its text came. */
  let shown = false;
  /** The window shows this page, or would if it were in sight. */
  let inFront = false;
  /** Its file, where it is now. */
  let path = "";
  /** Who hears the main process beside this page. */
  let toRenderer: ((message: unknown) => void) | null = null;
  const tell = (message: MainMessage) => toRenderer?.(message);

  bridge.onMessage((raw) => {
    // Checked again by the renderer: only what is for this page is read here.
    const type = (raw as { type?: unknown } | null)?.type;
    if (typeof type !== "string" || !OWN.has(type)) {
      toRenderer?.(raw);
      return;
    }
    const parsed = parseMainMessage(raw);
    if (parsed.ok) handle(parsed.value);
  });

  function handle(message: MainMessage): void {
    switch (message.type) {
      case "document":
        if (following === null) follow(message.path);
        // Told again by a window whose server is there again, its person signed in: what the server let
        // go of goes on, and what waits for it waits no longer.
        else if (lostAccess(following)) following.renew();
        else if (following.shared.client.status.state === "connecting") {
          following.shared.client.retry();
        }
        return;
      case "link-opened":
      case "link-text":
      case "link-closed":
        transport.heard(message);
        return;
      case "settle":
        void settle(message.id);
        return;
      case "release":
        renderer.release();
        return;
      case "in-front":
        inFront = message.is;
        look();
        return;
      case "connection":
        ({ connection } = message);
        tellTrouble();
        return;
      default:
    }
  }

  function follow(at: string): void {
    path = at;
    following = followDocument({
      id: 1,
      path,
      connect: (of: SharedClientOptions): SyncClient =>
        createSyncClient({ ...of, transport, timers }),
      timers,
      now,
      newSuffix,
      renderer: () => renderer,
      shown: () => shown,
      readWork: () => readWork(transport.get),
      onShow() {
        if (following?.ready !== true) return;
        if (shown) following.leave();
        shown = true;
        following.show();
      },
      onTold: changed,
      onAnswered: changed,
      onState(state) {
        path = state.path;
        changed();
      },
    });
    look();
    changed();
  }

  /**
   * Tells who looks at the design. A window minimized or covered hides it, and it stays the one the person
   * had in front, for an agent asked about "this": not one behind another tab, or Home.
   */
  function look(): void {
    const focus = inFront && (dom.visibilityState === "hidden" ? "hidden" : true);
    following?.shared.client.focus(focus);
    following?.looked(focus === true);
  }
  view.addEventListener("focus", look);
  dom.addEventListener("visibilitychange", look);

  // --- What the page says -------------------------------------------------------------------------

  const sharing = signal<Sharing>(NOT_SHARED);
  /** The server of the design, as the main process has it. */
  let connection: PlaceConnection | null = null;
  const shownNotice = createShownLinkNotice();
  let troubleTold: string | null = null;
  let stateTold = "";
  /** Settles the page if what it waits for came. */
  const waiting = new Set<() => void>();

  function changed(): void {
    if (following === null) return;
    sharing.value = following.sharing;
    tellTrouble();
    tellState(following);
    for (const again of waiting) again();
  }

  function tellTrouble(): void {
    if (following !== null) {
      const next = linkNotice(following, projectName(path), connection);
      shownNotice.show(pageName, next, following.link.is === "there");
    }
    const said = following === null ? null : trouble(following, fileName(path));
    if (said === troubleTold) return;
    if (said !== null) tell({ type: "status", message: said });
    else if (troubleTold !== null) tell({ type: "status-gone", message: troubleTold });
    troubleTold = said;
  }

  /** What the tab shows of it. */
  function tellState({ shared, unsent }: Following): void {
    const { state } = shared.client;
    const agents = [...new Set(state?.working.map(({ agent }) => agent))];
    const message = {
      type: "document-state" as const,
      path,
      unsaved: state?.unsaved === true || unsent,
      agents: agents.slice(0, MAX_TAB_AGENTS),
    };
    const text = JSON.stringify(message);
    if (text === stateTold) return;
    stateTold = text;
    bridge.send(message);
  }

  // --- Before it closes ---------------------------------------------------------------------------

  /** Ends what the person is doing, and answers once the server has all of it, or will not. */
  async function settle(id: number): Promise<void> {
    const refused = renderer.hold();
    const before = new Set(renderer.pendingFields().map((field) => JSON.stringify(field)));
    await answered();
    const lost = [...refused];
    // Typed while the server answered: no hold has sent it.
    const pending = renderer.pendingFields();
    const late = pending.filter((field) => !before.has(JSON.stringify(field)));
    if (late.length > 0) {
      const labels = late.map(({ label }) => label).join(", ");
      lost.push(`what you just typed is not in the document yet (${labels})`);
    }
    if (following !== null) {
      const { shared } = following;
      if (following.sharing.fields.length > 0) lost.push("you have unsaved field edits");
      const drafts = shared.client.drafts.length;
      if (drafts > 0) {
        const what = drafts === 1 ? "a change" : `${drafts} changes`;
        lost.push(`the server did not take ${what} of yours`);
      } else if (shared.unanswered) lost.push("the server does not answer about your last changes");
    }
    const last = following?.shared.lastUnsent ?? null;
    const field = following?.sharing.fields.at(-1);
    const revision = pending.find((one) => one.revision !== undefined)?.revision;
    const typed = [
      ...(field === undefined ? [] : [`field ${field.id}`]),
      ...(revision === undefined ? [] : [`typed ${revision}`]),
    ];
    bridge.send({
      type: "settled",
      id,
      lost: lost.length === 0 ? null : lost.join("; "),
      last: last === null && typed.length === 0 ? null : [pageName, last ?? 0, ...typed].join(" "),
    });
  }

  const isAnswered = () => following === null || following.over || !following.shared.unanswered;
  function answered(): Promise<void> {
    if (isAnswered()) return Promise.resolve();
    return new Promise((resolve) => {
      const end = () => {
        waiting.delete(again);
        timers.clearTimeout(timer);
        resolve();
      };
      const again = () => {
        if (isAnswered()) end();
      };
      const timer = timers.setTimeout(end, SETTLE_MS);
      waiting.add(again);
    });
  }

  // Last: it says that it is ready as it starts, and what is answered needs all of the above.
  const renderer: Renderer = startRenderer({
    bridge: { ...bridge, onMessage: (listener) => (toRenderer = listener) },
    page: "document",
    container,
    timers,
    now,
    resources: {
      ...SERVER_RESOURCES,
      image(hash) {
        const scope = following?.shared.client.scope ?? null;
        return scope === null ? "" : imagePath(scope, hash);
      },
    },
    ...(options.editor === undefined ? {} : { editor: options.editor }),
    ...(options.fonts === undefined ? {} : { fonts: options.fonts }),
    onSelection(ids) {
      following?.shared.client.select(ids);
      options.onSelection?.(ids);
    },
    onEdited: changed,
  });
  const bar = dom.createElement("div");
  container.querySelector(".od-stage")?.before(bar);
  render(
    h(SharingBar, {
      sharing,
      actions: {
        edit: () => following?.actions.edit(),
        again: (n) => following?.actions.again(n),
        keep: (n, how) => following?.actions.keep(n, how),
        keepTheirs: (n) => following?.actions.keepTheirs(n),
        showOverlap: () => following?.actions.showOverlap(),
        discardField: (id) => following?.actions.discardField(id),
        discard: (ns) => following?.actions.discard(ns),
        copy: (text) => copyText(view, text),
      },
    }),
    bar,
  );
  const connectionArea = container.querySelector(".od-connection-area");
  if (connectionArea !== null) {
    render(
      h(ConnectionNotice, {
        shown: shownNotice,
        timers,
        retry() {
          // The main process reaches the server again, then the design its document.
          bridge.send({ type: "reconnect" });
          if (following?.over === false) following.shared.client.retry();
        },
        // Settings have the servers elsewhere, and no other.
        details: () => bridge.send({ type: "connection-details" }),
      }),
      connectionArea,
    );
  }
  return {
    renderer,
    get following() {
      return following;
    },
  };
}

/** The messages of the main process that this page answers, not the renderer it starts. */
const OWN: ReadonlySet<string> = new Set<MainMessage["type"]>([
  "document",
  "link-opened",
  "link-text",
  "link-closed",
  "settle",
  "release",
  "in-front",
  "connection",
]);

const lostAccess = ({ shared }: Following) => {
  const { status } = shared.client;
  return status.state === "failed" && status.reason === "access-ended";
};

const fileName = (path: string) => path.split(/[/\\]/).at(-1) ?? path;

type Link = Extract<MainMessage, { type: "link-opened" | "link-text" | "link-closed" }>;

/** The network of a page that has none: its sockets are the main process's. */
function bridgeTransport(
  bridge: BridgeApi,
  get: SyncTransport["get"],
): SyncTransport & { heard(message: Link): void } {
  const links = new Map<number, Parameters<SyncTransport["open"]>[0]>();
  let lastLink = 0;
  return {
    get,
    open(events) {
      const link = ++lastLink;
      links.set(link, events);
      bridge.send({ type: "link-open", link });
      return {
        send: (text) => bridge.send({ type: "link-text", link, text }),
        close() {
          if (links.delete(link)) bridge.send({ type: "link-close", link });
        },
        // It has left the page: what the main process keeps of it, on the same machine, is little.
        unsent: () => 0,
      };
    },
    heard(message) {
      const events = links.get(message.link);
      if (message.type === "link-opened") events?.opened();
      else if (message.type === "link-text") events?.received(message.text);
      else {
        links.delete(message.link);
        events?.closed();
      }
    },
  };
}

/** The main process passes on what is under the server's addresses, at the page's origin. */
async function pageGet(path: string): Promise<{ status: number; body: string }> {
  const response = await fetch(path);
  return { status: response.status, body: await response.text() };
}
