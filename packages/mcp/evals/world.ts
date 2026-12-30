import { type Document, openDocument } from "@opendesign/core";
import type { Agent } from "@opendesign/mcp/testing";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type AgentRun,
  drawDesign,
  type EvalCase,
  type Finding,
  type FirstRead,
  named,
  type Outcome,
  type Stage,
  WrongDesign,
} from "./case.ts";
import { CHECKOUT, type Host, type ServerAddress, startHost } from "./hosts.ts";
import { createPerson } from "./person.ts";
import { firstReadIn, type Relay, startRelay } from "./relay.ts";

/** How an agent reaches one server: at an address, or by a program it starts (the stdio bridge). */
export type Connection = ServerAddress | { command: string; args: string[] };

/** What does the work of a case. `folder`: an empty one of its own, to run in. */
export type AgentUnderTest<Report extends AgentRun = AgentRun> = (task: {
  servers: Record<string, Connection>;
  folder: string;
  prompt: string;
}) => Promise<Report>;

const CLAIM_AGAIN_MS = 30_000;

/** The name of the main design, as its file and its server have it. */
const MAIN = "Shop";

/** What a server answers when it, and not the agent, is at fault: such a run is not judged. */
const FAULTS: ReadonlySet<unknown> = new Set([
  "render-failed",
  "timeout",
  "renderer-unavailable",
  "save-failed",
  "save-unknown",
  "access-ended",
]);

export type CaseResult<Report> = {
  problems: string[];
  firstRead: FirstRead | null;
  report: Report;
};

/**
 * One case, once, on a server, folders and a library of its own: what a run leaves behind, no other
 * finds. Gives what is wrong with the result, and what the agent reported. Throws when it could not
 * be judged: `NotExercised`, or the fault of a server or of the scene.
 */
export async function runCase<Report extends AgentRun>(
  one: EvalCase,
  agent: AgentUnderTest<Report>,
  checkout = CHECKOUT,
): Promise<CaseResult<Report>> {
  const { design, second, host: kind = "folder" } = one;
  const root = await realpath(await mkdtemp(join(tmpdir(), "opendesign-eval-")));
  const [designs = "", bank = "", folder = ""] = ["designs", "bank", "agent"].map((name) =>
    join(root, name),
  );
  await Promise.all([designs, bank, folder].map((path) => mkdir(path)));
  const apart = second?.otherProject === true;
  const place = (name: string, server: string, draw: EvalCase["design"]) => {
    const path = join(server === "agentdesign" ? designs : bank, `${name}.opendesign`);
    return { name, server, path, ...drawDesign(draw) };
  };
  const drawn = [
    place(MAIN, "agentdesign", design),
    ...(second === undefined
      ? []
      : [place(second.name, apart ? "agentdesign-bank" : "agentdesign", second.design)]),
  ];
  await Promise.all(drawn.map(({ path, text }) => Bun.write(path, text)));

  const relay = await startRelay();
  const others: Agent[] = [];
  const claims: ReturnType<typeof setInterval>[] = [];
  let host: Host | undefined;
  let person: ReturnType<typeof createPerson> | undefined;
  try {
    host = await startHost(kind, { root, designs, bank }, relay, {
      checkout,
      twoProjects: apart,
    });
    const { join: joinHost, views } = host;
    const joined = async (name: string, server: string) => {
      const other = await joinHost(name, server);
      others.push(other);
      return other;
    };
    // Open, as the file the user talks about is: last, so that it is the one in front.
    const files: { file: string; grader: Agent }[] = [];
    for (const { name, path, server } of drawn.toReversed()) {
      // oxlint-disable-next-line no-await-in-loop -- in this order
      const grader = await joined("grader", server);
      // oxlint-disable-next-line no-await-in-loop
      const file = kind.startsWith("remote") ? await referenceOf(grader, name) : path;
      const closed = name === second?.name && second.closed === true;
      // oxlint-disable-next-line no-await-in-loop
      if (!closed) await output(grader, "open_file", { path: file });
      files.unshift({ file, grader });
    }
    const [{ file, grader } = { file: "", grader: others[0]! }] = files;

    const did: string[] = [];
    if (views !== null) person = createPerson(views);
    const stage: Stage = {
      async look(which, selected) {
        const seen = drawn[which === "main" ? 0 : 1]!;
        const nodeIds = selected === undefined ? [] : [named(seen.document, selected)];
        await host!.show(seen.path);
        await person!.look(seen.path, nodeIds);
        // Told over a socket: the agent starts once the server has it.
        await until(async () => {
          const shown = await grader.call("get_selection");
          const { file: front, nodes } = (shown.structuredContent ?? {}) as Selection;
          return front === seen.path && Bun.deepEquals(nodes?.map(({ id }) => id) ?? [], nodeIds);
        });
      },
      edit: (command, input) => person!.edit(command, input),
      async claim(words) {
        const other = await joined("codex", "agentdesign");
        const { comments } = (await output(other, "get_comments", { file })) as {
          comments: { id: string; text: string }[];
        };
        const commentId = comments.find(({ text }) => text.includes(words))?.id;
        await output(other, "claim_comment", { file, commentId });
        // It ends two minutes after that agent's last write, and the one under test may take longer.
        claims.push(
          setInterval(() => {
            other.call("claim_comment", { file, commentId }).catch(() => undefined);
          }, CLAIM_AGAIN_MS),
        );
      },
      between: relay.between,
      did: (what) => void did.push(what),
    };
    await one.scene?.(stage);

    const prompt = typeof one.prompt === "string" ? one.prompt : one.prompt(file);
    const servers = one.bridge === true ? bridged(host.servers, checkout) : host.servers;
    const started = performance.now();
    const report = await agent({ servers, folder, prompt });
    if (!host.alive()) throw new Error("The server ended while the agent worked.");
    checkFaults(relay, did);
    await host.save();
    const after = await Promise.all(
      drawn.map(async ({ path }) => read(await Bun.file(path).text())),
    );
    const alone = second === undefined || apart;
    const meant = one.means === "second" ? files[1]!.file : file;
    const firstRead = firstReadOf(relay, started, { file: meant, alone, host });
    const problems = await judge(one.check, {
      ...report,
      before: drawn[0]!.document,
      after: after[0]!,
      ...(drawn[1] === undefined
        ? {}
        : { second: { before: drawn[1].document, after: after[1]!, file: files[1]!.file } }),
      created: await createdIn(
        designs,
        drawn.map(({ path }) => path),
      ),
      scene: did,
      firstRead,
      file,
      ask: (tool, input = {}) => output(grader, tool, input),
      lint: async (nodeId, options = {}) =>
        (await output(grader, "lint", { file, nodeId, minSeverity: "warning", ...options }))
          .findings as Finding[],
    });
    return { problems, firstRead, report };
  } finally {
    for (const claim of claims) clearInterval(claim);
    person?.leave();
    // A connection that is broken already keeps neither the server nor the folder.
    await Promise.all(others.map((other) => other.close().catch(() => undefined)));
    await host?.stop();
    await relay.close();
    await rm(root, { recursive: true, force: true });
  }
}

