import { Glob } from "bun";
import { expect, test } from "bun:test";

/** The only modules `packages/mcp/src` may import: no Electron, no DOM, no other package's path. */
const ALLOWED = [
  /^\.\.?\/[a-z/-]+\.ts$/,
  /^node:[a-z]+$/,
  /^@opendesign\/core$/,
  /^@modelcontextprotocol\/(server|node|client)$/,
  // The stdio bridge: `serveStdio`, from the server package.
  /^@modelcontextprotocol\/server\/stdio$/,
  /^zod$/,
];

/** `@opendesign/mcp/testing`: it may use `core`'s own, and the app's code imports neither. */
const TESTING = /^testing[./]/;
const FOR_TESTS =
  /^(@opendesign\/core\/testing|@modelcontextprotocol\/client\/stdio|\.\.?\/(?:.*\/)?testing[./].*)$/;

test("packages/mcp/src imports only core, Node, the MCP SDK and zod", async () => {
  const offending: string[] = [];
  for await (const file of new Glob("**/*.ts").scan({ cwd: `${import.meta.dir}/../src` })) {
    const source = await Bun.file(`${import.meta.dir}/../src/${file}`).text();
    // Not after a quote: the string `"import"` is the guide's topic, not an import.
    for (const match of source.matchAll(/(?<!")\b(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
      const specifier = match[1] as string;
      const allowed = FOR_TESTS.test(specifier)
        ? TESTING.test(file)
        : ALLOWED.some((pattern) => pattern.test(specifier));
      if (!allowed) offending.push(`${file}: ${specifier}`);
    }
  }
  expect(offending).toEqual([]);
});
