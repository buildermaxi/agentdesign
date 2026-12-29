import {
  isSyncFeature,
  MAX_SYNC_MESSAGE_LENGTH,
  type NodeId,
  parseSyncClientMessage,
  SCHEMA_VERSION,
  SYNC_BEAT_MS,
  SYNC_PROTOCOLS,
  type SyncClientMessage,
  type SyncEditor,
  type SyncFeature,
  type SyncOutcome,
  type SyncOutcomeFailure,
  type SyncOutcomeReason,
  type SyncRefusalReason,
  type SyncResource,
  type SyncServerMessage,
  type Timers,
} from "@opendesign/core";
import { sha256, UNREF_TIMERS } from "@opendesign/mcp";
import { randomUUID } from "node:crypto";
import type { DocumentChange, ServedDocument } from "./document.ts";
import type { DocumentService, DocumentView } from "./document-service.ts";
import type { Workspace } from "./workspace.ts";

/** How long a view that lost its link is known, with what it asked: past it, it is a new one. */
export const RESUME_MS = 10 * 60_000;
/** The most of them. The one left first is forgotten first. */
export const MAX_LEFT_VIEWS = 100;
/** The most answers kept for a view that asks again. */
export const MAX_RECEIPTS = 256;
/** How long a socket may stay without saying which document it is for. */
const HELLO_MS = 10_000;

/** One socket, as the hub writes to it. */
export type SyncChannel = {
  send(message: SyncServerMessage): void;
  /** Once what was sent has left. */
  close(): void;
  /**
   * The bytes that came so far, for a socket that knows: a link on which a long message is coming is
   * not a dead one.
   */
  received?(): number;
};
export type SyncConnection = {
  receive(text: string): void;
  /** The socket is gone. */
  closed(): void;
  /** The caller's access ended: says so, and ends the connection. */
  accessEnded(): void;
};

/** Who has a connection. */
export type SyncCaller = {
  /** No one else has it: a view and what it reads are only for the one who opened it. */
  id: string;
  /**
   * Whether it may read the document now, or also use `feature`. Asked again before each message
   * sent and each operation: an access may end while the socket is open.
   */
  may(feature?: SyncFeature): boolean;
};

/** Any program of this machine, for a host that serves no one else. */
export const LOCAL_CALLER: SyncCaller = { id: "local", may: () => true };

/**
 * The host's side of `sync-protocol.ts`: the views people have on the documents over a network,
 * what each asked, and what each is sent. It knows no socket: `sync-http.ts` has them.
 */
export type SyncHub = {
  connect(channel: SyncChannel, caller?: SyncCaller): SyncConnection;
  /** The document a resource is asked for, when the view that asks is on it now. */
  documentFor(
    resource: Pick<SyncResource, "document" | "generation" | "view">,
    caller?: SyncCaller,
  ):
    | { ok: true; document: ServedDocument }
    | { ok: false; reason: "unknown-view" | "expired-generation" };
  /** The host is stopping: what is asked from now on is refused, what runs is still answered. */
  stop(): void;
};

export type SyncHubOptions = {
  service: Pick<DocumentService, "environmentId" | "find" | "view">;
  /** Opens a view on a file, read first when it is not in memory. */
  viewFile: Workspace["view"];
  /** What a view is told its document is at. Defaults to its path. */
  pathOf?(document: ServedDocument): string;
  /** Why a save failed, as a view is told it: it may name this machine's files. As it is by default. */
  say?(message: string): string;
  /** What a view may be granted. */
  features: readonly SyncFeature[];
  /** Tests only. */
  timers?: Timers;
};

/** A view, for as long as it may come back. */
type Seat = {
  readonly id: string;
  /** The `SyncCaller` who has it. */
  readonly caller: string;
  /** What the others know it by. */
  readonly number: number;
  readonly documentId: string;
  /** The answers to what it asked, by number: `key` tells one operation from another. */
  readonly receipts: Map<number, { key: string; outcome: Promise<SyncOutcome>; done: boolean }>;
  /** The answers up to this number are not all kept. */
  forgotten: number;
  /** The order in which the person last looked at it, even while the link is down. */
  lastFocus: number;
  /** The link it has now. */
  joined: Joined | null;
  leaving: unknown;
};

