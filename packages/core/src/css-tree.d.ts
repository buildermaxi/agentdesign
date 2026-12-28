// Types of `./css-tree.js`: the standalone bundle ships without any, so reuse those of the default entry.
// They are a sibling of the module, not a global `declare module`, so they come along wherever `core` is
// imported from (a global `.d.ts` is only seen by `core`'s own typecheck).
export * from "css-tree";
