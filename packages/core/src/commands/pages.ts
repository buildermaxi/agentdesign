import { isValidName, type Page, type PageId } from "../document.ts";
import type { Patch } from "../patch.ts";
import { keyBetween, type SortKey } from "../sort-key.ts";
import { childrenIndex, getPages } from "../tree.ts";
import { missingPage } from "../unknown-ids.ts";
import {
  clampIndex,
  type Command,
  type IndexDiagnostic,
  invalid,
  readIndex,
  readObject,
  withDiagnostics,
} from "./contract.ts";
import { removeNodes, subtreeIds } from "./subtree.ts";

export type RenamePageInput = { pageId: PageId; name: string };
export type RenamePageOutput = Record<string, never>;

/** Renames a page. No patch when the name does not change. */
export const renamePage: Command<RenamePageInput, RenamePageOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["pageId", "name"], []);
    if (!fields.ok) return fields;
    const { pageId, name } = fields.value;
    if (typeof pageId !== "string") return invalid("`pageId` must be an ID.");
    if (!isValidName(name)) {
      return invalid("`name` must be a non-empty string with no control character.");
    }
    return { ok: true, value: { pageId, name } };
  },
  compute(doc, { pageId, name }) {
    const missing = missingPage(doc, pageId);
    if (missing !== undefined) return missing;
    const patches: Patch[] =
      (doc.pages[pageId] as Page).name === name
        ? []
        : [{ op: "update", path: ["pages", pageId, "name"], value: name }];
    return { ok: true, patches, output: {} };
  },
};

export type DeletePageInput = { pageId: PageId };
export type DeletePageOutput = {
  /** How many nodes were removed with the page, artboards and their descendants. */
  deletedCount: number;
};

/**
 * Deletes a page and every node on it: a `remove` in `nodes` and in `relations` per node, then one
 * in `pages`. One command, so one history entry, whose inverse restores them all with the same IDs,
 * parents and sort keys. The last page may be deleted: a document with no page is valid.
 */
export const deletePage: Command<DeletePageInput, DeletePageOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["pageId"], []);
    if (!fields.ok) return fields;
    const { pageId } = fields.value;
    if (typeof pageId !== "string") return invalid("`pageId` must be an ID.");
    return { ok: true, value: { pageId } };
  },
  compute(doc, { pageId }) {
    const missing = missingPage(doc, pageId);
    if (missing !== undefined) return missing;
    const children = childrenIndex(doc);
    const removed = subtreeIds(children, children.get(pageId) ?? []);
    const patches = removeNodes(removed);
    patches.push({ op: "remove", path: ["pages", pageId] });
    return { ok: true, patches, output: { deletedCount: removed.length } };
  },
};

export type MovePageInput = { pageId: PageId; index: number };
/** `diagnostics` only when `index` was past the end. */
export type MovePageOutput = { diagnostics?: IndexDiagnostic[] };

/**
 * Puts a page at `index` among the pages, counted without it. Only its `sortKey` changes, and not
 * at all when the page is already there.
 */
export const movePage: Command<MovePageInput, MovePageOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["pageId", "index"], []);
    if (!fields.ok) return fields;
    const { pageId } = fields.value;
    if (typeof pageId !== "string") return invalid("`pageId` must be an ID.");
    const index = readIndex(fields.value.index);
    if (!index.ok) return index;
    if (index.value === undefined) return invalid("`index` must be a non-negative integer.");
    return { ok: true, value: { pageId, index: index.value } };
  },
  compute(doc, { pageId, index: requested }) {
    const missing = missingPage(doc, pageId);
    if (missing !== undefined) return missing;
    const pages = getPages(doc);
    const others = pages.filter((id) => id !== pageId);
    const count = others.length;
    const { index, diagnostics } = clampIndex(
      requested,
      count,
      `there ${count === 1 ? "is 1 other page" : `are ${count} other pages`}`,
    );
    const output = withDiagnostics({}, diagnostics);
    if (pages.indexOf(pageId) === index) return { ok: true, patches: [], output };
    const keyAt = (position: number): SortKey | null => {
      const id = others[position];
      return id === undefined ? null : (doc.pages[id] as Page).sortKey;
    };
    const sortKey = keyBetween(keyAt(index - 1), keyAt(index));
    return {
      ok: true,
      patches: [{ op: "update", path: ["pages", pageId, "sortKey"], value: sortKey }],
      output,
    };
  },
};
