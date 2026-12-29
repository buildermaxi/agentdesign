import {
  type AgentCall,
  type AgentCallFailure,
  type AgentCheck,
  type AgentDocument,
  type AgentEntry,
  type AgentRead,
  type AgentWork,
  type DocumentWork,
  MAX_AGENT_CALLS,
  MAX_AGENT_MESSAGE_LENGTH,
  MAX_AGENT_NAME_LENGTH,
  MAX_AGENTS,
  MAX_WORK_CHECKS,
  MAX_WORK_DOCUMENTS,
  MAX_WORK_READS,
  projectName,
} from "@opendesign/core";
import type { CallAbout, CallObserver, CallSubject, StagedMoment } from "@opendesign/mcp";
import type { ServedDocument } from "./document.ts";
import type { LoggedRequest } from "./document-work.ts";

/**
 * Who called the app's tools since it started, and their last calls, for the Agents panel (#172).
 * In memory only: it ends with the app.
 */
export type AgentActivity = {
  /** What the MCP server tells of each call. */
  observe: CallObserver;
  /** The file of document `id` is at `path` now: the agents that worked in it did there. */
  moved(id: string, path: string): void;
  /** The clients, the one that called last first. `marks` has the open documents' working marks. */
  agents(marks: readonly DocumentMarks[]): AgentEntry[];
  /** The last calls, newest first. One that still runs changes once it ends. */
  calls(): AgentCall[];
  /** What agents changed and checked in `documents`, those the reader may know of. */
  work(documents: readonly WorkedDocument[]): AgentWork;
};

/** An opening of a document, with what agents changed in it. */
export type WorkedDocument = Pick<
  ServedDocument,
  "documentId" | "generation" | "revision" | "work"
>;

/** An open document, and the agents with working marks in it. */
export type DocumentMarks = { path: string; agents: readonly string[] };

export type AgentActivityDeps = {
  /** The open document it is, or of the file at a path; `undefined` once it is closed. */
  documentOf(on: CallSubject): ReachedDocument | undefined;
  /** A call began or ended, or an agent's document moved. */
  onChange(): void;
  /** What `work` tells differs for a call that ended. Its documents tell of the rest themselves. */
  onWork?(): void;
  now?: () => number;
};

/** `served`: the opening of it that the call reached. */
export type ReachedDocument = { id: string; path: string; served?: WorkedDocument };

/** An opening of a document. Never the document itself, which would outlive its closing here. */
type Opening = Pick<WorkedDocument, "documentId" | "generation">;

/** What a call listed did, for `work`. */
type Deed = {
  on: Opening | null;
  /** The changes it made there. */
  revisions: number[];
  /** What it was for. */
  about: Pick<CallAbout, "commentId" | "transactionId"> | null;
  /** The boards of what it named. */
  boards: string[];
};

/** A check, with the opening it was made on. */
type Check = { on: Opening; check: AgentCheck };
/** A read, with the opening it was made of. */
type Read = { on: Opening; read: AgentRead };
/** One of a transaction's copy: it is of the document once that very block is applied. */
type StagedCheck = { at: StagedMoment; resolve(on: WorkedDocument, revision: number): void };

/** The most reads kept, of all documents: the oldest go first. */
const MAX_READS = 200;

type Agent = { lastCall: number; document: { id: string; path: string } | null };

