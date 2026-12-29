import { readNotes } from "../notes.ts";
import type { Patch } from "../patch.ts";
import { type Command, readObject } from "./contract.ts";

export type SetNotesInput = { text: string };
export type SetNotesOutput = Record<string, never>;

/** Replaces the project notes whole; an empty text, or one of spaces only, leaves none. */
export const setNotes: Command<SetNotesInput, SetNotesOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["text"], []);
    if (!fields.ok) return fields;
    const read = readNotes(fields.value.text);
    return read.ok ? { ok: true, value: { text: read.notes } } : read;
  },
  compute(doc, { text }) {
    const before = doc.meta.notes ?? "";
    const path = ["meta", "notes"];
    const patches: Patch[] =
      text === before
        ? []
        : text === ""
          ? [{ op: "remove", path }]
          : [{ op: before === "" ? "add" : "update", path, value: text }];
    return { ok: true, patches, output: {} };
  },
};
