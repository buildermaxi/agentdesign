import {
  type AgentRequest,
  type AgentWork,
  type CommentId,
  diffDocuments,
  type Document,
  hostListPath,
  isEmptyDiff,
  MAX_WORK_DOCUMENTS,
  MAX_WORK_REQUESTS,
  type NodeId,
  nodeNameIn,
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
 * What they last saw is the last change their view showed while it was in front and current: the page
 * visible, the design its active tab, the link live. Hidden, behind another tab, or cut from its server, it
 * shows nothing to them, whatever comes meanwhile. It is kept by the page, with the drafts: a page
 * loaded again has seen nothing yet, and tells nothing.
 *
 * What was done is what the server tells the Agents panel (`AgentWork`), and who resolved a comment is what
 * the changes themselves say. Both know one opening of the document, and so many changes: past that, the
 * history is said to be incomplete, with no count.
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
  | { kind: "comment"; comment: CommentId }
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

/** How long after no answer the server is asked again, and how many times in all. */
export const WORK_AGAIN_MS = 2_000;
const WORK_TRIES = 3;

/** What showed as the person left. */
type Seen = { scope: SyncScope; revision: number; resolved: ReadonlySet<CommentId> };

export function createAway({ client, inFront, read, timers }: AwayOptions): AwayTracker {
  const work = signal<AwayWork | null>(null);
  const taken = signal(false);
  const reviewing = signal<Reviewing | null>(null);
  const said = signal("");
  let looking = false;
  /** Where what is told begins: the last leaving, or an earlier one whose card is still there. */
  let from: Seen | null = null;
  /** The last leaving. */
  let left: Seen | null = null;
  /** Only the file was read again since then, in front of the person. */
  let onlyReread = false;
  /** The document as it was last known: after a cut, it stays as it was then. */
  let last: { document: Document; scope: SyncScope; revision: number } | null = null;
  /** Who resolved each comment since `from`, `null` for a person. */
  const resolvers = new Map<CommentId, string | null>();
  /** Since `from`: a part of what was done is not known. */
  let lost = false;
  /** Since `left`: someone else changed the design, a part of what was done is not known. */
  let others = false;
  let lostAway = false;
  /** Each question asked, so that an answer to a former one is ignored. */
  let asking = 0;
  let again: unknown = null;
  /** The answer, until the page holds the changes it tells of. */
  let answer: { work: AgentWork | null } | null = null;

  const isReread = () => {
    const { status } = client();
    return inFront() && status.state === "connecting" && status.reread === true;
  };

  function stopAsking(): void {
    asking++;
    answer = null;
    if (again !== null) timers.clearTimeout(again);
    again = null;
  }

  function forget(): void {
    from = null;
    resolvers.clear();
    lost = false;
  }

  function leave(): void {
    stopAsking();
    const { document, scope, revision } = client();
    // Gone again before it was told: it is still to be, from the first leaving.
    if (document === null || scope === null || left !== null) return;
    const resolved = Object.entries(document.comments).filter(([, comment]) => comment.resolved);
    left = { scope, revision, resolved: new Set(resolved.map(([id]) => id)) };
    // A card the person did not answer goes on from where it began: nothing of it is lost.
    from ??= left;
    onlyReread = isReread();
    others = lostAway = false;
  }

  function comeBack(): void {
    if (left === null) return;
    if (!onlyReread) return void ask(++asking, WORK_TRIES);
    left = null;
    // The history of the former opening is gone with it.
    if (work.peek() === null) forget();
  }

  async function ask(own: number, tries: number): Promise<void> {
    const told = await read().catch(() => undefined);
    if (own !== asking) return;
    if (told === undefined && tries > 1) {
      again = timers.setTimeout(() => {
        again = null;
        void ask(own, tries - 1);
      }, WORK_AGAIN_MS);
      return;
    }
    answer = { work: told ?? null };
    tell();
  }

  /** Tells it, once the page shows all of what the server's answer is about. */
  function tell(): void {
    const { document, scope, revision } = client();
    if (answer === null || from === null || left === null) return;
    if (document === null || scope === null) return;
    const listed = answer.work;
    const own = listed?.find(
      (one) => one.document === scope.document && one.generation === scope.generation,
    );
    if (own !== undefined && own.revision > revision) return;
    stopAsking();
    const all = own?.requests ?? [];
    const standing = all.filter(({ undone, changes }) => undone < changes);
    const since = (seen: Seen) => (isSameOpening(seen.scope, scope) ? seen.revision : 0);
    const resolvedBy = (seen: Seen) => resolvedSince(document, seen.resolved, resolvers, all);
    const recent = resolvedBy(left);
    const isNew =
      lostAway ||
      recent.steps.length > 0 ||
      !recent.whole ||
      (listed === null && others) ||
      standing.some(({ revision: at }) => at > since(left!));
    left = null;
    const before = work.peek();
    if (!isNew) {
      if (before === null) forget();
      return;
    }
    const comments = resolvedBy(from);
    const whole =
      !lost &&
      comments.whole &&
      (listed === null ? !others : own !== undefined || listed.length < MAX_WORK_DOCUMENTS) &&
      // Past the limit, the oldest were forgotten: some may have been of these.
      !(all.length === MAX_WORK_REQUESTS && all.at(-1)!.revision > since(from) + 1);
    const steps = [
      ...boardSteps(standing.filter(({ revision: at }) => at > since(from!))),
      ...comments.steps,
    ];
    // Of a former opening, only what was told of it is left.
    const former = before === null || isSameOpening(from.scope, scope) ? [] : before.steps;
    const made = { steps: merged([...steps, ...former]), whole: whole && before?.whole !== false };
    work.value = made;
    if ((reviewing.peek()?.step ?? null) === null) taken.value = false;
    said.value = awayText(made);
  }

  return {
    work,
    taken,
    reviewing,
    said,
    dismiss() {
      work.value = null;
      taken.value = false;
      said.value = "";
      // Asked for already, what is next is told from the last leaving.
      if (left === null) forget();
      else from = left;
    },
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
      if (from !== null) {
        const agent = change.author.kind === "agent" ? change.author.id : null;
        if (change.n === null) others = true;
        for (const { id, changes } of summarizeChanges(change.patches).comments) {
          if (changes.includes("resolved")) resolvers.set(id, agent);
          else if (changes.includes("reopened")) resolvers.delete(id);
        }
      }
      if (answer !== null) tell();
    },
    reset() {
      const { document, scope, revision } = client();
      if (document === null || scope === null) return;
      if (from !== null && last !== null) {
        // The changes in between did not come one by one: who made them is the server's to tell.
        if (isSameOpening(last.scope, scope)) others ||= revision > last.revision;
        // With another opening, what is known of the former one is that nothing was done, or not.
        else if (others || !isEmptyDiff(diffDocuments(last.document, document))) {
          lost = lostAway = true;
        }
      }
      last = { document, scope, revision };
    },
  };
}

