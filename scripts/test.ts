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

/** Whether `file`, a path from the root, is in a dependency or a hidden folder. */
export const isIgnored = (file: string) => /(^|\/)(node_modules|\.[^/]*)\//.test(file);

/** Whether `bun test` finds `file`, a path from the root. */
export const isTestFile = (file: string) => TEST_FILES.match(file) && !isIgnored(file);

/** Every test file under `root`, by its path from there. */
export function testFiles(root: string): string[] {
  return [...TEST_FILES.scanSync({ cwd: root, dot: true })]
    .map((file) => file.replaceAll("\\", "/"))
    .filter(isTestFile)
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
  text.replaceAll(
    /&(?:#(\d+)|(amp|lt|gt|quot|apos));/g,
    (_, code: string | undefined, name: string) =>
      code === undefined ? ENTITIES[name]! : String.fromCodePoint(Number(code)),
  );

export type TestCase = {
  file: string;
  /** The names of the groups around it. */
  group: string;
  name: string;
  outcome: "passed" | "failed" | "skipped";
  /** Of a failure, or why it was skipped. */
  message: string;
};

/** The tests of a JUnit report of `bun test`, in order. */
export function testCases(junit: string): TestCase[] {
  return [...junit.matchAll(/<testcase ([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)].map(
    ([, attributes, inside = ""]) => {
      const failed = /<(?:failure|error)\b([^>]*)>([^<]*)/.exec(inside);
      const skipped = /<skipped\b([^>]*)>/.exec(inside);
      const text = failed?.[2]?.trim() ?? "";
      return {
        file: attribute(attributes!, "file"),
        group: attribute(attributes!, "classname"),
        name: attribute(attributes!, "name"),
        outcome: failed !== null ? "failed" : skipped === null ? "passed" : "skipped",
        message:
          text === "" ? attribute((failed ?? skipped)?.[1] ?? "", "message") : unescapeXml(text),
      };
    },
  );
}

/** What Bun says of one it ended: a test may fail for a `TimeoutError` of its own. */
const ENDED =
  /<testcase ([^>]*[^/])>\s*<failure type="TimeoutError" message="test timed out[^"]*"/g;

/** The tests of a JUnit report that Bun ended at their time limit. */
export function testsEnded(junit: string): string[] {
  return [...junit.matchAll(ENDED)].map(([, attributes]) => {
    const [file, group, name] = ["file", "classname", "name"].map((key) =>
      attribute(attributes!, key),
    );
    return [file, group, name].filter((part) => part !== "").join(" › ");
  });
}

const attribute = (attributes: string, name: string) =>
  unescapeXml(new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1] ?? "");

/** What was killed, when it is not the process of one file. */
export const OF_BUN_TEST = "the whole of bun test";

/** What Bun prints of a file whose process the system killed: its report does not say which signal. */
const KILLED = /^✗ (.+) \(worker crashed: SIGKILL\)$/gm;

/** Gives what `stream` says, once it ended. Unless `quiet`, it is printed as it comes. */
async function heard(stream: ReadableStream<Uint8Array>, quiet: boolean): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    if (!quiet) process.stderr.write(chunk);
    text += decoder.decode(chunk, { stream: true });
  }
  return text;
}

/** Runs the tests of `root`. For tests, `only` the files given, `quiet`, and variables of `env`. */
export async function runTests({
  root,
  only = [],
  quiet = false,
  env = {},
}: {
  root: string;
  only?: readonly string[];
  quiet?: boolean;
  env?: Readonly<Record<string, string>>;
}): Promise<{ exitCode: number; notRun: string[]; ended: string[]; killed: string[] }> {
  const folder = await mkdtemp(join(tmpdir(), "opendesign-junit-"));
  try {
    const report = join(folder, "report.xml");
    const reporter = ["--reporter=junit", `--reporter-outfile=${report}`];
    // Bun writes in color to a terminal alone, and its errors are read here: it is told of ours.
    const color = process.stderr.isTTY && process.env.NO_COLOR === undefined;
    const child = Bun.spawn([process.execPath, "test", ...FLAGS, ...reporter, ...only], {
      cwd: root,
      env: { ...process.env, ...(color ? { FORCE_COLOR: "1" } : {}), ...env },
      stdio: ["ignore", quiet ? "ignore" : "inherit", "pipe"],
    });
    const [exitCode, said] = await Promise.all([child.exited, heard(child.stderr, quiet)]);
    const killed = [...Bun.stripANSI(said).matchAll(KILLED)].map(([, name]) => name!);
    if (child.signalCode === "SIGKILL") killed.push(OF_BUN_TEST);
    const file = Bun.file(report);
    const junit = (await file.exists()) ? await file.text() : "";
    const notRun = filesNotRun(testFiles(root), junit);
    const failed = exitCode === 0 && notRun.length + killed.length > 0 ? 1 : exitCode;
    return { exitCode: failed, notRun, ended: testsEnded(junit), killed };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { exitCode, notRun, ended, killed } = await runTests({ root: join(import.meta.dir, "..") });
  if (ended.length > 0) {
    // What such a test left undone fails later, in whichever test runs by then (#92).
    console.error(
      "\nThese tests passed their time limit, and Bun ended their processes. Look at them first: a " +
        "test that failed after one of them may have failed for that alone.",
    );
    for (const test of ended) console.error(`  ${test}`);
  }
  if (killed.length > 0) {
    console.error(
      "\nThe system killed a process of the tests (SIGKILL). Most likely the machine ran out of memory, and no " +
        "test is wrong: run it again with less beside it. On Linux, `oom_kill` in /proc/vmstat went up if so. " +
        "What it was running:",
    );
    for (const name of killed) console.error(`  ${name}`);
  }
  if (notRun.length > 0) {
    console.error(`\nbun test did not run ${notRun.length} test files:`);
    for (const file of notRun) console.error(`  ${file}`);
  }
  // Not `process.exit`: a slow reader has not taken all that was printed yet.
  process.exitCode = exitCode;
}
