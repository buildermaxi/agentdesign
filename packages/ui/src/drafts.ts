/**
 * Text typed in a field of the panels that Enter or a blur would commit. A hold (a close, a quit,
 * an export, a save asked by the main process) commits it too, before the document is saved: the
 * human sees it in the field, so it is part of what they expect on disk (#236).
 */
export type Draft = {
  /**
   * Commits what was typed, if anything, to what the field stood for when typing began. Returns
   * why the field still holds text the document does not have (a refused value), `null` otherwise.
   */
  settle(): string | null;
  /** Raw input still held by the field, including an empty or refused value. */
  pending(): string | null;
};

const drafts = new WeakMap<Element, Draft>();

/** Registers `field`'s draft; the function returned forgets it. */
export function keepDraft(field: Element, draft: Draft): () => void {
  drafts.set(field, draft);
  return () => {
    if (drafts.get(field) === draft) drafts.delete(field);
  };
}

export type PendingField = {
  label: string;
  text: string;
  /** What it is about, when that is not what the person has selected; empty: nothing to name. */
  target?: string;
  /** Another one each time its text changed, when what is said of its refusal does not tell. */
  revision?: number;
};

/** Read without committing. A new editor may already own the document. */
export function pendingFields(root: ParentNode): PendingField[] {
  return [...root.querySelectorAll("input, textarea")].flatMap((field) => {
    const text = drafts.get(field)?.pending() ?? null;
    return text === null ? [] : [{ label: field.getAttribute("aria-label") ?? "Field", text }];
  });
}

/**
 * Commits the drafts of the fields under `root`. Returns what remains that the document does not
 * have: one line per field, empty when nothing does.
 */
export function settleDrafts(root: ParentNode): string[] {
  return [...root.querySelectorAll("input, textarea")].flatMap((field) => {
    const left = drafts.get(field)?.settle() ?? null;
    return left === null ? [] : [left];
  });
}
