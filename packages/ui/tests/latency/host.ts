import {
  AGENT_WAIT_MS,
  type Author,
  type CommandName,
  createSession,
  type Document,
  parseSyncClientMessage,
  RESERVATION_MS,
  runEdit,
  type Session,
  serializeDocument,
  type SyncChange,
  type SyncClientMessage,
  type SyncOperation,
  type SyncOutcome,
  type SyncOutcomeReason,
  type SyncServerMessage,
  SYNC_FEATURES,
  type SyncState,
  type Timers,
} from "@opendesign/core";

/** An agent's write: `result` is `null` while it waits for the human's gesture. */
export type AgentWrite = {
  result: { ok: true; output: unknown } | { ok: false; reason: string; message: string } | null;
};

/**
 * A host of one document for one view, in the page: it follows the rules of `packages/server`
 * (`document.ts`, `sync-hub.ts`), which this package may not import, at once and in memory. The
 * tests of the real one, with several views: `packages/server/tests/shared-editing.test.ts`.
 */
export type Host = {
  readonly session: Session;
  readonly revision: number;
  /** Whether a gesture of the view holds the agents' writes. */
  readonly reserved: boolean;
  /** What `get_selection` would answer: the view's selection, of the nodes the document has. */
  selection(): string[];
  /** An agent's command: at once, or once the gesture ends; `busy` when it lasts too long. */
  write(author: Author, name: CommandName, input: unknown): AgentWrite;
  /** Says what is beside the text, as a host that keeps files does. */
  tells(state: Partial<SyncState>): void;
  connect(send: (message: SyncServerMessage) => void): void;
  receive(message: unknown): void;
  disconnected(): void;
  /** The answer to a GET of the document. */
  snapshot(): string;
};

const HUMAN: Author = { kind: "human" };
const SCOPE = { environment: "host", document: "document", generation: 1 };
const VIEW = "view";

type Kept = SyncChange & { kind: SyncOperation["kind"] | null };
const isStep = (kind: Kept["kind"]) => kind === "undo" || kind === "redo";

const refused = (reason: SyncOutcomeReason, message: string): SyncOutcome => ({
  ok: false,
  reason,
  message,
});

