import { type Document, openDocument } from "@opendesign/core";
import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentRun,
  drawDesign,
  type EvalCase,
  type Finding,
  type Outcome,
  WrongDesign,
} from "./case.ts";

/** Where the product under test is: `agentdesign serve`, built by `bun run evals`. */
const SERVER = join(import.meta.dir, "../../../dist/serve.mjs");

/** What does the work of a case. `folder`: an empty one of its own, to run in. */
export type AgentUnderTest<Report extends AgentRun = AgentRun> = (task: {
  url: string;
  folder: string;
  prompt: string;
}) => Promise<Report>;

/**
 * One case, once, on a server, a folder and a library of its own: what a run leaves behind, no other
 * finds. Gives what is wrong with the result, and what the agent reported. Throws when it could not
 * be judged.
 */
export async function runCase<Report extends AgentRun>(
  { design, prompt, check }: EvalCase,
  agent: AgentUnderTest<Report>,
): Promise<{ problems: string[]; report: Report }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "opendesign-eval-")));
  const [designs, folder] = [join(root, "designs"), join(root, "agent")];
  await Promise.all([designs, folder].map((path) => mkdir(path)));
  const file = join(designs, "Shop.opendesign");
  const { document: before, text } = drawDesign(design);
  await Bun.write(file, text);
  const server = Bun.spawn(
    [
      "node",
      SERVER,
      designs,
      "--port=0",
      `--assets=${join(root, "assets")}`,
      `--fonts=${join(root, "fonts")}`,
    ],
    { stdout: "pipe", stderr: "ignore" },
  );
  let grader: Agent | undefined;
  try {
    const url = await addressOf(server.stdout);
    grader = await connectAgent(url, "grader");
    // Open, as the file the user talks about is.
    await output(grader, "open_file", { path: file });
    const report = await agent({ url, folder, prompt });
    const problems = await judge(check, {
      ...report,
      before,
      after: read(await Bun.file(file).text()),
      lint: async (nodeId, options = {}) =>
        (
          await output(grader as Agent, "lint", {
            file,
            nodeId,
            minSeverity: "warning",
            ...options,
          })
        ).findings as Finding[],
    });
    return { problems, report };
  } finally {
    // A connection that is broken already keeps neither the server nor the folder.
    await grader?.close().catch(() => undefined);
    server.kill();
    await server.exited;
    await rm(root, { recursive: true, force: true });
  }
}

async function judge(check: EvalCase["check"], outcome: Outcome): Promise<string[]> {
  try {
    return await check(outcome);
  } catch (error) {
    if (error instanceof WrongDesign) return [error.message];
    throw error;
  }
}

async function addressOf(stdout: ReadableStream<Uint8Array<ArrayBuffer>>): Promise<string> {
  let line = "";
  const decoder = new TextDecoder();
  for await (const chunk of stdout) {
    line += decoder.decode(chunk, { stream: true });
    if (line.includes("\n")) break;
  }
  const url = / at (http:\/\/127\.0\.0\.1:\d+\/mcp)\n/.exec(line)?.[1];
  if (url === undefined) throw new Error(`The server did not start: ${line}`);
  return url;
}

function read(text: string): Document {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  return opened.document;
}

async function output(agent: Agent, tool: string, input: Record<string, unknown>) {
  const result = await agent.call(tool, input);
  if (result.isError === true) throw new Error(`${tool}: ${JSON.stringify(result.content)}`);
  return result.structuredContent ?? {};
}
