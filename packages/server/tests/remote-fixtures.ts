// A remote server behind a reverse proxy, as people and agents reach it (#269): two projects, and
// what gives an access to them.

import { createSyncClient, type SyncClient } from "@opendesign/core";
import { type Agent, connectAgent, type ToolResult, workingIn } from "@opendesign/mcp/testing";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AccessStore, openAccessStore, type Role } from "../src/access-store.ts";
import type { ChromiumRenderer } from "../src/chromium.ts";
import { newDocument } from "../src/new-document.ts";
import {
  type RunningRemoteService,
  serveRemote,
  type ServeRemoteOptions,
} from "../src/serve-remote.ts";
import { startProxy } from "../../../scripts/proxy.ts";
import { socketTransport } from "./sync-sockets.ts";

export const NO_RENDERS: ChromiumRenderer = {
  capture: async () => ({
    ok: false,
    reason: "render-failed",
    message: "Chromium did not start: /opt/chromium/chrome exited.",
  }),
  measure: async () => ({ ok: true, elements: [] }),
  accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
  print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
  close: async () => undefined,
};

export type Remote = {
  base: string;
  data: string;
  /** What it is reached at, through the proxy. */
  url: string;
  service: RunningRemoteService;
  store: AccessStore;
  /** The clock of the access. */
  pass(ms: number): void;
  /** Two folders beside each other: `shop` and `bank`. */
  projects: { shop: string; bank: string };
  folder(project: "shop" | "bank"): string;
  /** A token of someone new, with that access. */
  token(kind: "agent" | "person", name: string, access?: { shop?: Role; bank?: Role }): Issued;
  /** The one MCP URL. */
  mcp: string;
  /** With `project`, it works there alone (`workingIn`). */
  agent(token: string, project?: string, name?: string): Promise<Agent>;
  /** A person's view of the design at `path`, by token. */
  view(token: string, project: string, path: string, headers?: Record<string, string>): SyncClient;
  restart(options?: Partial<ServeRemoteOptions>): Promise<void>;
  close(): Promise<void>;
};
export type Issued = {
  token: string;
  id: string;
  principal: string;
  bearer: Record<string, string>;
};

export async function startRemote(options: Partial<ServeRemoteOptions> = {}): Promise<Remote> {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-remote-")));
  const data = join(base, "data");
  const folder = (project: "shop" | "bank") => join(base, project);
  await Promise.all([fs.mkdir(folder("shop")), fs.mkdir(folder("bank"))]);
  let ahead = 0;
  const clock = () => Date.now() + ahead;
  const store = openAccessStore(data, { create: true, clock });
  const projects = {
    shop: store.addProject("Shop", folder("shop")).id,
    bank: store.addProject("Bank", folder("bank")).id,
  };
  const proxy = await startProxy();
  const agents = new Set<Agent>();
  const views = new Set<SyncClient>();
  async function start(more: Partial<ServeRemoteOptions> = {}): Promise<RunningRemoteService> {
    const started = await serveRemote({
      data,
      urls: [proxy.url],
      port: 0,
      renderer: NO_RENDERS,
      clock,
      checkEveryMs: 20,
      ...options,
      ...more,
    });
    if (!started.ok) throw new Error(started.message);
    proxy.to(Number(new URL(started.local).port));
    return started;
  }
  const remote: Remote = {
    base,
    data,
    url: proxy.url,
    service: await start(),
    store,
    pass: (ms) => void (ahead += ms),
    projects,
    folder,
    token(kind, name, access = {}) {
      const principal = store.addPrincipal(kind, name).id;
      for (const [project, role] of Object.entries(access)) {
        store.grant(principal, projects[project as "shop" | "bank"], role);
      }
      const { token, id } = store.issue(principal, 1);
      return { token, id, principal, bearer: { authorization: `Bearer ${token}` } };
    },
    mcp: `${proxy.url}/mcp`,
    async agent(token, project, name = "claude") {
      const agent = await connectAgent(remote.mcp, name, { authorization: `Bearer ${token}` });
      agents.add(agent);
      return project === undefined ? agent : workingIn(agent, project);
    },
    view(token, project, path, headers = { authorization: `Bearer ${token}` }) {
      const client = createSyncClient({
        transport: socketTransport(`${proxy.url}/projects/${project}`, headers),
        timers: {
          setTimeout: (run, ms) => setTimeout(run, ms),
          clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
        },
        document: { path },
        features: ["write", "presence", "state"],
      });
      views.add(client);
      return client;
    },
    async restart(more) {
      await remote.service.close();
      remote.service = await start(more);
    },
    async close() {
      for (const view of views) view.close();
      await Promise.all([...agents].map((agent) => agent.close().catch(() => undefined)));
      await remote.service.close();
      await proxy.close();
      store.close();
      await fs.rm(base, { recursive: true, force: true });
    },
  };
  return remote;
}

export function output(result: ToolResult): Record<string, unknown> {
  if (result.isError === true)
    throw new Error(JSON.stringify(result.structuredContent ?? result.content));
  return result.structuredContent ?? {};
}

export type Refused = { kind: string; reason: string; message: string };
/** The error of a call that must fail. */
export async function refused(
  agent: Agent,
  tool: string,
  args: Record<string, unknown> = {},
): Promise<Refused> {
  const result = await agent.call(tool, args);
  if (result.isError !== true) throw new Error(`${tool} was made: ${JSON.stringify(result)}`);
  const error = (result.structuredContent as { error?: Refused } | undefined)?.error;
  // Refused by the schema, before the tool.
  return error ?? { kind: "schema", reason: "", message: result.content[0]?.text ?? "" };
}

/** The same design in both projects: a copied file keeps every ID. */
export async function sameDesign(remote: Remote, name = "card.opendesign") {
  const { text, pageId } = newDocument();
  await Promise.all(
    (["shop", "bank"] as const).map((each) => fs.writeFile(join(remote.folder(each), name), text)),
  );
  return { pageId, text };
}
