import { canonicalJson, type Document, type JsonValue } from "@opendesign/core";
import { createHash } from "node:crypto";

/**
 * Takes out of what a host answers the values that differ from one run to the next by design, and
 * nothing else: two hosts that behave the same then give the same record. The host's clock, version
 * and own words are taken out in `host-trace.ts`.
 */
export type Normalizer = {
  /** Learns the IDs, the transaction and the feed of a reply, before anything of it is recorded. */
  learn(value: unknown): void;
  /** Learns the IDs of a document. */
  learnDocument(document: Document): void;
  /** `value` with its folders, IDs, transaction IDs and cursors replaced, diff lists in ID order. */
  value(value: unknown): JsonValue;
  /** The document as its canonical JSON would be with the labels for suffixes. */
  document(document: Document): JsonValue;
};

/** The reply fields that hold IDs of the document or of its history. */
const ID_FIELDS: ReadonlySet<string> = new Set([
  "added",
  "checkpointId",
  "commentId",
  "deleted",
  "id",
  "nodeId",
  "nodeIds",
  "pageId",
  "removed",
  "replyId",
]);

/** An ID as `core` makes them: a counter, or a checkpoint's, then the suffix of its session. */
const ID = /^(?:checkpoint-)?[0-9a-z]+-([0-9a-z]+)$/;
/** What could be an ID in a text: replaced when it is one of those learned. */
const ID_IN_TEXT = /(?<![\w-])(?:checkpoint-)?[0-9a-z]+-[0-9a-z]+(?![\w-])/g;
/** A cursor of `wait_for_changes`: its feed, a UUID in the app, and the sequence, which is kept. */
const CURSOR = /^([0-9a-z-]+):(\d+)$/;

/**
 * `folders`: each folder of the host with the name it has in the record. The first that holds a path
 * names it, so a folder inside another comes before it.
 */
export function createNormalizer(folders: readonly (readonly [path: string, name: string])[]) {
  const suffixes = new Map<string, string>();
  /** Each ID learned, with its suffix's label. */
  const known = new Map<string, string>();
  const transactions = new Map<string, string>();
  const feeds = new Map<string, string>();

  /**
   * Suffixes are labelled in the order they are met, which is the order of the calls: two new ones
   * at once could come in either order, their IDs being sorted by a random suffix.
   */
  function learnIds(ids: Iterable<string>): void {
    const found = new Set<string>();
    const learned: [id: string, suffix: string][] = [];
    for (const id of ids) {
      const suffix = known.has(id) ? undefined : ID.exec(id)?.[1];
      if (suffix === undefined) continue;
      learned.push([id, suffix]);
      if (!suffixes.has(suffix)) found.add(suffix);
    }
    if (found.size > 1) throw new Error(`Two new ID suffixes at once: ${[...found].join(", ")}.`);
    for (const suffix of found) suffixes.set(suffix, `s${suffixes.size + 1}`);
    for (const [id, suffix] of learned) {
      known.set(id, `${id.slice(0, -suffix.length)}${suffixes.get(suffix)}`);
    }
  }

  function* idsIn(value: unknown): Generator<string> {
    if (Array.isArray(value)) {
      for (const each of value) yield* idsIn(each);
    } else if (typeof value === "object" && value !== null) {
      for (const [key, field] of Object.entries(value)) {
        if (!ID_FIELDS.has(key)) yield* idsIn(field);
        else for (const id of Array.isArray(field) ? field : [field]) yield* idIn(id);
      }
    }
  }
  function* idIn(value: unknown): Generator<string> {
    if (typeof value === "string") yield value;
    else yield* idsIn(value);
  }

  function text(from: string): string {
    let to = from;
    for (const [path, name] of folders) to = to.replaceAll(path, name);
    for (const [id, label] of transactions) to = to.replaceAll(id, label);
    // In one pass: a label may look like the ID of another session.
    return to.replaceAll(ID_IN_TEXT, (id) => known.get(id) ?? id);
  }

  function normalized(value: unknown, key?: string): JsonValue {
    if (typeof value === "string") {
      if (key !== "cursor" && key !== "since") return text(value);
      return value.replace(CURSOR, (cursor, feed: string, sequence: string) => {
        const label = feeds.get(feed);
        return label === undefined ? cursor : `${label}:${sequence}`;
      });
    }
    if (Array.isArray(value)) {
      const items = value.map((each) => normalized(each));
      return key !== undefined && DIFF_LISTS.has(key) ? inIdOrder(items) : items;
    }
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).flatMap(([name, field]) =>
          field === undefined ? [] : [[text(name), normalized(field, name)]],
        ),
      );
    }
    return value as JsonValue;
  }

  const normalizer: Normalizer = {
    learn(value) {
      learnIds(idsIn(value));
      const { transactionId: id, cursor } = (value ?? {}) as Record<string, unknown>;
      const feed = typeof cursor === "string" ? CURSOR.exec(cursor)?.[1] : undefined;
      if (feed !== undefined && !feeds.has(feed)) feeds.set(feed, `<feed ${feeds.size + 1}>`);
      if (typeof id === "string" && !transactions.has(id)) {
        transactions.set(id, `transaction-${transactions.size + 1}`);
      }
    },
    learnDocument({ pages, nodes, comments }) {
      learnIds([
        ...Object.keys(pages),
        ...Object.keys(nodes),
        ...Object.entries(comments).flatMap(([id, { replies }]) =>
          [id].concat(Object.keys(replies)),
        ),
      ]);
    },
    value: (value) => normalized(value),
    // Read back from the canonical text: the labels sort in another order than the suffixes did.
    document: (document) => JSON.parse(canonicalJson(normalized(document))) as JsonValue,
  };
  return normalizer;
}

/** The lists of a `DocumentDiff`, which are in the order of their IDs. */
const DIFF_LISTS: ReadonlySet<string> = new Set(["added", "removed", "moved", "changed"]);

/** The ID an entry of a diff list is about: the entry itself, or its `id`. */
function idOf(item: JsonValue): string {
  return typeof item === "string" ? item : String((item as { id?: JsonValue } | null)?.id);
}

function inIdOrder(items: JsonValue[]): JsonValue[] {
  return items.toSorted((a, b) => (idOf(a) < idOf(b) ? -1 : idOf(a) > idOf(b) ? 1 : 0));
}

/** A short name for a normalized document: the same one means the same canonical JSON. */
export function fingerprint(document: JsonValue): string {
  return createHash("sha256").update(canonicalJson(document)).digest("hex").slice(0, 12);
}
