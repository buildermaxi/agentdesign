import { describe, expect, test } from "bun:test";
import {
  type Author,
  createDocument,
  createSession,
  MAX_NOTES_LENGTH,
  openDocument,
  readNotes,
  serializeDocument,
  withoutControls,
} from "../src/index.ts";
import { workspace } from "./helpers.ts";

const human: Author = { kind: "human" };
const agent: Author = { kind: "agent", id: "a" };

function bench() {
  const session = createSession({ document: createDocument(), sessionSuffix: "n" });
  let time = 0;
  const set = (text: unknown, author: Author = human) =>
    session.execute("setNotes", { text }, { author, time: (time += 1000) });
  const undoAuthor = (author: Author) => session.undoAuthor({ author, time: (time += 1000) });
  return { session, set, undoAuthor, notes: () => session.document.meta.notes };
}

describe("project notes", () => {
  test("keep their text, with `\\n` line breaks; only spaces and line breaks are none", () => {
    expect(readNotes("  Tone: calm\r\n\t- no gradients\r\n")).toEqual({
      ok: true,
      notes: "  Tone: calm\n\t- no gradients\n",
    });
    for (const none of ["", " \r\n\t"]) expect(readNotes(none)).toEqual({ ok: true, notes: "" });
  });

  test("refuse a control character, a text too long and what is no text, and say why", () => {
    for (const text of ["a\0", "a\u000bb", "a\fb", "\u001b[0m", "a\u007f", "a\u009b"]) {
      expect(readNotes(text)).toMatchObject({
        ok: false,
        message: expect.stringContaining("control character"),
      });
    }
    // In UTF-16 code units: an emoji is two. A `\r\n` is stored as one.
    const longest = "🎨".repeat(MAX_NOTES_LENGTH / 2);
    expect(readNotes(longest)).toEqual({ ok: true, notes: longest });
    expect(readNotes("\r\n".repeat(10) + "x".repeat(MAX_NOTES_LENGTH - 10)).ok).toBe(true);
    expect(readNotes(`${longest}x`)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/8000.*8001/),
    });
    expect(readNotes(3).ok).toBe(false);
  });

  test("typed or pasted, lose what no one sees and nothing else", () => {
    expect(withoutControls("One\r\ntwo\vthree\ffour\u0085five\tsix\0\u001b\u009b é🎨")).toBe(
      "One\ntwo\nthree\nfour\nfive\tsix é🎨",
    );
    expect(readNotes(withoutControls("a\0\r\nb\u007f"))).toEqual({ ok: true, notes: "a\nb" });
  });

  test("survive a save, a reopen, an undo and a redo", () => {
    const { session, set, notes } = bench();
    const empty = serializeDocument(session.document);
    set("Calm.\nThe primary button is black.");
    set("Bold.");
    const opened = openDocument(session.serialize());
    if (!opened.ok) throw new Error(opened.message);
    expect(opened.document.meta).toEqual({ notes: "Bold." });
    expect(session.serialize()).toBe(serializeDocument(session.document));

    session.undo();
    expect(notes()).toBe("Calm.\nThe primary button is black.");
    session.undo();
    expect(session.serialize()).toBe(empty);
    session.redo();
    session.redo();
    expect(notes()).toBe("Bold.");
  });

  test("set as they are change nothing; an empty text leaves none in the file", () => {
    const { session, set } = bench();
    expect(set("")).toMatchObject({ ok: true, patches: [] });
    set("Calm.");
    expect(set("Calm.")).toMatchObject({ ok: true, patches: [] });
    expect(set(" \n")).toMatchObject({ ok: true, patches: [{ op: "remove" }] });
    expect(session.document.meta).toEqual({});
  });

  test("a refused text changes nothing", () => {
    const w = workspace();
    w.ok("setNotes", { text: "Calm." });
    for (const input of [{ text: "x".repeat(MAX_NOTES_LENGTH + 1) }, { text: "\0" }, {}, null]) {
      w.rejected("setNotes", input, "invalid-input");
    }
    expect(w.doc.meta.notes).toBe("Calm.");
  });
});

describe("an undo of an author's notes", () => {
  test("says that it removed, restored or changed them", () => {
    const { set, undoAuthor, notes } = bench();
    set("Calm.", agent);
    expect(undoAuthor(agent)).toMatchObject({
      ok: true,
      changes: [{ kind: "notes", change: "removed" }],
    });
    set("Mine.");
    set("Theirs.", agent);
    expect(undoAuthor(agent)).toMatchObject({ changes: [{ kind: "notes", change: "changed" }] });
    set("", agent);
    expect(undoAuthor(agent)).toMatchObject({ changes: [{ kind: "notes", change: "restored" }] });
    expect(notes()).toBe("Mine.");
  });

  test("is a conflict once someone else changed them, and leaves their text", () => {
    const { set, undoAuthor, notes } = bench();
    set("Theirs.", agent);
    set("Mine.");
    expect(undoAuthor(agent)).toMatchObject({
      ok: false,
      reason: "conflict",
      message: expect.stringContaining("the project notes"),
      conflicts: [{ kind: "notes", by: [human] }],
    });
    expect(notes()).toBe("Mine.");
  });
});
