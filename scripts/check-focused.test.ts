import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFocused, filesWithTests, readSources } from "./check-focused.ts";
import { runTests } from "./test.ts";

const IMPORT = 'import { describe, it, test } from "bun:test";';
/** The lines of `code`, put after `start`, where a test is focused. */
const lines = async (code: string, start = IMPORT) =>
  (await checkFocused({ "a.test.ts": `${start}\n${code}` })).map(({ line }) => line - 1);

describe("a focused test is refused", () => {
  test.each([
    ["test", 'test.only("a", () => {});'],
    ["it", 'it.only("a", () => {});'],
    ["describe", 'describe.only("a", () => {});'],
    ["brackets", 'test["only"]("a", () => {});'],
    ["brackets and a template", "test[`only`]('a', () => {});"],
    ["a table", 'test.only.each([1])("a", () => {});'],
    ["a table first", 'test.each([1]).only("a", () => {});'],
    ["a condition first", 'test.skipIf(false).only("a", () => {});'],
    ["another way to run it", 'test.concurrent.only("a", () => {});'],
    ["an optional chain", 'test?.only("a", () => {});'],
    ["parentheses", '(test as any)!.only("a", () => {});'],
    ["one of two", '(process.env.X ? test : it).only("a", () => {});'],
    ["a constant", "const one = test; one.only('a', () => {});"],
    ["a constant of a constant", "const one = test; const two = one; two.only('a', () => {});"],
    ["the method alone", "const only = test.only; only('a', () => {});"],
    ["the method taken out", "const { only } = test; only('a', () => {});"],
    ["the method renamed", "const { only: one } = describe; one('a', () => {});"],
    ["the method by a string", "const { 'only': one } = it; one('a', () => {});"],
    ["a constant key", 'const key = "only"; test[key]("a", () => {});'],
    ["an object that has it", "const kit = { test, one: it }; kit.one.only('a', () => {});"],
    ["inside a group", 'describe("a", () => { test.only("b", () => {}); });'],
  ])("%s", async (_name, code) => {
    expect(await lines(code)).toEqual([1]);
  });

  test.each([
    ["an import renamed", 'import { test as one } from "bun:test";', "one.only('a', () => {});"],
    ["a namespace", 'import * as bun from "bun:test";', "bun.test.only('a', () => {});"],
    ["a namespace's brackets", 'import * as bun from "bun:test";', "bun['it']['only']('a');"],
    ["the module's default", 'import bun from "bun:test";', "bun.test.only('a', () => {});"],
    ["part of a namespace", 'import * as bun from "bun:test";', "const { it: { only } } = bun;"],
    ["import()", "", 'const { test } = await import("bun:test"); test.only("a", () => {});'],
    ["require", "", 'const bun = require("bun:test"); bun.test.only("a", () => {});'],
    ["a global", "", "test.only('a', () => {});"],
  ])("by %s", async (_name, start, code) => {
    expect(await lines(code, start)).toEqual([1]);
  });

  test("by a name another file exports", async () => {
    const problems = await checkFocused({
      "helpers.ts": 'import { test } from "bun:test";\nexport const slow = test.skipIf(false);',
      "again.ts":
        'export { it as one } from "bun:test";\nexport { slow as two } from "./helpers.ts";',
      "in/a.test.ts":
        'import { one, two } from "../again.ts";\none.only("a", () => {});\ntwo.only("b", () => {});',
    });
    expect(problems.map(({ file, line }) => `${file}:${line}`)).toEqual([
      "in/a.test.ts:2",
      "in/a.test.ts:3",
    ]);
  });

  test.each([
    ["a namespace of it", 'import * as kit from "./kit.ts";', "kit.test.only('a', () => {});"],
    ["a namespace it exports", 'import { bun } from "./kit.ts";', "bun.it.only('a', () => {});"],
    ["its default", 'import one from "./kit.ts";', "one.only('a', () => {});"],
    ["all it exports again", 'import { describe } from "./all.ts";', "describe.only('a');"],
  ])("by another file's %s", async (_name, start, code) => {
    const problems = await checkFocused({
      "kit.ts":
        'import { test } from "bun:test";\nexport { test };\nexport * as bun from "bun:test";\nexport default test;',
      "all.ts": 'export * from "bun:test";',
      "a.test.ts": `${start}\n${code}`,
    });
    expect(problems.map(({ file, line }) => `${file}:${line}`)).toEqual(["a.test.ts:2"]);
  });

  test("each by its own line, in TSX and JavaScript too", async () => {
    const code = `${IMPORT}\n\ntest\n  .only("a", () => {});\nit.only("b", () => {});`;
    const problems = await checkFocused({ "b.test.tsx": code, "a.test.js": code });
    expect(problems.map(({ file, line }) => `${file}:${line}`)).toEqual([
      "a.test.js:4",
      "a.test.js:5",
      "b.test.tsx:4",
      "b.test.tsx:5",
    ]);
    expect(problems[0]?.message).toContain("Remove it");
  });
});