const isSameOpening = (a: SyncScope, b: SyncScope) =>
  a.environment === b.environment && a.document === b.document && a.generation === b.generation;

/** A step for each board, the one changed last first. */
function boardSteps(requests: readonly AgentRequest[]): AwayStep[] {
  return requests.map(({ agent, board, nodeIds }) => ({
    key: `board ${board ?? ""}`,
    kind: "board",
    board,
    agents: [agent],
    nodeIds: [...nodeIds],
  }));
}

/** One step for each thing, with all the agents and the nodes told of it. */
function merged(steps: readonly AwayStep[]): AwayStep[] {
  const found = new Map<string, AwayStep>();
  for (const step of steps) {
    const known = found.get(step.key);
    if (known === undefined) {
      found.set(step.key, { ...step });
      continue;
    }
    known.agents = [...new Set([...known.agents, ...step.agents])];
    if (known.kind === "board" && step.kind === "board") {
      known.nodeIds = [...new Set([...known.nodeIds, ...step.nodeIds])];
    }
  }
  return [...found.values()];
}

/**
 * The comments resolved now and not `before`, by agents. A change that did not come one by one names
 * nobody: the comment is then of the agent that worked for it, if one did, or of someone not known.
 */
function resolvedSince(
  doc: Document,
  before: ReadonlySet<CommentId>,
  resolvers: ReadonlyMap<CommentId, string | null>,
  requests: readonly AgentRequest[],
): { steps: AwayStep[]; whole: boolean } {
  const steps: AwayStep[] = [];
  let whole = true;
  for (const [id, { resolved }] of Object.entries(doc.comments)) {
    if (!resolved || before.has(id)) continue;
    const by = resolvers.has(id)
      ? resolvers.get(id)
      : requests.find(({ key }) => key.kind === "comment" && key.id === id)?.agent;
    if (by === undefined) whole = false;
    else if (by !== null) {
      steps.push({ key: `comment ${id}`, kind: "comment", comment: id, agents: [by] });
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

function doneIn(steps: readonly AwayStep[]): string {
  const boards = steps.filter((step) => step.kind === "board" && step.board !== null).length;
  const comments = steps.filter(({ kind }) => kind === "comment").length;
  const changed = [
    ...(boards === 0 ? [] : [boards === 1 ? "1 board" : `${boards} boards`]),
    ...(steps.some((step) => step.kind === "board" && step.board === null)
      ? ["the pages, tokens or notes"]
      : []),
  ];
  return [
    ...(changed.length === 0 ? [] : [`changed ${changed.join(" and ")}`]),
    ...(comments === 0
      ? []
      : [`resolved ${comments === 1 ? "1 comment" : `${comments} comments`}`]),
  ].join(" and ");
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
  const isThere = (id: NodeId) => Object.hasOwn(doc.nodes, id);
  if (step.kind === "comment") {
    const node = doc.comments[step.comment]?.node;
    return node !== undefined && isThere(node) ? [node] : [];
  }
  if (step.board === null || !isThere(step.board)) return [];
  const left = step.nodeIds.filter(isThere);
  return left.length > 0 ? left : [step.board];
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
