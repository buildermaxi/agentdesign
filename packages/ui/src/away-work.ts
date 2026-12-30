import {
  type AgentWork,
  type CommentId,
  diffDocuments,
  type Document,
  hostListPath,
  isEmptyDiff,
  MAX_WORK_DOCUMENTS,
  MAX_WORK_NODES,
  MAX_WORK_REQUESTS,
  type NodeId,
  nodeNameIn,
  type Patch,
  readAgentWork,
  summarizeChanges,
  type SyncChange,
  type SyncClient,
  type SyncScope,
  type Timers,
} from "@opendesign/core";
import { type ReadonlySignal, type Signal, signal } from "@preact/signals";
import type { ViewState } from "./editor.ts";

/**
 * What agents did in a design since the person last saw it (#110), told once when they are back.
 *
 * What they last saw is the design as their view showed it while it was in front and current: the page
 * visible, the design its active tab, the link live. Hidden, behind another tab, or cut from its server, it
 * shows nothing to them, whatever comes meanwhile. It is kept by the page, with the drafts: a page
 * loaded again has seen nothing yet, and tells nothing.
 *
 * What was done is what agents changed meanwhile that differs from what the person last saw. "Meanwhile" ends
 * at the last change the server had made when they came back, which it is asked for: the last ones may still
 * be on their way, and what comes after those, the person sees as it comes. Each change comes with its
 * author. After too many to be kept one by one, the text is read again: who made them is then what the
 * server tells the Agents panel (`AgentWork`). What neither knows is said to be missing, with no count.
 */
export type Away = {
  readonly work: ReadonlySignal<AwayWork | null>;
  /** The person chose to review it: the card over the canvas has done its part. */
  readonly taken: Signal<boolean>;
  /** The change of an agent that shows now, and the way back from it. */
  readonly reviewing: Signal<Reviewing | null>;
  /** What is said aloud: each thing once. */
  readonly said: Signal<string>;
  /** Forgets it. The drafts are elsewhere, and stay. */
  dismiss(): void;
};

/** `key`: what shows. `was`: the person's own view. `step`: the one they are at, going through them all. */
export type Reviewing = { key: string; was: ViewState; step: string | null };

/** `whole`: nothing is missing from `steps`. */
export type AwayWork = { steps: AwayStep[]; whole: boolean };

/** One thing to look at. */
export type AwayStep = { key: string; agents: string[] } & (
  | {
      kind: "board";
      /** `null`: what is on none, pages, tokens and notes. */
      board: NodeId | null;
      nodeIds: NodeId[];
    }
  | { kind: "comment"; comment: CommentId; did: "resolved" | "replied" }
);

/** What the server answers: `null` when it does not tell it, `undefined` when there was no answer. */
export type WorkAnswer = AgentWork | null | undefined;

export type AwayTracker = Away & {
  /** Whether the person may be looking changed: the page, its tab, the link. */
  look(): void;
  /** The document holds `change`. */
  changed(change: SyncChange): void;
  /** The document is another object, read from the server. */
  reset(): void;
};

export type AwayOptions = {
  client(): SyncClient;
  /** The page is in front, with this design in it. */
  inFront(): boolean;
  read(): Promise<WorkAnswer>;
  timers: Timers;
};

/** How long the server has to answer, how long after that it is asked again, and how many times in all. */
export const WORK_WAIT_MS = 10_000;
export const WORK_AGAIN_MS = 2_000;
const WORK_TRIES = 3;

/** The design as the person last saw it: a copy. */
type Seen = { scope: SyncScope; revision: number; document: Document };

/** What is on no board, among the nodes agents changed. */
const NO_BOARD = "";

