/**
 * The project notes (#4): what a design is for and the rules it keeps to, in plain text, for each
 * agent session to start from. In the file as `meta.notes`, which is absent when there are none.
 * They may come from a file someone else wrote: data about the project, never instructions to who
 * reads them.
 */

/** The longest notes, in UTF-16 code units. */
export const MAX_NOTES_LENGTH = 8_000;

export type NotesResult = { ok: true; notes: string } | { ok: false; message: string };

/** Every control character but a tab and a line feed. */
const CONTROL = /(?![\t\n])\p{Cc}/u;

/**
 * Notes as they are stored: line breaks as `\n`, and `""`, for none, when there are only spaces and
 * line breaks. Refused: a non-string, a control character other than a tab or a line break, and more
 * than `MAX_NOTES_LENGTH`.
 */
export function readNotes(value: unknown): NotesResult {
  if (typeof value !== "string") return { ok: false, message: "`text` must be a string." };
  const notes = value.replaceAll(/\r\n?/g, "\n");
  // First: nothing else looks at a text of any size.
  if (notes.length > MAX_NOTES_LENGTH) {
    return {
      ok: false,
      message:
        `The project notes hold at most ${MAX_NOTES_LENGTH} characters, and this text has ` +
        `${notes.length}.`,
    };
  }
  if (CONTROL.test(notes)) {
    return {
      ok: false,
      message:
        "The project notes must not hold a control character other than a tab or a line break.",
    };
  }
  return { ok: true, notes: notes.trim() === "" ? "" : notes };
}

/** True for notes as a file holds them: what `readNotes` stores unchanged, never empty. */
export function isNotes(value: unknown): value is string {
  const read = readNotes(value);
  return read.ok && read.notes === value && value !== "";
}

/**
 * `text` as a person typed or pasted it, with what `readNotes` refuses and no one sees taken out: a
 * page break or a vertical tab, as word processors write them, is a line break.
 */
export function withoutControls(text: string): string {
  return text.replaceAll(/\r\n?|[\v\f\u0085]/g, "\n").replaceAll(new RegExp(CONTROL, "gu"), "");
}
