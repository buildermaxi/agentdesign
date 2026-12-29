import {
  type Author,
  type CommentChanges,
  type CommentId,
  commentsInOrder,
  type Document,
  HISTORY_LIMIT,
  isDetached,
  MAX_COMMENT_LENGTH,
  type NodeId,
  nodeNameIn,
  type PageId,
  repliesInOrder,
  type UndoConflict,
} from "@opendesign/core";
import {
  ArrowUp,
  Check,
  MessageCircle,
  RotateCcw,
  Trash2,
  Undo2,
  User,
  X,
  type LucideIcon,
} from "lucide-preact";
import { h, render } from "preact";
import { AgentAvatar } from "./agent-mark.tsx";
import { type Camera, type Rect, toScreen } from "./camera.ts";
import type { CommandRefusal, CommandRun } from "./editor.ts";
import { Icon } from "./icon.tsx";
import { OVERLAY_ATTRIBUTE } from "./palette.tsx";
import { artboardOf, pageOf } from "./selection.ts";
import { timeAgo } from "./time-ago.ts";

/**
 * The comments on the canvas: a pin at the top right corner of each commented node of the page
 * shown, and a row of pins at the top left for the comments whose node was deleted (detached).
 * A pin opens a panel to read the thread, reply, resolve, reopen or delete, and to undo what agents
 * changed for the comment; the comment tool opens it to write a new comment. Every write is the
 * human's. Read-only, the threads only open.
 */
export type CommentLayer = {
  /** Brings the pins and the open panel in line with the document and the page shown. */
  refresh(page: PageId | null): void;
  /** Places the pins where the camera shows their nodes now. */
  place(camera: Camera, boxes: ReadonlyMap<NodeId, Rect>): void;
  /**
   * `claimedBy` or `work` may say something else: the pins and the open thread show it, what is
   * typed stays.
   */
  stateChanged(): void;
  /** Opens the panel to write a new comment on node `nodeId`. */
  compose(nodeId: NodeId): void;
  /** Opens comment `id`'s thread; ignored for a comment the document lacks. */
  open(id: CommentId): void;
  /** Closes the panel, if open: a comment being written is dropped. */
  close(): void;
  /** True for a pin, the panel, or anything in them. */
  contains(target: Node | null): boolean;
  destroy(): void;
};

export type CommentLayerOptions = {
  /** Runs a command as the human: the app saves it and hands its patches back before returning. */
  runCommand(name: CommentCommand, input: unknown): CommandRun;
  /** The agent that claimed comment `id`, if one did: it is working on it. */
  claimedBy?: ((id: CommentId) => string | undefined) | undefined;
  /** What can still be undone of the changes made for comment `id` (#206). */
  work?: ((id: CommentId) => CommentWork) | undefined;
  /** Undoes them as the human, once the document's host answers. */
  undoWork?: ((id: CommentId) => Promise<UndoCommentRun>) | undefined;
  /** The threads are only read: nothing to reply, resolve, delete or undo with (#266). */
  readOnly?: boolean | undefined;
  /** Where the panel goes; over the canvas by default (tests of the canvas alone). */
  place?: ThreadPlace | undefined;
  /** Milliseconds: "5 min ago" counts from it. */
  now?: (() => number) | undefined;
};

/** The place of an open thread beside the canvas: `shown` tells whether it holds one. */
export type ThreadPlace = { element: HTMLElement; shown(open: boolean): void };

/**
 * `beforeOpen`: the file was opened with the comment in it. Changes made for it before are out of
 * this history, and the file does not say whether there were any.
 */
export type CommentWork = CommentChanges & { beforeOpen: boolean };

/**
 * The outcome of undoing a comment's changes, with what stood in the way when that is known.
 * `undone`: there was something left to undo.
 */
export type UndoCommentRun =
  | { ok: true; undone: boolean }
  | (CommandRefusal & { conflicts?: readonly UndoConflict[] | undefined });

/** The commands the comments run. */
export type CommentCommand = "addComment" | "replyToComment" | "resolveComment" | "deleteComment";