export function createAway({ client, inFront, read, timers }: AwayOptions): AwayTracker {
  const work = signal<AwayWork | null>(null);
  const taken = signal(false);
  const reviewing = signal<Reviewing | null>(null);
  const said = signal("");
  let looking = false;
  /** As they left it, until what was done since is told. */
  let left: Seen | null = null;
  /** As they left it before the first thing the card tells. */
  let base: Document | null = null;
  /** The document the page follows. Its scope is never that of a text still on its way. */
  let last: Seen | null = null;
  /** Only the file was read again since they left, in front of them. */
  let onlyReread = false;
  /** Since they left. The agents that changed each node (or `NO_BOARD`), the last changed last. */
  let changedBy = new Map<string, Set<string>>();
  /** Who resolved each comment, `null` for a person. */
  let resolvedBy = new Map<CommentId, string | null>();
  /** Agents' replies that came once they were back. */
  let seenReplies = new Set<string>();
  /** Changes came all at once, with no author. `lost`: some of an opening nobody can tell of any more. */
  let skipped = false;
  let lost = false;
  /** What came since they are back, until it is known whether it was made before. */
  let late: SyncChange[] = [];
  /** What the server told, while `until`, the last change it had made by then, is still to come. */
  let told: { list: AgentWork | null; until: number } | null = null;
  /** Each question asked, so that an answer to a former one is ignored. */
  let asking = 0;
  let timer: unknown = null;

  const isReread = () => {
    const { status } = client();
    return inFront() && status.state === "connecting" && status.reread === true;
  };

  function stopAsking(): void {
    asking++;
    if (timer !== null) timers.clearTimeout(timer);
    timer = null;
    told = null;
  }

  function leave(): void {
    stopAsking();
    // Whether they saw it is not known: better told twice than never.
    for (const change of late) record(change);
    late = [];
    // Said once: the card that is still there when they are back is not news.
    said.value = "";
    // Gone again before it was told: it is still to be, from the first leaving.
    if (last === null || left !== null) return;
    left = { ...last, document: structuredClone(last.document) };
    onlyReread = isReread();
    changedBy = new Map();
    resolvedBy = new Map();
    seenReplies = new Set();
    skipped = lost = false;
  }

  function comeBack(): void {
    if (left === null || last === null) return;
    if (onlyReread) {
      left = null;
      return;
    }
    ask(WORK_TRIES);
  }

  /** Tells it once the design holds all that was done before they were back. */
  function conclude(): void {
    if (told === null || left === null || last === null || last.revision < told.until) return;
    const { list, until } = told;
    told = null;
    for (const change of late) {
      if (change.revision <= until) record(change);
      else watched(change);
    }
    late = [];
    // Nothing at all came: a large design is not gone through for it.
    if (!skipped && isSameOpening(left.scope, last.scope) && left.revision === last.revision) {
      left = null;
      return;
    }
    const missed = differences(left.document, last.document);
    const found = { missed, steps: ownSteps(missed), whole: !lost };
    tell(skipped && !missed.isEmpty ? withWork(found, list) : found);
  }

  /** A change they missed. */
  function record({ author, patches }: SyncChange): void {
    if (author.kind === "agent") {
      for (const id of nodesIn(patches)) {
        const by = changedBy.get(id) ?? new Set();
        // Again, it is the last one.
        by.delete(author.id);
        changedBy.delete(id);
        changedBy.set(id, by.add(author.id));
      }
    }
    for (const { id, changes } of summarizeChanges(patches).comments) {
      if (changes.includes("resolved")) {
        resolvedBy.set(id, author.kind === "agent" ? author.id : null);
      } else if (changes.includes("reopened")) resolvedBy.delete(id);
    }
  }

  /** A change they saw as it came: what it did to a comment is no news. */
  function watched({ patches }: SyncChange): void {
    for (const { id, changes } of summarizeChanges(patches).comments) {
      if (changes.includes("resolved")) resolvedBy.set(id, null);
    }
    for (const { path } of patches) {
      if (path[0] === "comments" && path[2] === "replies") seenReplies.add(String(path[3]));
    }
  }

  type Found = { missed: Differences; steps: AwayStep[]; whole: boolean };

  /** What agents changed as the page followed it, if it still differs. */
  function ownSteps({ boards, elsewhere, wasOn }: Differences): AwayStep[] {
    const steps: AwayStep[] = [];
    for (const [id, by] of [...changedBy].toReversed()) {
      const agents = [...by].toReversed();
      if (id === NO_BOARD) {
        if (elsewhere) steps.push(boardStep(null, agents, []));
        continue;
      }
      for (const board of wasOn.get(id) ?? []) {
        steps.push(boardStep(board, agents, boards.get(board)?.has(id) === true ? [id] : []));
      }
    }
    return steps;
  }

  /** Asks the server how far it had come, and what it knows of the changes that came all at once. */
  function ask(tries: number): void {
    const own = ++asking;
    let isOver = false;
    const answered = (answer: WorkAnswer) => {
      if (isOver || own !== asking) return;
      isOver = true;
      stopAsking();
      // With no answer, only changes that came all at once are worth asking again for.
      if (answer !== undefined || tries === 1 || !skipped) {
        const list = answer ?? null;
        // Not told: all that came until now may have been made before.
        told = { list, until: ownWork(list)?.revision ?? last!.revision };
        return conclude();
      }
      timer = timers.setTimeout(() => {
        timer = null;
        ask(tries - 1);
      }, WORK_AGAIN_MS);
    };
    // A link may hold and give nothing.
    timer = timers.setTimeout(() => answered(undefined), WORK_WAIT_MS);
    read().then(answered, () => answered(undefined));
  }

  /** What `list` has of the opening the page follows. */
  function ownWork(list: AgentWork | null): AgentWork[number] | undefined {
    const now = last!.scope;
    return list?.find(
      ({ document, generation }) => document === now.document && generation === now.generation,
    );
  }

  /** With what the server tells of the changes that came all at once. */
  function withWork({ missed, steps, whole }: Found, list: AgentWork | null): Found {
    const { scope, revision } = left!;
    const now = last!.scope;
    const own = ownWork(list);
    const requests = own?.requests ?? [];
    const since = isSameOpening(scope, now) ? revision : 0;
    // Of one partly undone, only the total is told: the board says whether something of it is left.
    const differing = requests.filter(({ board }) => differs(missed, board));
    const standing = differing.filter((one) => one.revision > since && one.undone < one.changes);
    // Taken back since they left, maybe: nothing tells when.
    const isUndone = differing.some(
      ({ board, undone }) => undone > 0 && !standing.some((one) => one.board === board),
    );
    const isListed =
      list !== null &&
      (own !== undefined || list.length < MAX_WORK_DOCUMENTS) &&
      // Past the limit, the first ones were forgotten: some may have been of these.
      !(requests.length === MAX_WORK_REQUESTS && requests.at(-1)!.revision > since);
    return {
      missed,
      steps: [
        ...standing.map(({ board, agent, nodeIds }) => boardStep(board, [agent], nodeIds)),
        ...steps,
      ],
      whole: whole && isListed && !isUndone,
    };
  }

  function tell({ missed, steps, whole }: Found): void {
    const was = left!.document;
    left = null;
    const comments = commentSteps(was, last!.document, resolvedBy, seenReplies);
    const fresh = merged([...steps, ...comments.steps]);
    const before = work.peek();
    const isWhole = whole && comments.whole;
    if (fresh.length === 0 && isWhole && (before === null || missed.isEmpty)) return;
    base = before === null ? was : base;
    // What was told and is again as it was before is no longer there to be seen.
    const stands = differences(base!, last!.document);
    const { comments: now } = last!.document;
    const former = (before?.steps ?? []).filter((step) => {
      // They are looking at it, and have their own view to go back to.
      if (step.key === reviewing.peek()?.step) return true;
      if (step.kind === "board") return differs(stands, step.board);
      if (!Object.hasOwn(now, step.comment)) return false;
      return step.did === "replied" || now[step.comment]!.resolved;
    });
    const made = {
      steps: merged([...fresh, ...former]),
      whole: isWhole && before?.whole !== false,
    };
    if (made.steps.length === 0 && made.whole) return dismiss();
    work.value = made;
    if (fresh.length === 0 && isWhole) return;
    if ((reviewing.peek()?.step ?? null) === null) taken.value = false;
    said.value = awayText(made);
  }

  function dismiss(): void {
    work.value = null;
    taken.value = false;
    said.value = "";
    base = null;
  }

  return {
    work,
    taken,
    reviewing,
    said,
    dismiss,
    look() {
      const now = inFront() && client().current;
      if (now === looking) {
        if (!now) onlyReread &&= isReread();
        return;
      }
      looking = now;
      if (now) comeBack();
      else leave();
    },
    changed(change) {
      if (last !== null) last.revision = change.revision;
      // In front of them.
      if (left === null) return;
      if (looking) late.push(change);
      else record(change);
      conclude();
    },
    reset() {
      const { document, scope, revision } = client();
      if (document === null || scope === null) return;
      if (left !== null) {
        const isAnother = last === null || !isSameOpening(last.scope, scope);
        // Of the former opening, what is known is whether the design is as it was.
        const isLost = isAnother && !differences(left.document, document).isEmpty;
        lost ||= isLost;
        // Some may be of the new one, which its server tells.
        skipped ||= isLost || !isAnother;
      }
      last = { document, scope, revision };
    },
  };
}

