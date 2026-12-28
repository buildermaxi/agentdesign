import { expect, test } from "bun:test";

// The default `css-tree` entry (and every subpath but the bundle) loads its data with `createRequire` from
// Node's `module`, which `core` must not use. Bun runs it anyway, so neither `tsc` nor the other tests would
// notice: this test is the guard.
const ALLOWED = "css-tree/dist/csstree.esm";
const SRC = `${import.meta.dir}/../src`;

/**
 * Every quoted `css-tree` path other than the bundle. Plain text on purpose: an import scanner drops
 * `import { type X } from "css-tree"`, which `tsc` with `verbatimModuleSyntax` emits as a runtime import.
 * Types come from `src/css-tree.d.ts`, so even a type-only import of `css-tree` has no reason to exist.
 * It fails closed: a quoted mention in a comment fails too, so write the name unquoted there.
 */
function forbiddenCssTreeImports(code: string): string[] {
  return [...code.matchAll(/["'`](css-tree(?:\/[^"'`]*)?)["'`]/g)]
    .map((match) => match[1] ?? "")
    .filter((path) => path !== ALLOWED);
}

test("packages/core/src imports css-tree only through its standalone bundle", async () => {
  const offenders: string[] = [];
  // `.d.ts` files hold types only and emit no code (`css-tree.d.ts` re-exports the default entry's types).
  for await (const file of new Bun.Glob("**/*.{ts,tsx,js,mjs,cjs}").scan(SRC)) {
    if (file.endsWith(".d.ts")) continue;
    const code = await Bun.file(`${SRC}/${file}`).text();
    for (const path of forbiddenCssTreeImports(code))
      offenders.push(`${file} quotes "${path}" (only the bundle may be quoted)`);
  }
  expect(offenders).toEqual([]);
});

test("the guard catches every import form, type-only ones included", () => {
  const code = `
    import "css-tree";
    import { parse } from "css-tree/parser";
    export * from "css-tree/lib/index.js";
    const a = await import("css-tree/tokenizer");
    const b = require("css-tree/cjs/index.cjs");
    import * as ok from "css-tree/dist/csstree.esm";
    import { type CssNode } from "css-tree";
    import type { List } from "css-tree/lib";
    import "css-tree-other";
  `;
  expect(forbiddenCssTreeImports(code)).toEqual([
    "css-tree",
    "css-tree/parser",
    "css-tree/lib/index.js",
    "css-tree/tokenizer",
    "css-tree/cjs/index.cjs",
    "css-tree",
    "css-tree/lib",
  ]);
});