/** A pin's size, and the room between pins, in CSS pixels of the screen. */
export const PIN_PX = 28;
const PIN_GAP_PX = 4;
/** The detached pins' row: this far from the top left corner of what no panel floats over. */
const DETACHED_INSET_PX = 8;
/** What the person may press with a thread open: it stays, and so does what they typed. */
const KEEPS_THREAD = `[${OVERLAY_ATTRIBUTE}], .od-bars, .od-splitter, .od-agents-area, .od-agents-item`;
/** The longest preview of a comment in its pin's tooltip, in characters. */
const PREVIEW_LENGTH = 80;
/** The most things a refused undo names. */
const MAX_CONFLICTS_NAMED = 3;
/** The longest agent name shown: names are self-reported. */
const MAX_AUTHOR_LENGTH = 40;

/** What the panel shows: the thread of a comment, or a new comment being written on a node. */
type Anchor = { kind: "thread"; id: CommentId } | { kind: "new"; nodeId: NodeId };

export function createCommentLayer(
  viewport: HTMLElement,
  doc: Document,
  options: CommentLayerOptions,
): CommentLayer {
  const dom = viewport.ownerDocument;
  const readOnly = options.readOnly === true;
  const now = options.now ?? (() => Date.now());
  const layer = dom.createElement("div");
  layer.className = "od-comments";
  viewport.append(layer);

  const pins = new Map<CommentId, HTMLButtonElement>();
  /** Where each pin goes: on a node, or in the detached row (its place there). */
  const spots = new Map<CommentId, { node: NodeId } | { detached: number }>();
  let page: PageId | null = null;
  let anchor: Anchor | null = null;
  /** The comment whose changes the person undid here, until they said whether it is asked again. */
  let offered: CommentId | null = null;
  /** Its changes were seen gone: the host may tell so only after it answered the undo. */
  let offeredGone = false;

  const panel = dom.createElement("section");
  panel.className = "od-comment-panel";
  panel.hidden = true;
  const heading = dom.createElement("header");
  heading.className = "od-comment-head";
  const title = dom.createElement("h2");
  const remove = iconButton("Delete the comment", Trash2, () => deleteComment());
  heading.append(icon(MessageCircle), title);
  if (!readOnly) heading.append(remove);
  heading.append(iconButton("Close", X, () => close()));
  /** The node the thread is on, in its artboard. */
  const whereabouts = dom.createElement("p");
  whereabouts.className = "od-comment-place";
  const content = dom.createElement("div");
  content.className = "od-comment-content";
  const thread = dom.createElement("ol");
  thread.className = "od-comment-thread";
  const detachedNote = dom.createElement("p");
  detachedNote.className = "od-comment-note";
  detachedNote.textContent = "Its node was deleted: this comment is detached.";
  const claimNote = dom.createElement("p");
  claimNote.className = "od-comment-claim";
  claimNote.hidden = true;
  const workNote = dom.createElement("p");
  workNote.className = "od-comment-note od-comment-gone";
  workNote.hidden = true;
  const undoWork = button("Undo these changes", () => void undoChanges(), Undo2);
  undoWork.classList.add("od-comment-undo");
  undoWork.dataset.quiet = "";
  undoWork.title = "Undo what agents changed in the design for this comment, and nothing else";
  undoWork.hidden = true;
  /** Once its changes are undone, whether a comment still resolved is asked again. */
  const reopenOffer = dom.createElement("div");
  reopenOffer.className = "od-comment-reopen";
  reopenOffer.hidden = true;
  const reopenNote = dom.createElement("p");
  reopenNote.setAttribute("role", "status");
  const reopen = button("Reopen comment", () => answerOffer(true), RotateCcw);
  const decline = button("Leave it resolved", () => answerOffer(false), Check);
  decline.dataset.quiet = "";
  reopenOffer.append(reopenNote, reopen, decline);
  const field = dom.createElement("textarea");
  field.className = "od-comment-field";
  field.rows = 2;
  field.maxLength = MAX_COMMENT_LENGTH;
  const error = dom.createElement("p");
  error.className = "od-comment-error";
  error.setAttribute("role", "alert");
  error.hidden = true;
  const submit = iconButton("Send", ArrowUp, () => send());
  submit.classList.add("od-comment-send");
  const written = dom.createElement("div");
  written.className = "od-comment-written";
  written.append(field, submit);
  const resolve = button("Resolve thread", () => toggleResolved(), Check);
  resolve.classList.add("od-comment-resolve");
  const foot = dom.createElement("footer");
  foot.className = "od-comment-foot";
  foot.append(error, written, resolve);
  content.append(thread, claimNote, detachedNote);
  panel.append(heading, whereabouts, content);
  if (readOnly) panel.tabIndex = -1;
  else {
    content.append(undoWork, workNote, reopenOffer);
    panel.append(foot);
  }
  (options.place?.element ?? layer).append(panel);

  /** A button of the shared look (`controls.tsx`). */
  function button(label: string, run: () => void, of: LucideIcon): HTMLButtonElement {
    const element = dom.createElement("button");
    element.type = "button";
    element.className = "od-ui-button";
    const text = dom.createElement("span");
    text.className = "od-ui-button-label";
    text.textContent = label;
    element.append(icon(of), text);
    element.addEventListener("click", run);
    return element;
  }

  function iconButton(label: string, of: LucideIcon, run: () => void): HTMLButtonElement {
    const element = button("", run, of);
    element.lastElementChild!.remove();
    element.dataset.quiet = "";
    element.dataset.square = "";
    element.title = label;
    element.setAttribute("aria-label", label);
    return element;
  }

  function icon(of: LucideIcon): HTMLElement {
    const holder = dom.createElement("span");
    holder.className = "od-comment-icon";
    render(h(Icon, { of }), holder);
    return holder;
  }

  // The canvas never sees what happens in the panel or on a pin: no marquee, no pan, no zoom.
  for (const root of [layer, panel]) {
    for (const type of ["pointerdown", "mousedown", "dblclick", "wheel"]) {
      root.addEventListener(type, (event) => {
        if (event.target !== layer) event.stopPropagation();
      });
    }
    // Nor its keys: a Backspace on a focused button must not delete the canvas's selection.
    root.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    });
  }
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      // Enter sends, Shift+Enter starts a new line.
      event.preventDefault();
      send();
    }
  });
  /** A press anywhere else than the panel or a pin closes it: the design takes its place. */
  function onOutsidePress(event: Event): void {
    if (anchor === null) return;
    const target = event.target as Node | null;
    if (target !== null && (panel.contains(target) || isPin(target))) return;
    if ((target as Element | null)?.closest?.(KEEPS_THREAD)) return;
    close();
  }
  dom.addEventListener("pointerdown", onOutsidePress, true);

  function isPin(target: Node): boolean {
    for (const pin of pins.values()) if (pin.contains(target)) return true;
    return false;
  }

  function refresh(next: PageId | null): void {
    page = next;
    spots.clear();
    retireOffer();
    let detached = 0;
    for (const [id, comment] of commentsInOrder(doc)) {
      if (isDetached(doc, comment)) {
        spots.set(id, { detached: detached++ });
      } else if (page !== null && pageOf(doc, comment.node) === page) {
        spots.set(id, { node: comment.node });
      }
    }
    for (const [id, pin] of pins) {
      if (!spots.has(id)) {
        pin.remove();
        pins.delete(id);
      }
    }
    for (const [id, spot] of spots) {
      let pin = pins.get(id);
      if (pin === undefined) {
        pin = pinFor(id);
        pins.set(id, pin);
        layer.append(pin);
      }
      showPin(pin, id, "detached" in spot);
      if ("detached" in spot) {
        const along = DETACHED_INSET_PX + spot.detached * (PIN_PX + PIN_GAP_PX);
        // Set by the page as its panels change (`--od-canvas-left`).
        pin.style.left = `calc(var(--od-canvas-left, 0px) + ${along}px)`;
        pin.style.top = `${DETACHED_INSET_PX}px`;
        pin.hidden = false;
      }
    }
    if (anchor?.kind === "thread" && !spots.has(anchor.id)) close();
    else if (
      anchor?.kind === "new" &&
      (!Object.hasOwn(doc.nodes, anchor.nodeId) || pageOf(doc, anchor.nodeId) !== page)
    ) {
      close();
    } else if (anchor !== null) showPanel();
  }

  function pinFor(id: CommentId): HTMLButtonElement {
    const pin = dom.createElement("button");
    pin.type = "button";
    pin.className = "od-comment-pin";
    pin.dataset.odComment = id;
    // Placed by `place`, once the camera is known.
    pin.hidden = true;
    pin.addEventListener("click", () => {
      if (anchor?.kind !== "thread" || anchor.id !== id) open(id);
      // Open behind the Agents panel: it comes forward, as it was.
      else if (options.place?.element.hidden === true) bringForward();
      else close();
    });
    return pin;
  }

  /**
   * Who works on comment `id`, as the window says it, or `null`. Not on a resolved one: its claim
   * is over.
   */
  function claimText(id: CommentId): string | null {
    const agent = doc.comments[id]?.resolved === false ? options.claimedBy?.(id) : undefined;
    return agent === undefined ? null : `${shortName(agent)} is working on it`;
  }

  function showClaim(): void {
    const claim = anchor?.kind === "thread" ? claimText(anchor.id) : null;
    claimNote.textContent = claim ?? "";
    claimNote.hidden = claim === null;
  }

  /** Offers to undo the comment's changes while the history holds some, and says which are gone. */
  function showWork(): void {
    const work = anchor?.kind === "thread" ? options.work?.(anchor.id) : undefined;
    undoWork.hidden = work === undefined || work.entries === 0;
    const gone =
      work?.olderDropped === true
        ? `Changes made for this comment past the last ${HISTORY_LIMIT} steps`
        : work?.beforeOpen === true
          ? "Any changes made for this comment before the file was opened"
          : null;
    workNote.textContent = gone === null ? "" : `${gone} can no longer be undone here.`;
    workNote.hidden = gone === null;
  }

  /** Offers nothing more once the comment is open, or has changes again: by a redo, or new ones. */
  function retireOffer(): void {
    if (offered === null) return;
    const entries = options.work?.(offered).entries ?? 0;
    if (entries === 0) offeredGone = true;
    if (doc.comments[offered]?.resolved !== true || (offeredGone && entries > 0)) offered = null;
  }

  /** Offers to reopen the comment whose changes were just undone, while it is still resolved. */
  function showOffer(): void {
    const id = anchor?.kind === "thread" ? anchor.id : null;
    // Reopened by someone else meanwhile, it is offered no more (`refresh`).
    const shows = offered !== null && offered === id;
    const focused = reopenOffer.contains(dom.activeElement);
    // Said as it shows, not again at each change of the thread.
    const note = shows ? "Its changes were undone, and it is still resolved." : "";
    if (reopenNote.textContent !== note) reopenNote.textContent = note;
    reopenOffer.hidden = !shows;
    if (focused && !shows && !panel.hidden) field.focus();
  }

  function answerOffer(yes: boolean): void {
    const id = offered;
    // The command says it is reopened: no reply is written for the person.
    if (yes && id !== null && doc.comments[id]?.resolved === true) {
      if (refused(options.runCommand("resolveComment", { commentId: id, resolved: false }))) return;
    }
    offered = null;
    showOffer();
    if (!panel.hidden) field.focus();
  }

  function stateChanged(): void {
    for (const [id, pin] of pins) showPin(pin, id, "detached" in spots.get(id)!);
    showClaim();
    // Its button may go under the keys: they stay in the panel, not on the canvas's selection.
    const focused = dom.activeElement === undoWork;
    showWork();
    retireOffer();
    showOffer();
    if (focused && undoWork.hidden && !panel.hidden) field.focus();
  }

  function showPin(pin: HTMLButtonElement, id: CommentId, detached: boolean): void {
    const comment = doc.comments[id]!;
    const count = 1 + Object.keys(comment.replies).length;
    pin.textContent = String(count);
    const preview =
      comment.text.length > PREVIEW_LENGTH
        ? `${comment.text.slice(0, PREVIEW_LENGTH)}…`
        : comment.text;
    const state = comment.resolved ? " (resolved)" : detached ? " (detached)" : "";
    const claim = claimText(id);
    pin.title =
      `${authorName(comment.author)}: ${preview}${state}` + (claim === null ? "" : ` (${claim})`);
    pin.setAttribute("aria-label", `Comment by ${pin.title}`);
    pin.toggleAttribute("data-od-resolved", comment.resolved);
    pin.toggleAttribute("data-od-detached", detached);
    pin.toggleAttribute("data-od-claimed", claim !== null);
    pin.setAttribute("aria-expanded", String(anchor?.kind === "thread" && anchor.id === id));
  }

  function place(camera: Camera, boxes: ReadonlyMap<NodeId, Rect>): void {
    // Pins at the same corner (a node's, or nodes sharing their top right corner) go side by side.
    const taken = new Map<string, number>();
    for (const [id, spot] of spots) {
      if ("detached" in spot) continue;
      const pin = pins.get(id)!;
      const box = boxes.get(spot.node);
      if (box === undefined) {
        pin.hidden = true;
        continue;
      }
      const corner = toScreen(camera, { x: box.x + box.width, y: box.y });
      const key = `${Math.round(corner.x)},${Math.round(corner.y)}`;
      const rank = taken.get(key) ?? 0;
      taken.set(key, rank + 1);
      pin.hidden = false;
      pin.style.left = `${corner.x + rank * (PIN_PX + PIN_GAP_PX) - PIN_PX / 2}px`;
      pin.style.top = `${corner.y - PIN_PX / 2}px`;
    }
  }

  /** Fills the panel for its anchor: the thread, or nothing for a new comment. */
  function showPanel(): void {
    if (anchor === null) return;
    error.hidden = true;
    showClaim();
    showWork();
    showOffer();
    const fresh = anchor.kind === "new";
    const comment = anchor.kind === "new" ? null : doc.comments[anchor.id]!;
    const label = fresh ? "New comment" : "Comment";
    title.textContent = label;
    panel.setAttribute("aria-label", label);
    showPlace(anchor.kind === "new" ? anchor.nodeId : comment!.node);
    thread.replaceChildren(
      ...(comment === null
        ? []
        : [
            message(comment.author, comment.time, comment.text),
            ...repliesInOrder(comment).map(([, reply]) =>
              message(reply.author, reply.time, reply.text),
            ),
          ]),
    );
    detachedNote.hidden = comment === null || !isDetached(doc, comment);
    field.placeholder = fresh ? "Add a comment…" : "Write a reply…";
    field.setAttribute("aria-label", fresh ? "Comment" : "Reply");
    resolve.hidden = fresh;
    resolve.lastElementChild!.textContent =
      comment?.resolved === true ? "Reopen" : "Resolve thread";
    // A thread is there to be resolved; one that is has nothing left to ask for.
    resolve.dataset.variant = comment?.resolved === true ? "normal" : "primary";
    remove.hidden = fresh;
    for (const [id, pin] of pins) {
      pin.setAttribute("aria-expanded", String(anchor.kind === "thread" && id === anchor.id));
    }
    panel.hidden = false;
  }

  /** Says which node it is about, after its artboard: nothing for one that was deleted. */
  function showPlace(node: NodeId): void {
    const there = Object.hasOwn(doc.nodes, node);
    const artboard = there ? artboardOf(doc, node) : null;
    const names = there
      ? [...(artboard === null || artboard === node ? [] : [artboard]), node].map((id) =>
          nodeNameIn(doc, id),
        )
      : [];
    whereabouts.hidden = names.length === 0;
    whereabouts.title = names.join(" › ");
    whereabouts.replaceChildren(
      ...names.map((name) => {
        const part = dom.createElement("span");
        part.textContent = name;
        return part;
      }),
    );
  }

  function message(author: Author, time: string, text: string): HTMLLIElement {
    const item = dom.createElement("li");
    const meta = dom.createElement("div");
    meta.className = "od-comment-meta";
    const picture = dom.createElement("span");
    picture.className = "od-comment-picture";
    render(
      author.kind === "human"
        ? h("span", { class: "od-avatar", "data-kind": "human" }, h(Icon, { of: User }))
        : h(AgentAvatar, { size: 28 }),
      picture,
    );
    const name = dom.createElement("span");
    name.className = "od-comment-author";
    name.textContent = authorName(author);
    const when = dom.createElement("time");
    when.dateTime = time;
    when.title = shownTime(time);
    when.textContent = Number.isNaN(Date.parse(time)) ? time : timeAgo(time, now());
    meta.append(picture, name, " ", when);
    const body = dom.createElement("p");
    body.className = "od-comment-text";
    body.textContent = text;
    item.append(meta, body);
    return item;
  }

  function openAt(next: Anchor): void {
    anchor = next;
    field.value = "";
    showPanel();
    bringForward();
  }

  function bringForward(): void {
    options.place?.shown(true);
    (readOnly ? panel : field).focus();
  }

  function open(id: CommentId): void {
    if (!Object.hasOwn(doc.comments, id)) return;
    openAt({ kind: "thread", id });
  }

  function close(): void {
    if (anchor === null) return;
    anchor = null;
    field.value = "";
    for (const pin of pins.values()) pin.setAttribute("aria-expanded", "false");
    // The keys go back to the canvas.
    const focused = dom.activeElement;
    if (panel.contains(focused)) (focused as HTMLElement).blur();
    panel.hidden = true;
    options.place?.shown(false);
  }

  /** Shows why a write was refused; the panel stays as it was, with what was typed. */
  function refused(result: CommandRun): boolean {
    if (result.ok) return false;
    showError(result.message);
    return true;
  }

  function showError(why: string): void {
    error.textContent = why;
    error.hidden = false;
  }

  /** The thread whose changes are being undone: asked for once, however often it is pressed. */
  let undoing: CommentId | null = null;

  async function undoChanges(): Promise<void> {
    if (anchor?.kind !== "thread" || options.undoWork === undefined || undoing !== null) return;
    const { id } = anchor;
    undoing = id;
    const result = await options.undoWork(id);
    undoing = null;
    // Asked where it was undone, once they are back there too.
    if (result.ok && result.undone && doc.comments[id]?.resolved === true) {
      offered = id;
      offeredGone = false;
      retireOffer();
    }
    // The person went on to another thread, or closed this one: it says nothing there.
    if (anchor?.kind !== "thread" || anchor.id !== id) return;
    if (!result.ok) {
      const { conflicts } = result;
      showError(conflicts === undefined ? result.message : conflictText(doc, conflicts));
      return;
    }
    // Its button is gone: the keys stay in the panel, not on the canvas's selection.
    showWork();
    showOffer();
    if (!panel.hidden) (reopenOffer.hidden ? field : reopen).focus();
  }

  function send(): void {
    if (anchor === null) return;
    if (anchor.kind === "new") {
      const result = options.runCommand("addComment", { nodeId: anchor.nodeId, text: field.value });
      if (refused(result) || !result.ok) return;
      // The new comment's thread, open to a reply.
      const { commentId } = result.output as { commentId: CommentId };
      open(commentId);
      return;
    }
    const result = options.runCommand("replyToComment", {
      commentId: anchor.id,
      text: field.value,
    });
    if (refused(result)) return;
    field.value = "";
  }

  function toggleResolved(): void {
    if (anchor?.kind !== "thread") return;
    const comment = doc.comments[anchor.id];
    if (comment === undefined) return;
    refused(
      options.runCommand("resolveComment", { commentId: anchor.id, resolved: !comment.resolved }),
    );
  }

  function deleteComment(): void {
    if (anchor?.kind !== "thread") return;
    const id = anchor.id;
    if (!refused(options.runCommand("deleteComment", { commentId: id }))) close();
  }

  return {
    refresh,
    place,
    stateChanged,
    compose(nodeId) {
      if (readOnly || !Object.hasOwn(doc.nodes, nodeId)) return;
      openAt({ kind: "new", nodeId });
    },
    open,
    close,
    contains: (target) =>
      target !== null && ((target !== layer && layer.contains(target)) || panel.contains(target)),
    destroy() {
      dom.removeEventListener("pointerdown", onOutsidePress, true);
      close();
      panel.remove();
      layer.remove();
    },
  };
}