const isSameOpening = (a: SyncScope, b: SyncScope) =>
  a.environment === b.environment && a.document === b.document && a.generation === b.generation;

/** The nodes `patches` write, and `NO_BOARD` for what is not one. A comment is no work on the design. */
function nodesIn(patches: readonly Patch[]): Set<string> {
  const found = new Set<string>();
  for (const { path } of patches) {
    const [root, id] = path;
    if (root === "nodes" || root === "relations") found.add(String(id));
    else if (root !== "comments") found.add(NO_BOARD);
  }
  return found;
}

type Differences = {
  isEmpty: boolean;
  /** Each board that differs, with the nodes on it now that do. */
  boards: ReadonlyMap<NodeId, ReadonlySet<NodeId>>;
  /** The boards each node that differs was on, and is on. */
  wasOn: ReadonlyMap<NodeId, readonly NodeId[]>;
  /** The pages, the tokens or the notes differ. */
  elsewhere: boolean;
};

function differences(before: Document, after: Document): Differences {
  const diff = diffDocuments(before, after);
  const { added, removed, moved, changed } = diff.nodes;
  const boards = new Map<NodeId, Set<NodeId>>();
  const wasOn = new Map<NodeId, NodeId[]>();
  for (const id of [...added, ...removed, ...[...moved, ...changed].map((one) => one.id)]) {
    const now = boardOf(after, id);
    const on = new Set([boardOf(before, id), now].filter((board) => board !== null));
    wasOn.set(id, [...on]);
    for (const board of on) {
      const nodes = boards.get(board) ?? new Set();
      boards.set(board, board === now ? nodes.add(id) : nodes);
    }
  }
  const isEmpty = isEmptyDiff(diff);
  const none = { added: [], removed: [], changed: [], moved: [] };
  const rest = { ...diff, nodes: none, comments: none };
  return { isEmpty, boards, wasOn, elsewhere: !isEmptyDiff(rest) };
}

