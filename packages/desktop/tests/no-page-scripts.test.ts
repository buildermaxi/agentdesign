import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SOURCES = join(import.meta.dir, "../src");

test("no production code runs a script in a page: no executeJavaScript, no Runtime.evaluate", () => {
  const files = readdirSync(SOURCES).filter((file) => file.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(5);
  const offenders: string[] = [];
  const evaluations: string[] = [];
  for (const file of files) {
    const source = readFileSync(join(SOURCES, file), "utf8");
    if (/executeJavaScript|insertCSS|\beval\(/.test(source)) offenders.push(file);
    for (const match of source.matchAll(
      /["'`]Runtime\.(evaluate|callFunctionOn|compileScript)["'`],\s*\{\s*expression: ([^,\s]+)/g,
    )) {
      evaluations.push(`${file}: ${match[1]} ${match[2]}`);
    }
    // Every mention of a CDP evaluation, in any quotes or none, is one counted above: none hides
    // elsewhere, so not even a comment names one.
    expect(source.match(/Runtime\.(evaluate|callFunctionOn|compileScript)/g)?.length ?? 0).toBe(
      evaluations.filter((entry) => entry.startsWith(`${file}:`)).length,
    );
  }
  expect(offenders).toEqual([]);
  // The one expression of the render window is in `packages/server`, whose tests check it.
  expect(evaluations).toEqual([]);
});