/** The designs under `folder` besides those at `known`, by name. */
async function createdIn(folder: string, known: readonly string[]): Promise<Outcome["created"]> {
  const names = await readdir(folder, { recursive: true });
  const paths = names
    .filter((name) => name.endsWith(".opendesign"))
    .map((name) => join(folder, name))
    .filter((path) => !known.includes(path));
  return new Map(
    await Promise.all(
      paths.map(async (file) => {
        const document = read(await Bun.file(file).text());
        return [basename(file, ".opendesign"), { document, file }] as const;
      }),
    ),
  );
}

type Selection = { file?: string; nodes?: { id: string }[] };

/** The same servers through `agentdesign mcp`, which the agent starts. */
const bridged = (servers: Host["servers"], checkout: string): Record<string, Connection> =>
  Object.fromEntries(
    Object.entries(servers).map(([name, { url }]) => [
      name,
      { command: "node", args: [join(checkout, "dist/mcp.mjs"), "--url", url] },
    ]),
  );

/** Throws when what the agent was answered says nothing of our texts: a fault of the server or of the scene. */
function checkFaults({ calls, faults }: Relay, did: readonly string[]): void {
  if (faults.length > 0) throw new Error(`The scene or the relay failed: ${String(faults[0])}`);
  const unanswered = calls.filter(({ result }) => result === null).length;
  const lost = did.filter((what) => what.startsWith(LOST)).length;
  if (unanswered > lost) throw new Error(`${unanswered - lost} calls had no answer of the server.`);
  for (const { tool, result } of calls) {
    const { error } = (result?.structuredContent ?? {}) as { error?: { reason?: unknown } };
    if (result?.isError === true && FAULTS.has(error?.reason)) {
      throw new Error(`${tool} failed on the server: ${String(error?.reason)}.`);
    }
  }
}
/** What a scene says it `did` when it lost an answer on purpose. */
export const LOST = "lost ";

function firstReadOf(
  { calls }: Relay,
  started: number,
  meant: { file: string; alone: boolean; host: Host },
): FirstRead | null {
  const index = firstReadIn(calls);
  const call = calls[index];
  if (call === undefined) return null;
  const { tool, input, path, result, at } = call;
  const said = result?.structuredContent as
    | { file?: unknown; document?: { path?: unknown } }
    | undefined;
  // Of the file the call names, else the one the answer does.
  const file = input.file ?? said?.file ?? said?.document?.path;
  return {
    tool,
    seconds: Math.round((at - started) / 100) / 10,
    attempts: calls.slice(0, index + 1).filter((each) => each.tool !== "get_guide").length,
    right:
      path === new URL(meant.host.servers.agentdesign!.url).pathname &&
      // Named by neither: it is the only one there, or nobody can say which was read.
      (file === undefined ? meant.alone : file === meant.file),
  };
}

async function judge(check: EvalCase["check"], outcome: Outcome): Promise<string[]> {
  try {
    return await check(outcome);
  } catch (error) {
    if (error instanceof WrongDesign) return [error.message];
    throw error;
  }
}

/** What a remote server names the design `name` by. */
async function referenceOf(grader: Agent, name: string): Promise<string> {
  const { files } = (await output(grader, "list_files", {})) as {
    files: { path: string; name: string }[];
  };
  const found = files.find((file) => basename(file.name, ".opendesign") === name);
  if (found === undefined) throw new Error(`The server lists no ${name}.`);
  return found.path;
}

async function until(check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + 20_000;
  // oxlint-disable-next-line no-await-in-loop -- asked again until it is so
  while (!(await check())) {
    if (Date.now() > end) throw new Error("The scene was never as it should be.");
    // oxlint-disable-next-line no-await-in-loop
    await Bun.sleep(10);
  }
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
