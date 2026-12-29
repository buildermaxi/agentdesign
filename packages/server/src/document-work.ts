import {
  type AgentRequest,
  artboardsOf,
  type Author,
  type Document,
  MAX_WORK_NODES,
  MAX_WORK_REQUESTS,
  type NodeId,
  type Patch,
  type RequestKey,
  type Session,
  type WorkSave,
} from "@opendesign/core";

/** What an agent's change was made for, and by which call: the same object for all of its changes. */
export type WorkTask = {
  forComment?: string | undefined;
  transactionId?: string | undefined;
  call?: object | undefined;
};

/** An accepted change of the document, which holds it by then. */
export type WorkChange = {
  revision: number;
  author: Author;
  patches: readonly Patch[];
  /** Of an agent's own work. An undo is none: it says of what it undid that it is undone. */
  task?: WorkTask | undefined;
};

/** A request as its document knows it: the calls that made it are the host's to add. */
export type LoggedRequest = Omit<AgentRequest, "calls"> & {
  /** All its changes there. */
  revisions: readonly number[];
};

/**
 * What agents changed in one opening of a document, by request and by board, and which boards were
 * touched since, by anyone. In memory, with the history: it ends with the opening.
 */
export type DocumentWorkLog = {
  changed(change: WorkChange): void;
  /** The one changed last first. */
  requests(): LoggedRequest[];
  /** The boards that hold `ids` now: a page, a comment or a node that is gone is on none. */
  boardsOf(ids: readonly string[]): NodeId[];
  /** Whether what board `id` shows may have changed after `revision`, or it is gone. */
  changedSince(id: NodeId, revision: number): boolean;
};

export type DocumentWorkDeps = {
  /** Whether the file holds change `revision`. */
  saveOf(revision: number): WorkSave;
  now?: () => number;
};

type Change = { revision: number; entry: number; undone: boolean };
type Request = {
  agent: string;
  board: NodeId | null;
  key: RequestKey;
  time: number;
  changes: Change[];
  nodes: Set<NodeId>;
};

export function createDocumentWork(
  session: Pick<Session, "document" | "lastEntry" | "entriesStanding">,
  { saveOf, now = Date.now }: DocumentWorkDeps,
): DocumentWorkLog {
  const doc = session.document;
  /** What each node is in, before the change told next: a node it deletes is no longer there. */
  const parents = new Map(Object.entries(doc.relations).map(([id, { parent }]) => [id, parent]));
  /** The last change of each board, and of what every board may show: the tokens. */
  const touched = new Map<NodeId, number>();
  let touchedAll = 0;
  /** The one changed last is the last. */
  const requests = new Map<string, Request>();
  /** The call that made the last change, and the first change it made. */
  let lastCall: { call: object; revision: number } | null = null;

  function keyOf({ forComment, transactionId, call }: WorkTask, revision: number): RequestKey {
    if (forComment !== undefined) return { kind: "comment", id: forComment };
    if (transactionId !== undefined) return { kind: "transaction", id: transactionId };
    if (call === undefined) return { kind: "change", revision };
    if (lastCall?.call !== call) lastCall = { call, revision };
    return { kind: "change", revision: lastCall.revision };
  }

  /** The boards `patches` changed, each with the nodes written there; `null` for what is on none. */
  function places(patches: readonly Patch[]): Map<NodeId | null, Set<NodeId>> {
    const found = new Map<NodeId | null, Set<NodeId>>();
    const at = (board: NodeId | null) => {
      const nodes = found.get(board) ?? new Set();
      found.set(board, nodes);
      return nodes;
    };
    const nodes = new Set<NodeId>();
    for (const { path } of patches) {
      const [root, id] = path;
      if ((root === "nodes" || root === "relations") && typeof id === "string") nodes.add(id);
      // A comment is no work on the design.
      else if (root !== "comments") at(null);
    }
    // Where each was, then where it is: one moved to another board changed both.
    for (const id of nodes) if (parents.has(id)) at(boardIn(parents, id));
    for (const id of nodes) {
      const parent = doc.relations[id]?.parent;
      if (parent === undefined) parents.delete(id);
      else parents.set(id, parent);
    }
    for (const id of nodes) if (parents.has(id)) at(boardIn(parents, id)).add(id);
    return found;
  }

  return {
    changed({ revision, author, patches, task }) {
      const where = places(patches);
      for (const board of where.keys()) if (board !== null) touched.set(board, revision);
      if (patches.some(({ path }) => path[0] === "tokens")) touchedAll = revision;

      if (task !== undefined && author.kind === "agent") {
        const key = keyOf(task, revision);
        const change = { revision, entry: session.lastEntry, undone: false };
        for (const [board, nodes] of where) {
          const id = JSON.stringify([author.id, board, key]);
          const request: Request = requests.get(id) ?? {
            agent: author.id,
            board,
            key,
            time: 0,
            changes: [],
            nodes: new Set(),
          };
          request.time = now();
          request.changes.push({ ...change });
          for (const node of nodes) request.nodes.add(node);
          requests.delete(id);
          requests.set(id, request);
          if (requests.size > MAX_WORK_REQUESTS) {
            requests.delete(requests.keys().next().value as string);
          }
        }
      }
      if (requests.size === 0) return;
      // At each change: what is undone leaves the history once something else is done.
      const standing = session.entriesStanding();
      for (const request of requests.values()) {
        for (const each of request.changes) {
          const stands = standing.get(each.entry);
          if (stands !== undefined) each.undone = !stands;
        }
      }
    },
    requests() {
      return [...requests.values()].toReversed().map(({ agent, board, key, time, ...made }) => {
        const revisions = made.changes.map(({ revision }) => revision);
        const revision = revisions.at(-1) as number;
        return {
          agent,
          board,
          key,
          time: new Date(time).toISOString(),
          revision,
          changes: revisions.length,
          undone: made.changes.filter(({ undone }) => undone).length,
          nodeIds: outermost(doc, board, made.nodes).slice(0, MAX_WORK_NODES),
          saved: saveOf(revision),
          revisions,
        };
      });
    },
    boardsOf: (ids) => artboardsOf(doc, ids),
    changedSince: (id, revision) =>
      !Object.hasOwn(doc.nodes, id) || Math.max(touchedAll, touched.get(id) ?? 0) > revision,
  };
}

/** The artboard node `id` is in, or is: the last one before a page. */
function boardIn(parents: ReadonlyMap<string, string>, id: NodeId): NodeId {
  let board = id;
  // Bounded: a valid document has no cycle.
  for (let steps = parents.size; steps > 0; steps--) {
    const parent = parents.get(board);
    if (parent === undefined || !parents.has(parent)) return board;
    board = parent;
  }
  return board;
}

/** Those of `nodes` still on `board`, without each one inside another of them. */
function outermost(doc: Document, board: NodeId | null, nodes: ReadonlySet<NodeId>): NodeId[] {
  return [...nodes].filter((id) => {
    if (!Object.hasOwn(doc.nodes, id)) return false;
    let at = id;
    for (;;) {
      const parent = doc.relations[at]?.parent;
      if (parent === undefined || !Object.hasOwn(doc.nodes, parent)) return at === board;
      if (nodes.has(parent)) return false;
      at = parent;
    }
  });
}