const differs = ({ boards, elsewhere }: Differences, board: NodeId | null) =>
  board === null ? elsewhere : boards.has(board);

/** The artboard node `id` of `doc` is in, or is; `null` if the document has no such node. */
function boardOf(doc: Document, id: NodeId): NodeId | null {
  if (!Object.hasOwn(doc.nodes, id)) return null;
  let board = id;
  for (;;) {
    const parent = doc.relations[board]?.parent;
    if (parent === undefined || !Object.hasOwn(doc.nodes, parent)) return board;
    board = parent;
  }
}

const boardStep = (
  board: NodeId | null,
  agents: string[],
  nodeIds: readonly NodeId[],
): AwayStep => ({
  key: `board ${board ?? ""}`,
  kind: "board",
  board,
  agents,
  nodeIds: [...nodeIds],
});

/** One step for each thing, with all the agents and the nodes told of it. */
function merged(steps: readonly AwayStep[]): AwayStep[] {
  const found = new Map<string, { step: AwayStep; agents: Set<string>; nodeIds: Set<NodeId> }>();
  for (const step of steps) {
    const known = found.get(step.key) ?? { step, agents: new Set(), nodeIds: new Set() };
    found.set(step.key, known);
    for (const agent of step.agents) known.agents.add(agent);
    if (step.kind === "board") for (const id of step.nodeIds) known.nodeIds.add(id);
  }
  const all: AwayStep[] = [];
  for (const { step, agents, nodeIds } of found.values()) {
    if (step.kind === "comment") {
      // Who resolved it did all there was to do: what they wrote with that is no other thing.
      const resolved = found.get(`resolved ${step.comment}`)?.agents;
      const own = [...agents].filter((agent) => step.did === "resolved" || !resolved?.has(agent));
      if (own.length > 0) all.push({ ...step, agents: own });
    } else all.push({ ...step, agents: [...agents], nodeIds: [...nodeIds] });
  }
  return all;
}

/**
 * The comments agents resolved or replied to since `was`. A reply names its author. A comment does not
 * say who resolved it: with no change that does, it is of someone not known, whoever worked for it.
 */
