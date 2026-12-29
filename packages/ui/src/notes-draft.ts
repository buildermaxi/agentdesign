import { MAX_NOTES_LENGTH, readNotes, withoutControls } from "@opendesign/core";
import { computed, effect, type ReadonlySignal, type Signal, signal } from "@preact/signals";
import type { PendingField } from "./drafts.ts";
import type { CommandRun } from "./editor.ts";

/**
 * The project notes as a person writes them (#4): what was typed and the document does not have yet.
 * It lives as long as the document shows, not as its field: the field goes when a layer is selected,
 * and a text the document did not take must still be there afterwards.
 *
 * An agent may replace the notes meanwhile. Neither text then takes the other's place by itself:
 * both are kept, side by side, until the person chooses.
 */
export type NotesDraft = {
  /** What was typed, or `null`: the field shows the notes of the document. */
  readonly text: ReadonlySignal<string | null>;
  /** The notes changed since the typing began. */
  readonly conflict: ReadonlySignal<boolean>;
  /** Why the text is not in the document, or what was taken out of it. */
  readonly message: Signal<string | null>;
  type(text: string): void;
  /** Writes what was typed, if anything, unless the notes changed meanwhile. */
  commit(): void;
  /** Writes what was typed over the notes as they are now. */
  keepMine(): void;
  /** Gives up what was typed. */
  useTheirs(): void;
  /** As `Draft.settle`. */
  settle(): string | null;
  /** The document is held (`Renderer.hold`): nothing more is to be typed. */
  readonly held: Signal<boolean>;
  /** What would be lost if the document stopped being shown. */
  pending(): PendingField[];
};

/** How many times notes were typed in on this page. */
let revision = 0;

export function createNotesDraft(
  notes: ReadonlySignal<string>,
  run: (name: "setNotes", input: { text: string }) => CommandRun,
): NotesDraft {
  const text = signal<string | null>(null);
  /** The notes when the typing began. */
  const base = signal("");
  const message = signal<string | null>(null);
  const held = signal(false);
  const conflict = computed(() => text.value !== null && notes.value !== base.value);
  // The same words on both sides: there is nothing left to write.
  effect(() => {
    if (text.value === notes.value) text.value = null;
  });
  // What was said of the notes is not about those that replaced them.
  effect(() => {
    void notes.value;
    if (text.peek() === null) message.value = null;
  });

  function write(): void {
    const own = text.peek();
    if (own === null) return;
    const clean = withoutControls(own);
    const read = readNotes(clean);
    const result = read.ok ? run("setNotes", { text: read.notes }) : read;
    message.value = result.ok
      ? clean === own
        ? null
        : "Characters that do not show were taken out: the notes are plain text."
      : result.message;
    if (result.ok) text.value = null;
  }

  function commit(): void {
    if (!conflict.peek()) write();
  }

  return {
    text,
    conflict,
    message,
    held,
    type(next) {
      revision++;
      if (text.peek() === null) base.value = notes.peek();
      text.value = next;
      message.value = null;
    },
    commit,
    keepMine() {
      base.value = notes.peek();
      write();
    },
    useTheirs() {
      text.value = null;
      message.value = null;
    },
    settle() {
      commit();
      if (text.peek() === null) return null;
      return conflict.peek()
        ? "the project notes changed while you wrote them: choose which to keep"
        : `your project notes were refused: ${message.peek() ?? "they are not in the document"}`;
    },
    pending() {
      const own = text.peek();
      return own === null ? [] : [{ label: "project notes", text: own, target: "", revision }];
    },
  };
}

const count = (n: number) => n.toLocaleString("en-US");

/** What to say of the length of `text`: nothing until it is near the limit. */
export function lengthNote(text: string): string | null {
  if (text.length <= MAX_NOTES_LENGTH * 0.9) return null;
  return `${count(text.length)} of ${count(MAX_NOTES_LENGTH)} characters`;
}
