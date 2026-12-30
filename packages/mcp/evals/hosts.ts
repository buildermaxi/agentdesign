import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { HostKind } from "./case.ts";
import { GRADER_HEADERS, type Relay } from "./relay.ts";

/** Where the product under test is: this checkout, or another to compare with (`--checkout`). */
export const CHECKOUT = join(import.meta.dir, "../../..");

/** An address an agent is given, as its client's configuration has it. */
export type ServerAddress = { url: string; headers: Record<string, string> };

/** A server of the product, in a process and folders of its own. */
export type Host = {
  /** What the agent is connected to: `agentdesign`, and `agentdesign-bank` when it has a second project. */
  servers: Record<string, ServerAddress>;
  /** Connects another agent to it, past the relay's record. */
  join(name: string, server?: string): Promise<Agent>;
  /** Where a person's view connects: `null` on a server where nobody looks. */
  views: string | null;
  /** Has the person go to the tab of an open design, where the server is told of it apart from their view. */
  show(path: string): Promise<void>;
  /** Has every change on disk. */
  save(): Promise<void>;
  /** Whether it still runs. */
  alive(): boolean;
  stop(): Promise<void>;
};

export type HostFolders = {
  /** A new folder, for all it writes. */
  root: string;
  /** Where `Shop` is, and the second design unless it is of another project. */
  designs: string;
  /** Where that one is. */
  bank: string;
};

type Child = Bun.Subprocess<"pipe", "pipe", "ignore">;
const start = (command: string[]): Child =>
  Bun.spawn(command, { stdin: "pipe", stdout: "pipe", stderr: "ignore" });

/** The lines a program prints, one at a time. */
function linesOf(child: Child): () => Promise<string> {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return async () => {
    for (let end = text.indexOf("\n"); ; end = text.indexOf("\n")) {
      if (end !== -1) {
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        return line;
      }
      // oxlint-disable-next-line no-await-in-loop -- until the line is whole
      const { done, value } = await reader.read();
      if (done) throw new Error(`The server ended: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
  };
}

/** The port in the one line a server says once it serves. */
function portIn(line: string): number {
  const port = / at http:\/\/127\.0\.0\.1:(\d+)/.exec(line)?.[1];
  if (port === undefined) throw new Error(`The server did not start: ${line}`);
  return Number(port);
}

const running = (child: Child) => ({
  alive: () => child.exitCode === null && child.signalCode === null,
  async stop() {
    child.kill();
    await child.exited;
  },
});

export async function startHost(
  kind: HostKind,
  { root, designs, bank }: HostFolders,
  relay: Relay,
  { checkout, twoProjects }: { checkout: string; twoProjects: boolean },
): Promise<Host> {
  const built = (name: string) => join(checkout, "dist", name);
  const joining =
    (servers: Host["servers"]): Host["join"] =>
    (name, server = "agentdesign") => {
      const { url, headers } = servers[server]!;
      return connectAgent(url, name, { ...headers, ...GRADER_HEADERS });
    };

  if (kind === "folder" || kind === "app") {
    const data = join(root, "data");
    await mkdir(data);
    const folders = [`--assets=${join(data, "assets")}`, `--fonts=${join(data, "fonts")}`];
    const child = start(
      kind === "app"
        ? [process.execPath, join(checkout, "packages/server/tests/eval-app.ts"), designs, data]
        : ["node", built("serve.mjs"), designs, "--port=0", ...folders],
    );
    const line = linesOf(child);
    const port = portIn(await line());
    relay.to(port, { keepsHost: false });
    const servers = {
      agentdesign: { url: `http://127.0.0.1:${relay.port}/mcp`, headers: {} },
    };
    /** Has the app's server do something. The other has no such orders, and needs none. */
    async function tell(order: string): Promise<void> {
      if (kind === "folder") return;
      child.stdin.write(`${order}\n`);
      await child.stdin.flush();
      await line();
    }
    return {
      ...running(child),
      servers,
      join: joining(servers),
      views: `http://127.0.0.1:${port}`,
      show: (path) => tell(`show ${path}`),
      // `serve` saves before it answers.
      save: () => tell("save"),
    };
  }

  const data = join(root, "data");
  const origin = `http://localhost:${relay.port}`;
  const access = async (...args: string[]) => {
    const child = Bun.spawn(["node", built("access.mjs"), data, ...args], { stderr: "pipe" });
    const [said, problem] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (child.exitCode !== 0) throw new Error(`access ${args[0]}: ${problem}`);
    return said;
  };
  const projects: [server: string, project: string, folder: string][] = [
    ["agentdesign", "Shop", designs],
    ...(twoProjects ? [["agentdesign-bank", "Bank", bank] as [string, string, string]] : []),
  ];
  const ids: string[] = [];
  /* oxlint-disable no-await-in-loop -- one command after the other: they write one file */
  for (const [, name, folder] of projects) {
    ids.push(/\(([0-9a-f]{16})\)/.exec(await access("project", "add", name, folder))?.[1] ?? "");
  }
  await access("agent", "add", "claude");
  for (const id of ids) {
    await access("grant", "claude", id, kind === "remoteWriter" ? "write" : "read");
  }
  /* oxlint-enable no-await-in-loop */
  const [token = ""] = (await access("token", "claude")).split("\n");
  const child = start([
    "node",
    built("serve.mjs"),
    `--remote=${data}`,
    `--url=${origin}`,
    "--port=0",
  ]);
  relay.to(portIn(await linesOf(child)()), { keepsHost: true });
  const headers = { authorization: `Bearer ${token}` };
  const servers = Object.fromEntries(
    projects.map(([server], i) => [server, { url: `${origin}/projects/${ids[i]}/mcp`, headers }]),
  );
  return {
    ...running(child),
    servers,
    join: joining(servers),
    views: null,
    show: async () => undefined,
    // It saves before it answers.
    save: async () => undefined,
  };
}
