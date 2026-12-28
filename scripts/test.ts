// `bun run test`: every test of the repository, and a check that they all ran. `bun test` once ran 118
// of 189 files, said "0 fail" and passed (#10): the files of its report are compared with those on disk.
// For some of the tests only, `bun test <path>` is enough.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The files `bun test` looks for, a hidden one included; as it does, dependencies and hidden folders are
 * left out.
 */
const TEST_FILES = new Bun.Glob("**/*{.,_}{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}");
const FLAGS = ["--parallel", "--no-isolate", "--timeout", "60000"];

/** Every test file under `root`, by its path from there. */
export function testFiles(root: string): string[] {
  return [...TEST_FILES.scanSync({ cwd: root, dot: true })]
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !/(^|\/)(node_modules|\.[^/]*)\//.test(file))
    .toSorted();
}

/** Those of `expected` that a JUnit report of `bun test` has no suite of. */
export function filesNotRun(expected: readonly string[], junit: string): string[] {
  const ran = new Set(
    [...junit.matchAll(/<testsuite [^>]*?\bfile="([^"]*)"/g)].map(([, file]) => unescapeXml(file!)),
  );
  return expected.filter((file) => !ran.has(file));
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (text: string) =>
  text.replaceAll(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name]!);

/** Runs the tests of `root`. For the tests of this script, `only` the files given, and `quiet`. */
export async function runTests({
  root,
  only = [],
  quiet = false,
}: {
  root: string;
  only?: readonly string[];
  quiet?: boolean;
}): Promise<{ exitCode: number; notRun: string[] }> {
  const folder = await mkdtemp(join(tmpdir(), "opendesign-junit-"));
  try {
    const report = join(folder, "report.xml");
    const reporter = ["--reporter=junit", `--reporter-outfile=${report}`];
    const output = quiet ? "ignore" : "inherit";
    const child = Bun.spawn([process.execPath, "test", ...FLAGS, ...reporter, ...only], {
      cwd: root,
      stdio: ["ignore", output, output],
    });
    const exitCode = await child.exited;
    const file = Bun.file(report);
    const notRun = filesNotRun(testFiles(root), (await file.exists()) ? await file.text() : "");
    return { exitCode: exitCode === 0 && notRun.length > 0 ? 1 : exitCode, notRun };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { exitCode, notRun } = await runTests({ root: join(import.meta.dir, "..") });
  if (notRun.length > 0) {
    console.error(`\nbun test did not run ${notRun.length} test files:`);
    for (const file of notRun) console.error(`  ${file}`);
  }
  process.exit(exitCode);
}
