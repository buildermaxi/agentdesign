// `docs/mcp.md`, the public reference of the tools (#20). Its tables come from the registry:
// `UPDATE_MCP_REFERENCE=1 bun test packages/mcp/tests/reference.test.ts` writes them again.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { GUIDE_TOPIC_NAMES, PROMPTS, TOOLS } from "../src/index.ts";
import { referenceParts, withReference } from "../src/testing/reference.ts";

const ROOT = join(import.meta.dir, "../../..");
const PAGE = join(ROOT, "docs/mcp.md");

test("the reference has every tool, topic and prompt as they are served", async () => {
  const page = await Bun.file(PAGE).text();
  const written = withReference(page);
  if (process.env.UPDATE_MCP_REFERENCE === "1") await Bun.write(PAGE, written);
  else expect(page).toBe(written);
  for (const [part, names] of [
    ["tools", TOOLS.map(({ name }) => name)],
    ["topics", GUIDE_TOPIC_NAMES],
    ["prompts", PROMPTS.map(({ name }) => name)],
  ] as const) {
    const rows = referenceParts()[part]?.match(/^\| `\w[\w-]*` \|/gm) ?? [];
    expect(rows.map((row) => row.slice(3, -3)).toSorted()).toEqual([...names].toSorted());
  }
});

/** The line of `tool` in the table. */
const row = (tool: string) =>
  referenceParts()
    .tools?.split("\n")
    .find((line) => line.startsWith(`| \`${tool}\` |`)) ?? "";

test("a tool described otherwise to some connections has what each is told", () => {
  expect(row("get_guide")).toContain(
    "**Remote, read:** Returns `guide`, Markdown for agents: how to inspect",
  );
  expect(row("create_file")).toContain("**Remote, write:**");
  expect(row("list_files")).toContain("**Remote:**");
  expect(row("create_page")).not.toContain("**");
});

test("a page with no place for a part is refused, not left without it", () => {
  expect(() => withReference("# Tools\n")).toThrow("No place");
});

test("what README and the guides name as a tool is one", async () => {
  const words = new Set<string>([
    ...TOOLS.map(({ name }) => name),
    ...TOOLS.flatMap(({ name }) => name.split("_")[0] ?? []),
  ]);
  const pages = await Promise.all(
    ["README.md", "docs/mcp.md", "docs/connect-an-agent.md", "docs/on-your-computer.md"].map(
      (path) => Bun.file(join(ROOT, path)).text(),
    ),
  );
  const named = pages.flatMap((page) =>
    [...page.matchAll(/(?<![\w/-])[a-z]+(?:_[a-z]+)+(?![\w-])/g)]
      .map(([name]) => name)
      .filter((name) => words.has(name.split("_")[0] ?? "")),
  );
  expect(named.length).toBeGreaterThan(TOOLS.length);
  expect(named.filter((name) => !words.has(name))).toEqual([]);
});
