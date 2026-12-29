import { Glob } from "bun";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { SERVER_VERSION } from "../src/serve.ts";

const SOURCES = join(import.meta.dir, "../src");
/** The only modules `packages/server/src` may import: no Electron, no DOM, no other package's path. */
const ALLOWED = /^(\.\/[a-z-]+\.ts|node:[a-z_/]+|@opendesign\/(core|mcp)|playwright-core|ws)$/;

async function sources(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for await (const file of new Glob("**/*.ts").scan({ cwd: SOURCES })) {
    found.set(file, await Bun.file(join(SOURCES, file)).text());
  }
  return found;
}
/** A space or a parenthesis follows the word, as formatted: the string `"project import"` is none. */
const importsOf = (source: string) =>
  [...source.matchAll(/\b(?:from|import)(?:\s+|\s*\(\s*)"([^"]+)"/g)].map(
    (match) => match[1] as string,
  );

test("packages/server/src imports only core, mcp, Node, playwright-core and ws", async () => {
  const offending = [...(await sources())].flatMap(([file, source]) =>
    importsOf(source)
      .filter((specifier) => !ALLOWED.test(specifier))
      .map((specifier) => `${file}: ${specifier}`),
  );
  expect(offending).toEqual([]);
});

test("nothing the app imports loads playwright-core", async () => {
  const all = await sources();
  const reached = new Set<string>();
  const visit = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    for (const specifier of importsOf(all.get(file) ?? "")) {
      expect(specifier).not.toBe("playwright-core");
      if (specifier.startsWith("./")) visit(specifier.slice(2));
    }
  };
  visit("index.ts");
  // Bundled for the app too: its captures are the render window's.
  visit("app-main.ts");
  expect(reached.size).toBeGreaterThan(3);
});

test("the document service knows no file system, no network and no browser", async () => {
  const all = await sources();
  const reached = new Set<string>();
  const outside = new Set<string>();
  const visit = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    // A type is gone once built.
    const source = (all.get(file) ?? "").replaceAll(/^import type [^;]+;/gm, "");
    for (const specifier of importsOf(source)) {
      if (specifier.startsWith("./")) visit(specifier.slice(2));
      else outside.add(specifier);
    }
  };
  visit("document-service.ts");
  expect([...reached]).toEqual([
    "document-service.ts",
    "document.ts",
    "document-work.ts",
    "reservation.ts",
  ]);
  expect([...outside].toSorted()).toEqual(["@opendesign/core", "@opendesign/mcp", "node:crypto"]);
});

test("no script runs in the render page but the constant one", async () => {
  const evaluations: string[] = [];
  for (const [file, source] of await sources()) {
    expect(source).not.toMatch(/\.(evaluate|evaluateHandle|addInitScript|addScriptTag|\$eval)\(/);
    for (const match of source.matchAll(/Runtime\.\w+",\s*\{\s*expression: ([^,\s]+)/g)) {
      evaluations.push(`${file}: ${match[1]}`);
    }
    expect(source.match(/Runtime\.\w+/g)?.length ?? 0).toBe(
      evaluations.filter((entry) => entry.startsWith(`${file}:`)).length,
    );
  }
  expect(evaluations).toEqual(["page.ts: READY_EXPRESSION"]);
});

test("the server tells the app's version", async () => {
  const desktop = await Bun.file(join(import.meta.dir, "../../desktop/package.json")).json();
  expect(SERVER_VERSION).toBe(desktop.version);
});