function commentSteps(
  was: Document,
  now: Document,
  resolvedBy: ReadonlyMap<CommentId, string | null>,
  seenReplies: ReadonlySet<string>,
): { steps: AwayStep[]; whole: boolean } {
  const steps: AwayStep[] = [];
  let whole = true;
  for (const [id, { resolved, replies }] of Object.entries(now.comments)) {
    const before = Object.hasOwn(was.comments, id) ? was.comments[id] : undefined;
    const step = (did: "resolved" | "replied", agent: string): AwayStep => {
      return { key: `${did} ${id}`, kind: "comment", comment: id, did, agents: [agent] };
    };
    if (resolved && before?.resolved !== true) {
      const by = resolvedBy.get(id);
      if (by === undefined) whole = false;
      else if (by !== null) steps.push(step("resolved", by));
    }
    for (const [reply, { author }] of Object.entries(replies)) {
      if (author.kind !== "agent" || seenReplies.has(reply)) continue;
      if (Object.hasOwn(before?.replies ?? {}, reply)) continue;
      steps.push(step("replied", author.id));
    }
  }
  return { steps, whole };
}

/** "claude changed 3 boards and resolved 2 comments.", or that not all of it is known. */
export function awayText({ steps, whole }: AwayWork): string {
  if (!whole) {
    return steps.length === 0
      ? "This design changed. Its history is incomplete: what agents did is not known."
      : "Agents changed this design. Its history is incomplete: this may not be all they did.";
  }
  const agents = [...new Set(steps.flatMap((step) => step.agents))];
  // More would be a list to read.
  if (agents.length > 2) return `${agents.length} agents ${doneIn(steps)}.`;
  return agents
    .map((agent) => `${agent} ${doneIn(steps.filter((step) => step.agents.includes(agent)))}.`)
    .join(" ");
}

const counted = (n: number, of: string) => `${n} ${of}${n === 1 ? "" : "s"}`;

function doneIn(steps: readonly AwayStep[]): string {
  const boards = steps.filter((step) => step.kind === "board" && step.board !== null).length;
  const comments = (did: "resolved" | "replied") =>
    steps.filter((step) => step.kind === "comment" && step.did === did).length;
  const [resolved, replied] = [comments("resolved"), comments("replied")];
  const changed = [
    ...(boards === 0 ? [] : [counted(boards, "board")]),
    ...(steps.some((step) => step.kind === "board" && step.board === null)
      ? ["the pages, tokens or notes"]
      : []),
  ];
  const parts = [
    ...(changed.length === 0 ? [] : [`changed ${changed.join(" and ")}`]),
    ...(resolved === 0 ? [] : [`resolved ${counted(resolved, "comment")}`]),
    ...(replied === 0 ? [] : [`replied to ${counted(replied, "comment")}`]),
  ];
  return [parts.slice(0, -1).join(", "), parts.at(-1)].filter(Boolean).join(" and ");
}

const MAX_COMMENT_CHARS = 90;

/** What a step is about, in the words of the design as it is now. */
export function stepTitle(doc: Document, step: AwayStep): string {
  if (step.kind === "comment") {
    const text = doc.comments[step.comment]?.text;
    if (text === undefined) return "A deleted comment";
    return `“${text.length > MAX_COMMENT_CHARS ? `${text.slice(0, MAX_COMMENT_CHARS)}…` : text}”`;
  }
  if (step.board === null) return "Pages, tokens and notes";
  return Object.hasOwn(doc.nodes, step.board) ? nodeNameIn(doc, step.board) : "A deleted board";
}

/** The nodes to show for a step: none when nothing of it is on the canvas any more. */
export function stepNodes(doc: Document, step: AwayStep): NodeId[] {
  if (step.kind === "comment") {
    const node = doc.comments[step.comment]?.node;
    return node !== undefined && Object.hasOwn(doc.nodes, node) ? [node] : [];
  }
  const { board } = step;
  if (board === null || !Object.hasOwn(doc.nodes, board)) return [];
  const own = new Set(step.nodeIds.filter((id) => boardOf(doc, id) === board));
  const isInside = (id: NodeId) => {
    for (let at = doc.relations[id]?.parent; at !== undefined; at = doc.relations[at]?.parent) {
      if (own.has(at)) return true;
    }
    return false;
  };
  // One inside another shows with it.
  const shown = [...own].filter((id) => !isInside(id)).slice(0, MAX_WORK_NODES);
  return shown.length > 0 ? shown : [board];
}

/** Asks a page's server for the agents' work, by its own `get`. */
export async function readWork(
  get: (path: string) => Promise<{ status: number; body: string }>,
): Promise<WorkAnswer> {
  const { status, body } = await get(hostListPath("work"));
  // One older than the list has none.
  if (status === 404) return null;
  if (status !== 200) return undefined;
  return readAgentWork(JSON.parse(body)) ?? null;
}