type Joined = {
  view: DocumentView;
  features: readonly SyncFeature[];
  nodeIds: readonly NodeId[];
  send(message: SyncServerMessage): void;
  /** Ends the link. */
  drop(): void;
};

export function createSyncHub(options: SyncHubOptions): SyncHub {
  const { service, viewFile, timers = UNREF_TIMERS, pathOf = ({ path }) => path } = options;
  const { say = (message: string) => message } = options;
  /** By view ID: those with a link, and those that left, the first one first. */
  const seats = new Map<string, Seat>();
  /** The view that edits each document, by the document's ID: it may have lost its link. */
  const editors = new Map<string, Seat>();
  let numbered = 0;
  /** How many times presence was told. */
  let told = 0;
  let stopping = false;

  function previousSeat(
    documentId: string,
    caller: string,
    asked: string | undefined,
  ): Seat | undefined {
    const known = asked === undefined ? undefined : seats.get(asked);
    return known?.documentId === documentId && known.caller === caller ? known : undefined;
  }

  function seatFor(documentId: string, caller: string, asked: string | undefined): Seat {
    const known = previousSeat(documentId, caller, asked);
    if (known !== undefined) {
      // Its former link may not know yet that it is dead.
      known.joined?.drop();
      if (known.leaving !== null) timers.clearTimeout(known.leaving);
      known.leaving = null;
      return known;
    }
    const seat: Seat = {
      id: randomUUID(),
      caller,
      number: ++numbered,
      documentId,
      receipts: new Map(),
      forgotten: 0,
      lastFocus: 0,
      joined: null,
      leaving: null,
    };
    seats.set(seat.id, seat);
    return seat;
  }

  /** The view lost its link: it may come back. */
  function leave(seat: Seat): void {
    if (seat.joined !== null) seat.lastFocus = seat.joined.view.lastFocus;
    seat.joined = null;
    // Last of those that left.
    seats.delete(seat.id);
    seats.set(seat.id, seat);
    seat.leaving = timers.setTimeout(() => forget(seat), RESUME_MS);
    const left = [...seats.values()].filter(({ joined }) => joined === null);
    for (const each of left.slice(0, Math.max(0, left.length - MAX_LEFT_VIEWS))) forget(each);
  }

  function forget(seat: Seat): void {
    if (seat.leaving !== null) timers.clearTimeout(seat.leaving);
    seats.delete(seat.id);
    if (editors.get(seat.documentId) === seat) editors.delete(seat.documentId);
  }

  const writes = (seat: Seat) => seat.joined?.features.includes("write") === true;

  /** Who edits the document of `seat`, as it is told. */
  function editorFor(seat: Seat): SyncEditor {
    const editor = editors.get(seat.documentId);
    if (editor === seat) return "self";
    return editor === undefined || editor.joined === null ? "nobody" : "other";
  }

  /** Tells every view that may edit the document who does. */
  function tellEditor(documentId: string): void {
    // One told may turn out to be gone, and leave the map.
    const there = [...seats.values()].filter(
      (seat) => seat.documentId === documentId && writes(seat),
    );
    for (const seat of there) {
      seat.joined?.send({ type: "editor", who: editorFor(seat) });
    }
  }

  /**
   * `seat` edits its document from now on. What its former editor asks after this is refused, and a
   * gesture going on there holds nothing any more.
   */
  function takeOver(seat: Seat): void {
    const former = editors.get(seat.documentId);
    editors.set(seat.documentId, seat);
    if (former !== undefined && former !== seat) former.joined?.view.document?.release(former.id);
  }

  /**
   * Whether the view that joins edits its document: the one that did still does, and another that
   * wants to does when the editor has no link. A page that is loaded again is another view.
   */
  function mayBegin(seat: Seat, wanted: boolean): boolean {
    const editor = editors.get(seat.documentId);
    return wanted && writes(seat) && (editor === undefined || editor.joined === null);
  }

  /** Tells every view of the document who else has it, and what they selected. */
  function tellPresence(document: ServedDocument): void {
    const telling = ++told;
    const there = [...seats.values()].flatMap(({ id, number, documentId, joined }) =>
      joined !== null && documentId === document.documentId ? [{ id, number, joined }] : [],
    );
    for (const { id, joined } of there) {
      if (!joined.features.includes("presence")) continue;
      // One of them turned out to be gone, and the others were told so: this is no longer true.
      if (told !== telling) return;
      joined.send({
        type: "presence",
        generation: document.generation,
        views: there.map((other) => ({
          view: other.number,
          self: other.id === id,
          focused: other.joined.view.focused === true,
          nodeIds: [...other.joined.nodeIds],
        })),
      });
    }
  }

  /** Runs operation `n` of the view, unless it did already. `text`: the message, to compare them. */
  function outcomeOf(
    seat: Seat,
    { view, features }: Joined,
    caller: SyncCaller,
    message: Extract<SyncClientMessage, { type: "operation" }>,
    text: string,
  ): Promise<SyncOutcome> {
    const { n, base, generation, operation } = message;
    const key = sha256(Buffer.from(text));
    const receipt = seat.receipts.get(n);
    if (receipt !== undefined) {
      if (receipt.key === key) return receipt.outcome;
      return refused("operation-reused", `Operation ${n} of this view was another one.`);
    }
    if (n <= seat.forgotten) {
      return refused(
        "uncertain",
        `The answer to operation ${n} is no longer kept: it may have been made.`,
      );
    }
    const run = (): Promise<SyncOutcome> => {
      if (stopping) return refused("unavailable", "The server is stopping: nothing was done.");
      if (!features.includes("write") || !caller.may("write")) {
        return refused("not-allowed", "This view only follows the document.");
      }
      if (operation.kind === "undo-comment" && !features.includes("state")) {
        return refused("not-allowed", "This view is not told what was done for a comment.");
      }
      const { document } = view;
      if (document?.generation !== generation) {
        return refused("expired-generation", "The file was read again since this was asked.");
      }
      // Asked now, and again when its turn comes: what is queued before it may take long.
      const refusal = (): SyncOutcomeFailure | null => {
        if (!caller.may("write")) return failure("not-allowed", "Your access to it ended.");
        if (editors.get(seat.documentId) === seat) return null;
        return failure("not-editing", "Another view edits this document: nothing was changed.");
      };
      const refusedNow = refusal();
      if (refusedNow !== null) return Promise.resolve(refusedNow);
      const asked = { view: seat.id, n, base, operation, refusal };
      if (operation.kind === "command" || operation.kind === "edit" || operation.over === null) {
        return document.operate(asked);
      }
      // In the queue of the document, it has its answer by the time this one's turn comes.
      const under = seat.receipts.get(operation.over);
      const stands = async () => {
        const outcome = await under?.outcome;
        // With nothing to take back, it changed nothing, as the person sees.
        return outcome?.ok === true || (outcome !== undefined && isAtEnd(outcome));
      };
      return document.operate({ ...asked, stands });
    };
    const made = {
      key,
      outcome: run().catch((error: unknown) => {
        console.error("A view's operation failed:", error);
        return refused("uncertain", "The server failed while it ran this: it may have been made.");
      }),
      done: false,
    };
    seat.receipts.set(n, made);
    void made.outcome.then(() => {
      made.done = true;
      for (const [old, { done }] of seat.receipts) {
        if (seat.receipts.size <= MAX_RECEIPTS) break;
        if (!done) continue;
        seat.receipts.delete(old);
        seat.forgotten = Math.max(seat.forgotten, old);
      }
    });
    return made.outcome;
  }

  function connect(channel: SyncChannel, caller: SyncCaller = LOCAL_CALLER): SyncConnection {
    /** `new`: nothing said. `joining`: `hello` came, and has no answer. */
    let state: "new" | "joining" | "joined" | "over" = "new";
    let seat: Seat | null = null;
    let joined: Joined | null = null;
    /** The opening followed, and how to stop. */
    let followed: { document: ServedDocument; stop(): void } | null = null;
    /** The last change sent. */
    let sent = 0;
    /** The state sent last, as text, and what waits to send the next. */
    let stateSent = "";
    let stateTimer: unknown = null;
    /** Something came since the last `beat`. */
    let heard = true;
    let bytes = 0;
    /** The operations not answered. */
    let running = 0;
    let closing = false;
    let timer = timers.setTimeout(() => over(), HELLO_MS);

    function send(message: SyncServerMessage): void {
      if (state === "over") return;
      if (caller.may()) channel.send(message);
      else accessEnded();
    }

    function accessEnded(): void {
      if (state === "over") return;
      channel.send({
        type: "refused",
        reason: "access-ended",
        message: "Your access to this project ended.",
      });
      over();
    }

    /** Ends the connection, whoever asks. */
    function over(last?: SyncServerMessage): void {
      if (state === "over") return;
      if (last !== undefined) send(last);
      // Said already, and all ended: the access was over.
      if (gone()) return;
      state = "over";
      timers.clearTimeout(timer);
      if (stateTimer !== null) timers.clearTimeout(stateTimer);
      followed?.stop();
      const document = joined?.view.document ?? null;
      joined?.view.close();
      if (seat !== null) {
        // It says so again if it comes back with its gesture.
        document?.release(seat.id);
        leave(seat);
      }
      channel.close();
      if (document !== null) {
        tellPresence(document);
      }
      if (seat !== null && editors.get(seat.documentId) === seat) tellEditor(seat.documentId);
    }

    const refuse = (reason: SyncRefusalReason, message: string) =>
      over({ type: "refused", reason, message });
    const gone = () => state === "over";

    function beat(): void {
      const received = channel.received?.() ?? 0;
      if (!heard && received === bytes) return over();
      bytes = received;
      heard = false;
      if (followed !== null) {
        send({ type: "beat", generation: followed.document.generation, revision: sent });
      }
      timer = timers.setTimeout(beat, SYNC_BEAT_MS);
    }

    async function join(hello: Extract<SyncClientMessage, { type: "hello" }>): Promise<void> {
      const protocol = SYNC_PROTOCOLS.find((one) => hello.protocols.includes(one));
      if (protocol === undefined) {
        return refuse(
          "unsupported-protocol",
          `This server speaks version ${SYNC_PROTOCOLS.join(", ")} of the protocol, and this view ` +
            `${hello.protocols.join(", ")}: ${older(Math.max(...hello.protocols) < Math.max(...SYNC_PROTOCOLS))}`,
        );
      }
      if (hello.schema !== SCHEMA_VERSION) {
        return refuse(
          "unsupported-schema",
          `This server's documents are of format ${SCHEMA_VERSION}, and this view reads ${hello.schema}: ` +
            older(hello.schema < SCHEMA_VERSION),
        );
      }
      if (stopping) return refuse("unavailable", "The server is stopping.");
      const view = await open(hello);
      if (view === null) return;
      if (gone()) return view.close();
      const { document } = view;
      if (document === null) return refuse("unknown-document", "The document was just closed.");
      const here = hello.environment === service.environmentId;
      const { resume } = hello;
      const sitting = seatFor(document.documentId, caller.id, here ? resume?.view : undefined);
      const features = hello.features
        .filter(isSyncFeature)
        .filter((feature) => options.features.includes(feature) && caller.may(feature));
      const joining: Joined = {
        view,
        features: [...new Set(features)],
        nodeIds: [],
        send,
        drop: () => over(),
      };
      seat = sitting;
      joined = joining;
      sitting.joined = joining;
      // Before `welcome`: what the view asks for right after it is judged by this.
      if (mayBegin(sitting, hello.editing)) takeOver(sitting);
      // It lost the right to write while it was away.
      else if (editors.get(sitting.documentId) === sitting && !writes(sitting)) {
        editors.delete(sitting.documentId);
      }
      const known = resume !== null && resume.view === sitting.id ? resume : null;
      await follow(
        (current) =>
          known?.generation === current.generation && known.revision !== null
            ? known.revision
            : undefined,
        (current, revision, resumed) => ({
          type: "welcome",
          protocol,
          features: joining.features as SyncFeature[],
          environment: current.environmentId,
          document: current.documentId,
          generation: current.generation,
          view: sitting.id,
          path: pathOf(current),
          revision,
          resumed,
        }),
      );
      if (gone() || !writes(sitting)) return;
      if (editors.get(sitting.documentId) === sitting) tellEditor(sitting.documentId);
      else send({ type: "editor", who: editorFor(sitting) });
    }

    /** The view `hello` asks for, or `null` once it was refused. */
    async function open(
      hello: Extract<SyncClientMessage, { type: "hello" }>,
    ): Promise<DocumentView | null> {
      const { id, path } = hello.document;
      const focus = { focus: hello.focused };
      // An ID says nothing here when it is of another run of the server.
      const here = hello.environment === null || hello.environment === service.environmentId;
      const found = here && id !== null ? service.find(id) : undefined;
      if (found !== undefined) {
        // The socket that comes back first need not be the view looked at last.
        const previous =
          hello.environment === service.environmentId
            ? previousSeat(found.documentId, caller.id, hello.resume?.view)
            : undefined;
        const lastFocus = previous?.joined?.view.lastFocus ?? previous?.lastFocus ?? 0;
        return service.view(found, { ...focus, lastFocus });
      }
      if (path === null) {
        refuse("unknown-document", "This server has no such document open.");
        return null;
      }
      const opened = await viewFile(path, focus);
      if (opened.ok) return opened.view;
      if (stopping) refuse("unavailable", "The server is stopping.");
      else refuse("cannot-open", opened.message);
      return null;
    }

    /**
     * Follows the document the view shows, says so (`first`), then sends every change after what it
     * said, in order. Again at each new opening of its file.
     */
    async function follow(
      after: (document: ServedDocument) => number | undefined,
      first: (document: ServedDocument, revision: number, resumed: boolean) => SyncServerMessage,
    ): Promise<void> {
      const document = joined?.view.document ?? null;
      if (document === null) return closed();
      /** Those made before the first message left. */
      let held: DocumentChange[] | null = [];
      let ended = false;
      const start = await document.follow(
        {
          changed(change) {
            if (held === null) sendChange(document, change);
            else held.push(change);
          },
          stateChanged() {
            // One for a burst: a change, its save and its marks come together.
            if (held === null) stateTimer ??= timers.setTimeout(sendState, 0);
          },
          ended() {
            ended = true;
            if (held === null) moveOn();
          },
        },
        after(document),
      );
      if (gone()) return start?.stop();
      if (start === null) return joined?.view.document === document ? closed() : moveOn();
      followed = { document, stop: start.stop };
      const resumed = start.missed !== null;
      sent = start.revision - (start.missed?.length ?? 0);
      send(first(document, start.revision, resumed));
      for (const change of [...(start.missed ?? []), ...held]) sendChange(document, change);
      held = null;
      stateSent = "";
      sendState();
      if (gone()) return;
      if (state === "joining") {
        state = "joined";
        timer = timers.setTimeout(beat, SYNC_BEAT_MS);
      }
      tellPresence(document);
      if (ended) moveOn();
    }

    function sendChange(document: ServedDocument, change: DocumentChange): void {
      const { revision, author, patches, by } = change;
      sent = revision;
      send({
        type: "change",
        generation: document.generation,
        change: {
          revision,
          author,
          patches: [...patches],
          n: by?.view === seat?.id ? by!.n : null,
        },
      });
    }

    /** Sends what the document's state is now, when it is not what was sent. */
    function sendState(): void {
      if (stateTimer !== null) timers.clearTimeout(stateTimer);
      stateTimer = null;
      if (followed === null || joined?.features.includes("state") !== true) return;
      const { document } = followed;
      const known = document.state();
      const saveError = known.saveError === null ? null : say(known.saveError);
      const now = { ...known, saveError, path: pathOf(document) };
      const text = JSON.stringify(now);
      if (text === stateSent) return;
      stateSent = text;
      send({ type: "state", generation: document.generation, state: now });
    }

    /** The opening followed ended: the next one of the same document, if any, is followed. */
    function moveOn(): void {
      // The documents close because the server stops: a view that comes back finds them.
      if (gone() || stopping) return;
      followed = null;
      if (state === "joining") return over();
      void follow(
        () => undefined,
        ({ generation }, revision) => ({ type: "reopened", generation, revision }),
      );
    }

    /** The document was closed for everyone: said once what was asked before is answered. */
    function closed(): void {
      if (stopping) return refuse("unavailable", "The server is stopping.");
      closing = true;
      if (running > 0) return;
      const left = seat;
      over({ type: "closed" });
      if (left !== null) forget(left);
    }

    function handle(message: SyncClientMessage, text: string): void {
      if (message.type === "hello") {
        if (state !== "new") return refuse("invalid-message", "`hello` comes once, first.");
        state = "joining";
        timers.clearTimeout(timer);
        join(message).catch((error: unknown) => {
          console.error("A view could not join:", error);
          refuse("unavailable", "The server failed to open the document.");
        });
        return;
      }
      if (seat === null || joined === null || state !== "joined") {
        return refuse("invalid-message", "Nothing can be asked before `welcome`.");
      }
      switch (message.type) {
        case "beat":
          return;
        case "operation": {
          running++;
          void outcomeOf(seat, joined, caller, message, text).then((outcome) => {
            running--;
            // What it did to the history is known before its answer.
            if (stateTimer !== null) sendState();
            send({ type: "result", n: message.n, outcome });
            if (closing) closed();
          });
          return;
        }
        case "reserve":
        case "release": {
          const { document } = joined.view;
          // Of another opening, or of a view that no longer edits: nothing to hold.
          if (message.generation !== document?.generation) return;
          if (editors.get(seat.documentId) !== seat) return;
          if (message.type === "release") document.release(seat.id, message.n);
          else if (caller.may("write")) document.reserve(seat.id, message.n);
          return;
        }
        case "take-over": {
          // Not a reason to end the link: its right to write may have ended a moment ago.
          if (!writes(seat) || !caller.may("write")) return;
          takeOver(seat);
          tellEditor(seat.documentId);
          return;
        }
        case "selection":
        case "focus": {
          if (!joined.features.includes("presence")) {
            return refuse("invalid-message", "This view was not granted `presence`.");
          }
          const { document } = joined.view;
          if (message.type === "focus") {
            if (message.focused === "hidden" && !joined.features.includes("visibility")) {
              return refuse("invalid-message", "This view was not granted `visibility`.");
            }
            joined.view.focus(message.focused);
          } else {
            // Of another opening: the view selects again in the one it is about to show.
            if (message.generation !== document?.generation) return;
            joined.nodeIds = message.nodeIds;
            joined.view.select(message.nodeIds);
          }
          if (document !== null) tellPresence(document);
          return;
        }
      }
    }

    return {
      receive(text) {
        if (gone()) return;
        if (!caller.may()) return accessEnded();
        heard = true;
        if (text.length > MAX_SYNC_MESSAGE_LENGTH) {
          return refuse(
            "invalid-message",
            `A message is at most ${MAX_SYNC_MESSAGE_LENGTH} characters.`,
          );
        }
        const message = parseSyncClientMessage(readJson(text));
        if (message.ok) handle(message.value, text);
        else refuse("invalid-message", message.message);
      },
      closed: () => over(),
      accessEnded,
    };
  }

  return {
    connect,
    documentFor({ document: documentId, generation, view }, caller = LOCAL_CALLER) {
      const seat = seats.get(view);
      const document = seat?.caller === caller.id ? (seat.joined?.view.document ?? null) : null;
      if (document === null || document.documentId !== documentId) {
        return { ok: false, reason: "unknown-view" };
      }
      if (document.generation !== generation) return { ok: false, reason: "expired-generation" };
      return { ok: true, document };
    },
    stop() {
      stopping = true;
    },
  };
}

/** What to update when a view and this server cannot work together. */
const older = (viewIsOlder: boolean) =>
  viewIsOlder
    ? "the view is the older of the two: reload the page, or update the app."
    : "the server is the older of the two: update it.";

/** A step in the history that had nowhere to go. */
const isAtEnd = (outcome: SyncOutcomeFailure) =>
  outcome.reason === "nothing-to-undo" || outcome.reason === "nothing-to-redo";

const failure = (reason: SyncOutcomeReason, message: string): SyncOutcomeFailure => ({
  ok: false,
  reason,
  message,
});
const refused = async (reason: SyncOutcomeReason, message: string): Promise<SyncOutcome> =>
  failure(reason, message);

function readJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