export function createAgentActivity(deps: AgentActivityDeps): AgentActivity {
  const now = deps.now ?? (() => Date.now());
  /** By name. The one that called last is the last. */
  const agents = new Map<string, Agent>();
  /** Oldest first. */
  const calls: AgentCall[] = [];
  const deeds = new WeakMap<AgentCall, Deed>();
  /** Oldest first. Those that no longer hold are left out as they are told, and go in turn. */
  let checks: Check[] = [];
  let staged: StagedCheck[] = [];
  /** The last of each agent in each opening, oldest first. */
  let reads: Read[] = [];
  let lastId = 0;

  /** Keeps what `call` checked of the document as `revision` left it: one check for each board. */
  function addChecks(
    call: AgentCall,
    on: WorkedDocument,
    { tool, nodeIds, modes, widths, result }: NonNullable<CallAbout["check"]>,
    revision: number,
  ): void {
    for (const board of on.work.boardsOf(nodeIds)) {
      // Overtaken while it looked: it says nothing of what is there, nor takes a newer one's place.
      if (on.work.changedSince(board, revision)) continue;
      const check: AgentCheck = {
        call: call.id,
        agent: call.agent,
        board,
        tool,
        time: new Date(now()).toISOString(),
        revision,
        nodeIds: nodeIds.filter((id) => on.work.boardsOf([id])[0] === board),
        modes: modes.map(asName),
        widths,
        result:
          result.state === "unavailable"
            ? { state: "unavailable", reason: asName(result.reason) }
            : { ...result, notChecked: result.notChecked.map(asName) },
      };
      checks = checks.filter((other) => !isSame(other.on, on) || !replaces(check, other.check));
      checks.push({ on: openingOf(on), check });
      if (checks.length > MAX_WORK_CHECKS) checks.shift();
    }
  }

  function addRead({ id, agent, tool }: AgentCall, on: WorkedDocument): void {
    const read: AgentRead = { call: id, agent, tool, time: new Date(now()).toISOString() };
    const isFormer = (other: Read) => isSame(other.on, on) && other.read.agent === agent;
    // One that began before it and ended after is not the last.
    if (reads.some((other) => isFormer(other) && other.read.call > id)) return;
    reads = [...reads.filter((other) => !isFormer(other)), { on: openingOf(on), read }];
    if (reads.length > MAX_READS) reads.shift();
  }

  /** The calls listed that reached this opening of `document`. */
  const callsOn = (document: WorkedDocument) =>
    calls.flatMap((call) => {
      const deed = deeds.get(call);
      return deed !== undefined && isSame(deed.on, document) ? [{ call, deed }] : [];
    });

  function workOn(document: WorkedDocument): DocumentWork {
    const made = callsOn(document);
    const told = new Set<AgentCall>();
    const logged = document.work.requests();
    const byAgent = Map.groupBy(made, ({ call }) => call.agent);
    const byAsked = Map.groupBy(logged, askedOf);
    const requests = logged.map((one) => {
      const { revisions: _revisions, ...request } = one;
      const agent = cut(request.agent, MAX_AGENT_NAME_LENGTH);
      const same = byAsked.get(askedOf(one)) ?? [];
      const own = callsFor(one, same, byAgent.get(agent) ?? []);
      for (const { call } of own) told.add(call);
      return Object.assign(request, { agent, calls: own.map(({ call }) => call.id) });
    });
    const held = checks.filter(
      ({ on, check: { board, revision } }) =>
        isSame(on, document) && !document.work.changedSince(board, revision),
    );
    // One that could not look says so itself.
    const looked = new Set(held.map(({ check }) => check.call));
    return {
      document: document.documentId,
      generation: document.generation,
      revision: document.revision,
      requests,
      checks: held.map(({ check }) => check).toReversed(),
      failures: made
        .filter(({ call }) => call.failure !== null && !told.has(call) && !looked.has(call.id))
        .map(({ call, deed: { boards } }) => ({
          call: call.id,
          agent: call.agent,
          board: boards[0] ?? null,
        }))
        .toReversed(),
      reads: reads
        .filter(({ on }) => isSame(on, document))
        .map(({ read }) => read)
        .toReversed()
        .slice(0, MAX_WORK_READS),
    };
  }

  return {
    observe({ tool, agent: declared }) {
      const name = cut(declared, MAX_AGENT_NAME_LENGTH);
      const began = now();
      const agent: Agent = { lastCall: began, document: agents.get(name)?.document ?? null };
      agents.delete(name);
      agents.set(name, agent);
      if (agents.size > MAX_AGENTS) agents.delete(agents.keys().next().value as string);
      const call: AgentCall = {
        id: ++lastId,
        tool: cut(tool, MAX_AGENT_NAME_LENGTH),
        agent: name,
        time: new Date(began).toISOString(),
        duration: null,
        failure: null,
      };
      calls.push(call);
      if (calls.length > MAX_AGENT_CALLS) calls.shift();
      const deed: Deed = { on: null, revisions: [], about: null, boards: [] };
      deeds.set(call, deed);
      let served: WorkedDocument | null = null;
      /** What it read first: later, the document may no longer be what it looked at. */
      let read: { revision: number } | StagedMoment | null = null;
      deps.onChange();
      return {
        reached(on) {
          const reached = deps.documentOf(on);
          if (reached === undefined) return;
          served = reached.served ?? null;
          deed.on = served === null ? null : openingOf(served);
          // Its latest entry: it may have called again since.
          const latest = agents.get(name);
          if (latest === undefined) return;
          latest.document = { id: reached.id, path: reached.path };
          deps.onChange();
        },
        witness: {
          read: (at) => void (read ??= at),
          changed(revision, block) {
            deed.revisions.push(revision);
            if (block === undefined) return;
            const its = staged.filter(({ at }) => at.transactionId === block.transactionId);
            staged = staged.filter((one) => !its.includes(one));
            // The document is now what the last of them looked at. What an earlier one saw is not.
            for (const { at, resolve } of its) {
              if (at.writes === block.writes && served !== null) resolve(served, revision);
            }
          },
        },
        ended(outcome, about) {
          // A clock set back meanwhile is no negative time.
          call.duration = Math.max(0, now() - began);
          call.failure = outcome.ok ? null : failureOf(outcome);
          const on = served as WorkedDocument | null;
          const at = read as { revision: number } | StagedMoment | null;
          if (on !== null) {
            deed.about = {
              commentId: asId(about.commentId),
              transactionId: asId(about.transactionId),
            };
            deed.boards = on.work.boardsOf(about.ids);
            const { check } = about;
            // Of the design itself: what an agent staged in a transaction is only its own.
            if (outcome.ok && about.reads && at !== null && "revision" in at) addRead(call, on);
            if (check !== null && at !== null) {
              if ("revision" in at) addChecks(call, on, check, at.revision);
              else {
                staged.push({
                  at,
                  resolve: (document, revision) => addChecks(call, document, check, revision),
                });
                if (staged.length > MAX_WORK_CHECKS) staged.shift();
              }
            }
            deps.onWork?.();
          }
          deps.onChange();
        },
      };
    },
    moved(id, path) {
      for (const agent of agents.values()) {
        if (agent.document?.id === id) agent.document = { id, path };
      }
      deps.onChange();
    },
    agents(marks) {
      return [...agents]
        .map(([name, { lastCall, document }]) => ({
          name,
          lastCall: new Date(lastCall).toISOString(),
          document: document === null ? null : documentAt(document.path),
          working: marks
            .filter((tab) => tab.agents.some((each) => cut(each, MAX_AGENT_NAME_LENGTH) === name))
            .map((tab) => documentAt(tab.path)),
        }))
        .toReversed();
    },
    calls: () => calls.toReversed(),
    work: (documents) =>
      documents
        .map(workOn)
        .filter(({ requests, checks: held, failures, reads: read }) =>
          [requests, held, failures, read].some((each) => each.length > 0),
        )
        .toSorted((a, b) => lastOf(b) - lastOf(a))
        .slice(0, MAX_WORK_DOCUMENTS),
  };
}