export function createHost(options: {
  document: Document;
  /** The suffix of the IDs of agents' nodes. */
  sessionSuffix: string;
  timers: Timers;
  now: () => number;
}): Host {
  const { timers, now, sessionSuffix } = options;
  const session = createSession({ document: options.document, sessionSuffix });
  const changes: Kept[] = [];
  let send: ((message: SyncServerMessage) => void) | null = null;
  let reservation: { n: number; timer: unknown } | null = null;
  let selection: readonly string[] = [];
  let state: SyncState | null = null;
  const outcomes = new Map<number, SyncOutcome>();
  const waiting: { run: () => void; timer: unknown }[] = [];

  const tell = ({ revision, author, patches, n }: Kept) =>
    send?.({ type: "change", generation: 1, change: { revision, author, patches, n } });

  function publish(change: Omit<Kept, "revision">): number {
    const revision = changes.length + 1;
    const numbered = { revision, ...change };
    changes.push(numbered);
    tell(numbered);
    return revision;
  }

  function release(): void {
    if (reservation !== null) timers.clearTimeout(reservation.timer);
    reservation = null;
    for (const { run, timer } of waiting.splice(0)) {
      timers.clearTimeout(timer);
      run();
    }
  }

  type Asked = Extract<SyncClientMessage, { type: "operation" }>;
  function operate({ n, base, operation }: Asked): SyncOutcome {
    const { kind } = operation;
    const theirs = changes
      .slice(base)
      .filter((each) => each.n === null || each.n > n || (!isStep(kind) && isStep(each.kind)));
    const made = (patches: SyncChange["patches"]): SyncOutcome => {
      const revision =
        patches.length === 0 ? null : publish({ author: HUMAN, patches, n, kind: operation.kind });
      return { ok: true, revision, output: null };
    };
    if (operation.kind === "command" || operation.kind === "undo-comment") {
      throw new Error("The editor asks for no such thing here.");
    }
    if (operation.kind !== "edit") {
      const under = operation.over === null ? null : outcomes.get(operation.over);
      if (under === undefined || (under?.ok === false && !under.reason.startsWith("nothing-to-"))) {
        return refused("stale", "What was to be taken back was not made.");
      }
      if (theirs.length > 0) return refused("stale", "Someone else changed the document.");
      const result = session[operation.kind]();
      return result.ok ? made(result.patches) : result;
    }
    const meta = { author: HUMAN, time: now() };
    session.beginGesture(meta);
    const unseen = theirs.flatMap(({ patches }) => patches);
    const ran = runEdit(operation, unseen, (name, input, ids) =>
      session.execute(name, input, { ...meta, ids }),
    );
    if (!ran.ok) {
      session.cancelGesture();
      return ran as SyncOutcome;
    }
    const as = operation.entry === "gesture" ? undefined : operation.entry;
    return made([...session.commitGesture(as).committed]);
  }

  return {
    session,
    get revision() {
      return changes.length;
    },
    get reserved() {
      return reservation !== null;
    },
    selection: () => selection.filter((id) => Object.hasOwn(session.document.nodes, id)),
    write(author, name, input) {
      const write: AgentWrite = { result: null };
      const run = () => {
        const result = session.execute(name, input, { author, time: now() });
        write.result = result.ok
          ? { ok: true, output: result.output }
          : { ok: false, reason: result.reason, message: result.message };
        if (result.ok && result.patches.length > 0) {
          publish({ author, patches: result.patches, n: null, kind: null });
        }
      };
      if (reservation === null) {
        run();
        return write;
      }
      const entry = { run, timer: null as unknown };
      entry.timer = timers.setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        write.result = { ok: false, reason: "busy", message: "The user was in a gesture." };
      }, AGENT_WAIT_MS);
      waiting.push(entry);
      return write;
    },
    tells(told) {
      state = {
        path: "",
        canUndo: false,
        canRedo: false,
        unsaved: false,
        saveError: null,
        working: [],
        claims: [],
        comments: [],
        ...state,
        ...told,
      };
      send?.({ type: "state", generation: 1, state });
    },
    connect(to) {
      send = to;
    },
    receive(value) {
      const parsed = parseSyncClientMessage(value);
      if (!parsed.ok) throw new Error(parsed.message);
      const message = parsed.value;
      switch (message.type) {
        case "hello": {
          const { resume, features } = message;
          const from = resume?.view === VIEW ? resume.revision : null;
          send?.({
            type: "welcome",
            protocol: 2,
            features: SYNC_FEATURES.filter(
              (one) => features.includes(one) && (one !== "state" || state !== null),
            ),
            ...SCOPE,
            view: VIEW,
            path: message.document.path ?? "",
            revision: changes.length,
            resumed: from !== null,
          });
          send?.({ type: "editor", who: "self" });
          if (state !== null) send?.({ type: "state", generation: 1, state });
          if (from !== null) for (const change of changes.slice(from)) tell(change);
          return;
        }
        case "reserve":
          if (reservation !== null) timers.clearTimeout(reservation.timer);
          reservation = { n: message.n, timer: timers.setTimeout(release, RESERVATION_MS) };
          return;
        case "release":
          if (reservation?.n === message.n) release();
          return;
        case "operation": {
          const { n } = message;
          // One asked again gets the same answer, and is not made again.
          const outcome = outcomes.get(n) ?? operate(message);
          outcomes.set(n, outcome);
          send?.({ type: "result", n, outcome });
          if (reservation?.n === n) release();
          return;
        }
        case "selection":
          selection = message.nodeIds;
          return;
        default:
      }
    },
    disconnected() {
      send = null;
      // Nobody is left to end the gesture: the agents go on, and its commit is checked against them.
      release();
    },
    snapshot: () =>
      JSON.stringify({
        ...SCOPE,
        revision: changes.length,
        text: serializeDocument(session.document),
      }),
  };
}
