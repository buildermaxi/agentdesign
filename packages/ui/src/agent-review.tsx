/** @jsxImportSource preact */
import {
  type AgentCall,
  type AgentCheck,
  type AgentRequest,
  type AgentWork,
  type Document,
  type DocumentWork,
  type NodeId,
  nodeNameIn,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import {
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleHelp,
  CircleX,
  Eye,
  Undo2,
} from "lucide-preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { toolWords } from "./agent-words.ts";
import type { Away, AwayStep } from "./away-work.ts";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { timeAgo } from "./time-ago.ts";

/**
 * What agents changed in the design shown, for the person to review (`AgentWork`): by agent and by
 * board, one line for each request, then the checks of the board that still hold. An edit, its save
 * and a check are three things, each said for itself.
 */
export type AgentReviewProps = {
  design: ReviewedDesign;
  /** `null`: the server does not tell it, or not yet. */
  work: AgentWork | null;
  /** The calls listed, which `work` names. */
  calls: readonly AgentCall[];
  now: number;
  /** A row of the list of calls. */
  call(call: AgentCall): preact.JSX.Element;
};

/** The design the window shows, and the way to what a request changed in it. */
export type ReviewedDesign = {
  doc: Document;
  /** Which opening of which document it is on its server: the work of another is not about it. */
  opening(): { document: string; generation: number } | null;
  /** Whether the page shows a change of board `id` that a report at `revision` may not know of. */
  changedSince(id: NodeId, revision: number): boolean;
  /** The request whose change is shown now, by the key given to `show`. */
  shown: ReadonlySignal<string | null>;
  /** Shows and selects `nodeIds`, keeping what the person looked at for `back`. */
  show(key: string, nodeIds: readonly NodeId[]): void;
  back(): void;
  /** What agents did since the person last saw it, and the one of its steps they are at. */
  away: Away;
  /**
   * Goes to `step`, saying `words` aloud: the view to go back to is the one before the first. False when
   * it stays, for a text the person has to correct.
   */
  showStep(step: AwayStep, words: string): boolean;
};

/** What one agent did on one board; `null`: on none. */
type Group = {
  key: string;
  agent: string;
  board: NodeId | null;
  requests: AgentRequest[];
  failures: AgentCall[];
};

/** The requests a group shows before it is asked for more. */
const REQUESTS_SHOWN = 4;
const MAX_TITLE_LENGTH = 90;
/** The most that is said aloud at once. */
const MAX_SAID = 3;

const SAVES = {
  saved: "Saved",
  pending: "Not saved yet",
  failed: "Could not be saved",
} as const satisfies Record<AgentRequest["saved"], string>;

export function AgentReview({ design, work, calls, now, call }: AgentReviewProps) {
  const { doc } = design;
  const opening = design.opening();
  const told = work?.find(
    ({ document, generation }) =>
      document === opening?.document && generation === opening.generation,
  );
  // A check is of what the server had: the page may show a change since, or the report be late.
  const own = told && {
    ...told,
    checks: told.checks.filter(({ board }) => !design.changedSince(board, told.revision)),
  };
  const which = opening === null ? null : `${opening.document}/${opening.generation}`;
  const said = useAnnouncement(doc, which, own, calls, work !== null);
  const groups = own === undefined ? [] : groupsOf(own, calls);
  const shown = design.shown.value;
  /** The person goes through all that was done since they last looked. */
  const going = (design.away.reviewing.value?.step ?? null) !== null;
  const section = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const active = section.current?.ownerDocument.activeElement as HTMLElement | null | undefined;
  const focused = active && section.current?.contains(active) === true ? active : null;
  // A card that moves in the list loses the keys, and so does what goes: they stay where they were,
  // or with the way back.
  useLayoutEffect(() => {
    if (focused === null || focused.ownerDocument.activeElement === focused) return;
    (focused.isConnected ? focused : back.current)?.focus({ preventScroll: true });
  });
  // Not told yet, or by a server that does not know: the calls alone show.
  if (work === null && (shown === null || going)) return null;
  const listed =
    // The summary above has the way back from its own steps.
    going || groups.some((group) => group.requests.some((one) => keyOf(one) === shown));
  return (
    <section ref={section} class="od-review" aria-label="Changes in this design">
      <h3>Changes in this design</h3>
      {/* The request whose change shows is no longer listed: the way back stays. */}
      {shown === null || listed ? null : (
        <Button ref={back} icon={Undo2} onClick={design.back}>
          Back to my view
        </Button>
      )}
      {groups.length === 0 ? (
        <p class="od-agents-note">
          What agents change here shows by request, with how it was checked.
        </p>
      ) : (
        groups.map((group) => (
          <GroupCard
            key={group.key}
            group={group}
            checks={own?.checks.filter(({ board }) => board === group.board) ?? []}
            {...{ design, calls, now, call }}
          />
        ))
      )}
      <p class="od-icon-word" role="status">
        {said}
      </p>
    </section>
  );
}

function GroupCard(
  props: Omit<AgentReviewProps, "work"> & { group: Group; checks: readonly AgentCheck[] },
) {
  const { group, checks, design, calls, now, call } = props;
  const [all, setAll] = useState(false);
  const name = boardName(design.doc, group.board);
  // The one whose change shows, or was shown last: its button has the way back, and maybe the keys.
  const looked = useRef<string | null>(null);
  const shown = design.shown.value;
  if (group.requests.some((one) => keyOf(one) === shown)) looked.current = shown;
  const requests = group.requests.filter(
    (one, i) => all || i < REQUESTS_SHOWN || keyOf(one) === looked.current,
  );
  const more = group.requests.length - requests.length;
  // Nothing of it is in the design any more: there is nothing to check.
  const stands = group.requests.some(({ changes, undone }) => undone < changes);
  return (
    <section class="od-review-group" aria-label={`${group.agent}, ${name}`}>
      <h4>
        <span class="od-review-board">{name}</span>
        <span class="od-agents-detail">{group.agent}</span>
      </h4>
      {requests.length === 0 ? null : (
        <ul>
          {requests.map((request) => (
            <RequestRow key={keyOf(request)} {...{ request, name, design, calls, now, call }} />
          ))}
        </ul>
      )}
      {more <= 0 ? null : (
        <Button quiet onClick={() => setAll(true)}>
          {`Show ${more} more`}
        </Button>
      )}
      {group.failures.length === 0 ? null : (
        <ol class="od-agents-calls" aria-label="Calls that failed">
          {group.failures.map(call)}
        </ol>
      )}
      {checks.length > 0 ? (
        <ul class="od-review-checks" aria-label="Checks since the last change">
          {checks.map((check) => (
            <CheckRow
              key={`${check.call}`}
              check={check}
              doc={design.doc}
              by={check.agent === group.agent ? null : check.agent}
            />
          ))}
        </ul>
      ) : group.board !== null && stands && Object.hasOwn(design.doc.nodes, group.board) ? (
        <p class="od-agents-detail">Not checked since its last change.</p>
      ) : null}
    </section>
  );
}

function RequestRow(
  props: Pick<AgentReviewProps, "design" | "calls" | "now" | "call"> & {
    request: AgentRequest;
    name: string;
  },
) {
  const { request, name, design, calls, now, call } = props;
  const [opened, setOpened] = useState(false);
  const { doc } = design;
  const { board, changes, undone, saved, time } = request;
  const key = keyOf(request);
  const title = requestTitle(doc, request, calls);
  const made = calls.filter(({ id }) => request.calls.includes(id));
  const failed = made.filter(({ failure }) => failure !== null);
  const listed = opened ? made : failed;
  const isShown = design.shown.value === key;
  const isThere = (id: NodeId) => Object.hasOwn(doc.nodes, id);
  const left = request.nodeIds.filter(isThere);
  // Nothing it wrote is left: its board shows what is there now.
  const there = left.length > 0 || board === null ? left : [board].filter(isThere);
  // Undone, it is no longer in the design: whether it was once saved says nothing now.
  const state = undone === changes ? "Undone" : SAVES[saved];
  return (
    <li class="od-review-request">
      <p class="od-review-title" title={title}>
        {title}
      </p>
      <p class="od-agents-detail">
        {`${changes === 1 ? "1 change" : `${changes} changes`} · `}
        <span data-state={undone === changes ? "undone" : saved}>{state}</span>
        {undone > 0 && undone < changes ? ` · ${undone} undone` : ""}
        {" · "}
        <time dateTime={time}>{timeAgo(time, now)}</time>
      </p>
      <div class="od-review-actions">
        {there.length === 0 && !isShown ? null : (
          <Button
            icon={isShown ? Undo2 : Eye}
            aria-label={isShown ? "Back to my view" : `Show change: ${title}, ${name}`}
            onClick={() => (isShown ? design.back() : design.show(key, there))}
          >
            {isShown ? "Back to my view" : "Show change"}
          </Button>
        )}
        {made.length === 0 ? null : (
          <Button
            quiet
            icon={opened ? ChevronDown : ChevronRight}
            aria-expanded={opened}
            onClick={() => setOpened(!opened)}
          >
            {made.length === 1 ? "1 call" : `${made.length} calls`}
          </Button>
        )}
      </div>
      {listed.length === 0 ? null : (
        <ol class="od-agents-calls" aria-label={opened ? "Its calls" : "Its calls that failed"}>
          {listed.map(call)}
        </ol>
      )}
    </li>
  );
}

function CheckRow({ check, doc, by }: { check: AgentCheck; doc: Document; by: string | null }) {
  const { result, tool, time } = check;
  const state =
    result.state === "unavailable" ? "unavailable" : (result.findings ?? 0) > 0 ? "found" : "clear";
  const notes = checkNotes(doc, check);
  return (
    <li class="od-review-check" data-state={state} title={new Date(time).toLocaleTimeString()}>
      <span class="od-agents-state">
        <Icon
          of={state === "clear" ? CircleCheck : state === "found" ? CircleX : CircleHelp}
          size={14}
        />
      </span>
      <div class="od-agents-what">
        <span>{`${toolWords(tool, false) ?? tool}: ${checkOutcome(check)}`}</span>
        {[...notes, ...(by === null ? [] : [`By ${by}`])].map((note) => (
          <span key={note} class="od-agents-detail">
            {note}
          </span>
        ))}
      </div>
    </li>
  );
}

function checkOutcome({ result }: AgentCheck): string {
  if (result.state === "unavailable") return `not available (${result.reason})`;
  if (result.findings === null) return "done";
  if (result.findings === 0) return "nothing found";
  return result.findings === 1 ? "1 finding" : `${result.findings} findings`;
}

/** What a check looked at, and what it left out: nothing found is of that alone. */
function checkNotes(doc: Document, { nodeIds, board, modes, widths, result }: AgentCheck) {
  const shownModes = modes.length > 0 ? modes : doc.tokens.modes.slice(0, 1);
  const about = [
    ...(nodeIds.includes(board) ? [] : [nodeIds.length === 1 ? "One layer" : "Some layers"]),
    ...(doc.tokens.modes.length > 1 ? [shownModes.join(", ")] : []),
    ...(widths.length > 0 ? [`${widths.join(", ")} px wide`] : []),
  ];
  if (result.state === "unavailable") return about.length === 0 ? [] : [about.join(" · ")];
  const { filtered, skipped, notChecked, fontsLate } = result;
  return [
    ...(about.length === 0 ? [] : [about.join(" · ")]),
    ...(filtered > 0 ? [`${filtered} less severe left out`] : []),
    ...(skipped.length > 0 ? [`Not asked for: ${skipped.join(", ")}`] : []),
    ...(notChecked.length > 0 ? [`Could not check: ${notChecked.join(", ")}`] : []),
    ...(fontsLate ? ["Another font stood for one still downloading"] : []),
  ];
}

/** Tells a request of a board from every other of the design. */
function keyOf({ agent, board, key }: AgentRequest): string {
  return JSON.stringify([agent, board, key.kind, key.kind === "change" ? key.revision : key.id]);
}

/** The groups, the one changed last first. */
function groupsOf(work: DocumentWork, calls: readonly AgentCall[]): Group[] {
  const groups = new Map<string, Group>();
  const at = (agent: string, board: NodeId | null) => {
    const key = JSON.stringify([agent, board]);
    const group = groups.get(key) ?? { key, agent, board, requests: [], failures: [] };
    groups.set(key, group);
    return group;
  };
  for (const request of work.requests) at(request.agent, request.board).requests.push(request);
  for (const { call: id, agent, board } of work.failures) {
    const call = calls.find((each) => each.id === id);
    if (call !== undefined) at(agent, board).failures.push(call);
  }
  // Checked, and changed by none: who looked at it has it.
  const boards = new Set([...groups.values()].map(({ board }) => board));
  for (const { agent, board } of work.checks) if (!boards.has(board)) at(agent, board);
  return [...groups.values()];
}

function boardName(doc: Document, board: NodeId | null): string {
  if (board === null) return "Pages, tokens and notes";
  return Object.hasOwn(doc.nodes, board) ? nodeNameIn(doc, board) : "A deleted board";
}

/** What a request asked, in the words of who asked when there are some. */
function requestTitle(
  doc: Document,
  { key, calls: made }: AgentRequest,
  calls: readonly AgentCall[],
): string {
  if (key.kind === "comment") {
    const text = Object.hasOwn(doc.comments, key.id) ? doc.comments[key.id]!.text : null;
    if (text === null) return "For a deleted comment";
    return `“${text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH)}…` : text}”`;
  }
  if (key.kind === "transaction") return "Applied as one step";
  const tool = calls.find(({ id }) => made.includes(id))?.tool;
  return (tool === undefined ? null : toolWords(tool, false)) ?? "Changed the design";
}

/** Something worth saying aloud: `state` is what is said of `key`, once. */
type News = { key: string; state: string; text: string };

/**
 * What to say aloud of what came since the panel opened: a request saved, undone, or that could not
 * be saved, a check, a call that failed. Each once: more changes for a request already said to be
 * saved are not told again. What was there when the panel opened is there to be read.
 */
function useAnnouncement(
  doc: Document,
  opening: string | null,
  work: DocumentWork | undefined,
  calls: readonly AgentCall[],
  known: boolean,
): string {
  const last = useRef<{ opening: string | null; told: Map<string, string>; said: string } | null>(
    null,
  );
  // Before the server first answered, nothing is known, which is not that there is nothing.
  if (!known) return last.current?.said ?? "";
  const news = work === undefined ? [] : newsOf(doc, work, calls);
  if (last.current?.opening !== opening) {
    const told = new Map(news.map(({ key, state }) => [key, state]));
    last.current = { opening, told, said: "" };
  }
  const { told } = last.current as NonNullable<typeof last.current>;
  const fresh = news.filter(({ key, state }) => told.get(key) !== state);
  if (fresh.length > 0) {
    for (const { key, state } of fresh) told.set(key, state);
    const texts = fresh.slice(0, MAX_SAID).map(({ text }) => text);
    const more = fresh.length - texts.length;
    last.current!.said = [...texts, ...(more > 0 ? [`And ${more} more.`] : [])].join(" ");
  }
  return last.current!.said;
}

function newsOf(doc: Document, work: DocumentWork, calls: readonly AgentCall[]): News[] {
  const news: News[] = [];
  for (const request of work.requests) {
    const { agent, board, changes, undone, saved } = request;
    const state = undone === changes ? "undone" : saved;
    // Not over yet: it is said once it is.
    if (state === "pending") continue;
    const text = {
      undone: `${agent}'s changes to ${boardName(doc, board)} were undone.`,
      saved: `${agent} changed ${boardName(doc, board)}, saved.`,
      failed: `${agent}'s changes to ${boardName(doc, board)} could not be saved.`,
    }[state];
    news.push({ key: `request ${keyOf(request)}`, state, text });
  }
  for (const check of work.checks) {
    const what = toolWords(check.tool, false) ?? check.tool;
    const text = `${what} of ${boardName(doc, check.board)}: ${checkOutcome(check)}.`;
    // One that could not look is a call that failed, which it is still told as once it is retired.
    const failed = check.result.state === "unavailable";
    const key = failed ? `call ${check.call}` : `check ${check.call} ${check.board}`;
    news.push({ key, state: "", text });
  }
  const checked = new Set(work.checks.map(({ call }) => call));
  const named = new Set([
    ...work.requests.flatMap((request) => request.calls),
    ...work.failures.map(({ call }) => call),
  ]);
  for (const { id, agent, tool, failure } of calls) {
    if (failure === null || !named.has(id) || checked.has(id)) continue;
    news.push({ key: `call ${id}`, state: "", text: `A call of ${agent} failed: ${tool}.` });
  }
  return news;
}