/** Why the changes made for a comment were not undone, in the window's words: no ID. */
function conflictText(doc: Document, conflicts: readonly UndoConflict[]): string {
  const names = [...new Set(conflicts.map((conflict) => targetName(doc, conflict)))];
  const more = names.length - MAX_CONFLICTS_NAMED;
  const named =
    names.slice(0, MAX_CONFLICTS_NAMED).join(", ") + (more > 0 ? ` and ${more} more` : "");
  const who = [...new Set(conflicts.flatMap(({ by }) => by.map(authorName)))].join(", ");
  return (
    `Nothing was undone: ${named} changed again since${who === "" ? "" : ` (${who})`}, and undoing ` +
    "would take that back too."
  );
}

function targetName(doc: Document, target: UndoConflict): string {
  switch (target.kind) {
    case "node":
      return Object.hasOwn(doc.nodes, target.id)
        ? `“${nodeNameIn(doc, target.id)}”`
        : "a deleted layer";
    case "page":
      return Object.hasOwn(doc.pages, target.id)
        ? `page “${doc.pages[target.id]!.name}”`
        : "a deleted page";
    case "token":
      return `token ${target.id}`;
    case "comment":
      return "a comment";
    case "modes":
      return "the token modes";
    case "notes":
      return "the project notes";
    case "document":
      return "the document";
  }
}

/** Who wrote a comment, as the window shows it. */
export function authorName(author: Author): string {
  return author.kind === "human" ? "You" : shortName(author.id);
}

function shortName(agent: string): string {
  return agent.length > MAX_AUTHOR_LENGTH ? `${agent.slice(0, MAX_AUTHOR_LENGTH)}…` : agent;
}

/** A comment's time in the user's locale, to the minute. */
function shownTime(time: string): string {
  const date = new Date(time);
  return Number.isNaN(date.getTime())
    ? time
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}