/** Whether both are the same opening of the same document. */
const isSame = (one: Opening | null, other: Opening) =>
  one?.documentId === other.documentId && one.generation === other.generation;

const openingOf = ({ documentId, generation }: WorkedDocument): Opening => ({
  documentId,
  generation,
});

/** An ID a client gave: one too long is none of the document's, and is not kept. */
const asId = (id: string | null) => (id === null || id.length > MAX_AGENT_NAME_LENGTH ? null : id);

/** Tells what was asked from every other thing asked, on whatever board. */
const askedOf = ({ agent, key }: LoggedRequest) => JSON.stringify([agent, key]);

/**
 * Those of `made` that are for a request on its board; `same`: that request on each board it
 * changed. A call is told on the board it changed. One that changed none (it failed, or was staged in
 * a transaction) is told on those it named, and on all of them when it named none.
 */
function callsFor<M extends { call: AgentCall; deed: Deed }>(
  { board, key, revisions: own }: LoggedRequest,
  same: readonly LoggedRequest[],
  made: readonly M[],
): M[] {
  const changes = new Set(same.flatMap(({ revisions }) => revisions));
  const here = new Set(own);
  const isIts = ({ revisions }: Deed) => revisions.some((revision) => changes.has(revision));
  // A block applied for a comment is the comment's, with what was staged in it: the call that applied
  // it is the only one that names both.
  const blocks = new Set(
    made.flatMap(({ deed }) => (isIts(deed) ? (deed.about?.transactionId ?? []) : [])),
  );
  return made.filter(({ call, deed }) => {
    if (isIts(deed)) return deed.revisions.some((revision) => here.has(revision));
    const { about, boards } = deed;
    if (about === null) return false;
    const { commentId, transactionId } = about;
    const isFor =
      (key.kind === "comment" && commentId === key.id) ||
      (key.kind === "transaction" && transactionId === key.id) ||
      (transactionId !== null && blocks.has(transactionId));
    if (!isFor) return false;
    if (same.some((one) => one.board !== null && boards.includes(one.board))) {
      return board !== null && boards.includes(board);
    }
    // It failed on a board the request changed nothing of: it is told there, by itself.
    return boards.length === 0 || call.failure === null;
  });
}

/**
 * Whether `check` answers what `other` asked: asked the same again, the last answer counts. One that
 * could not look takes away no answer, and any answer takes its place.
 */
function replaces(check: AgentCheck, other: AgentCheck): boolean {
  if (askedBy(check) !== askedBy(other)) return false;
  if (other.result.state === "unavailable") return true;
  return (
    check.result.state === "done" &&
    JSON.stringify(check.result.skipped) === JSON.stringify(other.result.skipped)
  );
}

const askedBy = ({ agent, board, tool, nodeIds, modes, widths }: AgentCheck) =>
  JSON.stringify([agent, board, tool, nodeIds, modes, widths]);

/** When something was last done, among what is told of a document. */
const lastOf = ({ requests, checks, failures, reads }: DocumentWork): number =>
  Math.max(
    ...[...requests, ...checks, ...reads].map(({ time }) => Date.parse(time)),
    // A call has no time here, and nothing else says when: after what has one.
    failures.length === 0 ? -Infinity : 0,
  );

const asName = (text: string) => cut(text, MAX_AGENT_NAME_LENGTH);

function documentAt(path: string): AgentDocument {
  return { name: projectName(path), path };
}

function failureOf({ reason, message }: AgentCallFailure): AgentCallFailure {
  return {
    reason: reason === null ? null : cut(reason, MAX_AGENT_NAME_LENGTH),
    message: cut(message, MAX_AGENT_MESSAGE_LENGTH),
  };
}

/** `text`, its end left out past `max` characters. */
function cut(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