test("the files that register tests are known by what they call, a helper apart", async () => {
  expect(
    await filesWithTests({
      "a.ts": 'import { test } from "bun:test"; test("a", () => {});',
      "alias.ts": 'import { it as one } from "bun:test"; one.each([1])("a", () => {});',
      "later.ts": 'const { test } = await import("bun:test"); test("a", () => {});',
      "required.ts": 'const bun = require("bun:test"); bun.describe("a", () => {});',
      "helped.ts": 'import { slow } from "./helper.ts"; slow("a", () => {});',
      "global.ts": 'test("a", () => {});',
      "helper.ts": 'import { expect, test } from "bun:test"; export const slow = test; expect(1);',
      "other.ts": '// test("a")\n/a/.test("a"); const it = () => {}; it();',
    }),
  ).toEqual(["a.ts", "alias.ts", "global.ts", "helped.ts", "later.ts", "required.ts"]);
});

test.each([
  ["its folder", "./kit"],
  ["its folder, with a slash", "./kit/"],
  ["its folder, as index", "./kit/index"],
  ["the folder it is in", "."],
  ["the folder above", ".."],
])("a file that has them from an index, by %s, is one of them", async (_name, path) => {
  const kit = 'export { test } from "bun:test";';
  const from = path === ".." ? "in/" : "";
  const sources = {
    [path.startsWith("./") ? "kit/index.ts" : "index.ts"]: kit,
    [`${from}all.ts`]: `import * as kit from "${path}"; kit.test("a", () => {});`,
    [`${from}one.ts`]: `import { test as one } from "${path}"; one("a", () => {});`,
    [`${from}other.ts`]: `import * as kit from "${path}"; kit; /a/.test("a");`,
  };
  expect(await filesWithTests(sources)).toEqual([`${from}all.ts`, `${from}one.ts`]);
});

describe("what only looks like one passes", () => {
  test.each([
    ["a comment", '// test.only("a")\n/* it.only("b") */'],
    ["a string", "const text = 'test.only(\"a\")'; const other = `it.only()`;"],
    ["a method of something else", "const list = { only: () => 1 }; list.only(); list['only']();"],
    ["a key taken from something else", "const { only } = { only: 1 };"],
    ["a mock", 'import { mock } from "bun:test"; const one = mock() as any; one.only();'],
    ["a condition with its reason", 'test.skipIf(process.platform === "win32")("a", () => {});'],
    ["a name of its own", "function run(test: { only(): void }) { test.only(); }"],
    ["another method", 'test.each([1])("only %i", () => {});'],
  ])("%s", async (_name, code) => {
    expect(await lines(code)).toEqual([]);
  });

  test("a `test` that is not Bun's", async () => {
    expect(await lines("test.only();", 'import { test } from "./mine.ts";')).toEqual([]);
    expect(await lines("test.only();", "const test = { only() {} };")).toEqual([]);
  });
});

// The example of #21: `bun test` passes with it, and its report has the file.
describe("a file with a focused test beside one that fails", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "opendesign-focused-"));
    await Bun.write(
      join(root, "audit.test.ts"),
      `import { expect, test } from "bun:test";

test.only("in focus", () => expect(true).toBe(true));
test("fails", () => expect(true).toBe(false));
`,
    );
    await Bun.write(join(root, "node_modules/x/x.test.ts"), 'test.only("not ours", () => {});');
    await Bun.write(join(root, "dist/x.js"), 'test.only("built", () => {});');
  });
  afterAll(() => rm(root, { recursive: true }));

  test("passes the run where `CI` is not set, and fails the lint by its line", async () => {
    // Bun refuses `.only` by itself where `CI` is set.
    expect(await runTests({ root, quiet: true, env: { CI: "false" } })).toEqual({
      exitCode: 0,
      notRun: [],
      ended: [],
      killed: [],
    });
    const problems = await checkFocused(await readSources(root));
    expect(problems.map(({ file, line }) => `${file}:${line}`)).toEqual(["audit.test.ts:3"]);
  }, 60_000);
});
