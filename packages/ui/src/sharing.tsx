/** @jsxImportSource preact */
import type { Document, SyncDraft, SyncOutcomeReason } from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { Button } from "./controls.tsx";
import type { PendingField } from "./drafts.ts";
import { type OverlapActions, OverlapChoice } from "./overlap-choice.tsx";
import { draftTexts, type OverlapShown, overlapText } from "./overlap-words.ts";

export type FieldDraft = PendingField & { id: number; target: string };

/**
 * What a page says of the others who have its design (#267): that another view edits it, with the
 * way to edit here instead, and what the person made that the design did not take. Over the design,
 * as long as it is true: none of it goes away by itself.
 */
export type Sharing = {
  /** Who edits the design in place of this view; `null` when it does, or never may. */
  editor: "other" | "nobody" | null;
  /** What was not taken, the first one made first. */
  drafts: readonly SyncDraft[];
  /** A field lost its editor before its value could become a command. */
  fields: readonly FieldDraft[];
  /** The document of now is there: until then, the server refuses again what is made again. */
  live: boolean;
  /** Why the first one could not be made again just now. */
  problem: string | null;
  /** The first one, when someone else changed the same thing: `null` otherwise. */
  overlap: (OverlapShown & { doc: Document }) | null;
};

export type SharingActions = OverlapActions & {
  /** Goes to the layer both changed, where the choice is. */
  showOverlap(): void;
  edit(): void;
  again(n: number): void;
  discard(ns: readonly number[]): void;
  discardField(id: number): void;
  copy(text: string): void;
};

/** The most characters of a text shown: the whole of it is copied. */
const SHOWN_CHARS = 120;
const excerpt = (text: string) =>
  text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text;

const WHY: Readonly<Partial<Record<SyncOutcomeReason, string>>> = {
  conflict: "Someone else changed the same thing first, so a change of yours was not made.",
  "not-editing": "Another view took over before a change of yours was made.",
  "expired-generation": "The file was read again before a change of yours was made.",
  uncertain:
    "The server never said whether it made a change of yours. Look at the design before you " +
    "make it again.",
};

export function SharingBar(props: { sharing: ReadonlySignal<Sharing>; actions: SharingActions }) {
  const { editor, drafts, fields, live, problem, overlap } = props.sharing.value;
  const { actions } = props;
  const [draft] = drafts;
  const [field] = fields;
  const text = draft === undefined ? "" : draftTexts(draft).join("\n");
  return (
    // Always there: a reader hears only of what changes in a region it knows.
    <div
      class="od-sharing"
      role="status"
      onKeyDown={(event) => {
        // On one of its buttons, Enter is not the canvas's, which would edit the text selected there.
        if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
      }}
    >
      {editor === null ? null : (
        <div class="od-sharing-row">
          <span class="od-sharing-text">
            {editor === "other"
              ? "Another view is editing this design: this one follows it."
              : "This view follows the design, and no other one edits it."}
          </span>
          <Button onClick={actions.edit}>Edit here</Button>
        </div>
      )}
      {field === undefined ? null : (
        <div class="od-sharing-row">
          <span class="od-sharing-text">
            Unsaved {field.label} edit{field.target && ` on ${field.target}`}
            <span class="od-sharing-draft">
              {field.text.trim() === "" ? "(empty)" : excerpt(field.text)}
            </span>
          </span>
          {fields.length > 1 && <span class="od-sharing-count">1 of {fields.length}</span>}
          {field.text !== "" && <Button onClick={() => actions.copy(field.text)}>Copy text</Button>}
          <Button onClick={() => actions.discardField(field.id)}>Discard</Button>
        </div>
      )}
      {draft === undefined ? null : overlap !== null ? (
        <div class="od-sharing-row">
          {overlap.isAtLayer ? (
            <span class="od-sharing-text">{overlapText(overlap.doc, overlap)}</span>
          ) : (
            <OverlapChoice
              doc={overlap.doc}
              of={overlap}
              actions={actions}
              disabled={overlap.disabled}
              problem={overlap.problem}
            />
          )}
          {drafts.length === 1 ? null : <span class="od-sharing-count">1 of {drafts.length}</span>}
          {text === "" ? null : <Button onClick={() => actions.copy(text)}>Copy my text</Button>}
          {overlap.isAtLayer ? <Button onClick={actions.showOverlap}>Show both</Button> : null}
          {drafts.length === 1 ? null : (
            <Button onClick={() => actions.discard(drafts.map(({ n }) => n))}>Discard all</Button>
          )}
        </div>
      ) : (
        <div class="od-sharing-row">
          <span class="od-sharing-text">
            {WHY[draft.refusal.reason] ??
              `A change of yours was not made: ${draft.refusal.message}`}
            {text === "" ? null : <span class="od-sharing-draft">{excerpt(text)}</span>}
            {problem === null ? null : (
              <span class="od-sharing-problem">It could not be made again: {problem}</span>
            )}
          </span>
          {drafts.length === 1 ? null : <span class="od-sharing-count">1 of {drafts.length}</span>}
          {text === "" ? null : <Button onClick={() => actions.copy(text)}>Copy text</Button>}
          <Button disabled={editor !== null || !live} onClick={() => actions.again(draft.n)}>
            Make it again
          </Button>
          <Button onClick={() => actions.discard([draft.n])}>Discard</Button>
          {drafts.length === 1 ? null : (
            <Button onClick={() => actions.discard(drafts.map(({ n }) => n))}>Discard all</Button>
          )}
        </div>
      )}
    </div>
  );
}
