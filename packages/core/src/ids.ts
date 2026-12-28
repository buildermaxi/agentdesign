import type { Document, NodeId } from "./document.ts";

const SUFFIX_PATTERN = /^[0-9a-z]+$/;

/**
 * Hands out page, node, comment and reply IDs: `<base-36 counter>-<suffix>`, the counter starting
 * at 1.
 */
export type IdGenerator = {
  /**
   * The next ID that is not a page, a node, a comment or a reply of `doc`, nor the node of one of
   * its comments: a detached comment keeps its deleted node's ID, which a new node must not take.
   * Reads `doc`, never modifies it.
   */
  next(doc: Document): NodeId;
  /**
   * Told of each node of the document a command copies, in the order their copies get their IDs, not
   * in any other: whoever runs the command again must give each ID to a copy of the same node
   * (`recordIds`).
   */
  copying?(nodeId: NodeId): void;
};

/**
 * `sessionSuffix` tells this session's IDs apart from other sessions' (base 36, e.g. drawn at
 * random by the app): `core` draws no randomness, so the same suffix and calls give the same IDs.
 * Throws if the suffix is not base 36: it comes from the app, not from outside, so that is a bug.
 * `after`: the counter's last value, to go on from an ID given before.
 */
export function createIdGenerator(sessionSuffix: string, after = 0): IdGenerator {
  if (typeof sessionSuffix !== "string" || !SUFFIX_PATTERN.test(sessionSuffix)) {
    throw new TypeError(
      `createIdGenerator: the suffix must match ${SUFFIX_PATTERN}, got ${JSON.stringify(sessionSuffix)}.`,
    );
  }
  let counter = after;
  return {
    next(doc) {
      for (;;) {
        counter++;
        const id = `${counter.toString(36)}-${sessionSuffix}`;
        if (Object.hasOwn(doc.pages, id) || Object.hasOwn(doc.nodes, id)) continue;
        if (Object.hasOwn(doc.comments, id)) continue;
        const comments = Object.values(doc.comments);
        if (comments.some((comment) => comment.node === id || Object.hasOwn(comment.replies, id))) {
          continue;
        }
        return id;
      }
    },
  };
}
