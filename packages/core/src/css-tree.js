// `core` reaches css-tree only through its standalone bundle: the default entry loads its data with
// `createRequire` from Node's `module`, which `core` must not use. `tests/css-tree-import.test.ts` enforces
// it. Types: `./css-tree.d.ts`.
export * from "css-tree/dist/csstree.esm";
