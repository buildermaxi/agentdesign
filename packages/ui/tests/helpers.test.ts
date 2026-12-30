import { expect, test } from "bun:test";
import { page, sceneOn, settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

// A process of `bun run test` goes through many files: what a test leaves in memory stays for all the
// next ones, and the machine had none left (#130).
const PAGES = 8;
const KINDS = {
  "an empty page": () => page().window,
  "a scene": () => sceneOn().window,
  "an editor": () => editorOn().window,
};

for (const [kind, open] of Object.entries(KINDS)) {
  const pages: WeakRef<object>[] = [];

  test(`${kind} is there for its test`, async () => {
    for (let i = 0; i < PAGES; i++) pages.push(new WeakRef(open()));
    await settle();
    expect(pages).toHaveLength(PAGES);
  });

  test(`${kind} leaves the memory once its test ended`, async () => {
    await settle();
    Bun.gc(true);
    const left = pages.filter((one) => one.deref() !== undefined).length;
    // The collector may take a value still on the stack for a page in use: one or two, never most of them.
    expect(left).toBeLessThan(PAGES / 2);
  });
}
