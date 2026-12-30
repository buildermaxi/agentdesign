// Who may reach what of a remote server (#269), through a reverse proxy on this machine. What each
// tool does is tested on a local one; the build on Node, in `smoke/remote.ts`.

import {
  fontPath,
  HOST_EVENTS_PATH,
  HOST_PATH,
  hostActionPath,
  hostListPath,
  imagePath,
  libraryImagePath,
  missingImagesPath,
  openDocument,
  parseMainMessage,
  parseSyncServerMessage,
  readAccount,
  readAgentWork,
  snapshotPath,
  SYNC_SOCKET_PATH,
  type SyncClient,
  thumbnailPath,
} from "@opendesign/core";
import { NOT_RUN, sha256 } from "@opendesign/mcp";
import { type Agent, connectAgentByStdio, everyCall } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { refusedRemoteAddress } from "../src/address-rule.ts";
import { withDesignLock } from "../src/file-lock.ts";
import { IMAGE_BYTES_ACTION } from "../src/host-protocol.ts";
import { newDocument } from "../src/new-document.ts";
import { encodingFor } from "../src/page-files.ts";
import { catalogueProject } from "../src/project-folder.ts";
import { createRemoteClient, readRemoteAddress } from "../src/remote-client.ts";
import { designsOfClosed, type PageCounts } from "../src/remote-project.ts";
import { serveRemote } from "../src/serve-remote.ts";
import {
  NO_RENDERS,
  output,
  type Remote,
  refused,
  sameDesign,
  startRemote,
} from "./remote-fixtures.ts";
import { until } from "./sync-sockets.ts";

const FIXTURES = join(import.meta.dir, "../../core/tests/fixtures/images");
const PNG = new Uint8Array(await fs.readFile(join(FIXTURES, "image.png")));
const PHOTO = new Uint8Array(await fs.readFile(join(FIXTURES, "photo.png")));
const BRIDGE = join(import.meta.dir, "../../mcp/src/stdio-main.ts");
const DAY = 24 * 60 * 60_000;

let remote: Remote;
let logged: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(async () => {
  logged = spyOn(console, "error").mockImplementation(() => undefined);
  remote = await startRemote();
});
afterEach(async () => {
  await remote.close();
  logged.mockRestore();
});

const call = async (agent: Agent, tool: string, args?: Record<string, unknown>) =>
  output(await agent.call(tool, args));
const live = (view: SyncClient) => until(() => view.status.state === "live");
/** `path` as list_files gives it, of the only design. */
async function onlyFile(agent: Agent): Promise<string> {
  const { files } = (await call(agent, "list_files")) as { files: { path: string }[] };
  expect(files).toHaveLength(1);
  return files[0]?.path ?? "";
}
const statusOf = async (path: string, init?: RequestInit) =>
  (await fetch(remote.url + path, init)).status;
const post = (
  headers: Record<string, string>,
  body: Uint8Array | ReadableStream | string = "{}",
): RequestInit => ({
  method: "POST",
  headers,
  body: body as never,
});

test("MCP upload instructions follow the configured origin the agent used", async () => {
  await remote.restart({ urls: ["https://primary.invalid", remote.url] });
  const { shop } = remote.projects;
  const { token } = remote.token("agent", "Tester", { shop: "write" });
  const agent = await remote.agent(token, shop);
  expect(agent.client.getInstructions()).toContain(`${remote.url}/projects/<project ID>/images`);
});

describe("credentials", () => {
  test("a valid one is served; one missing, unknown, expired or revoked is not", async () => {
    const { shop } = remote.projects;
    const { token, id, bearer } = remote.token("agent", "claude", { shop: "write" });
    const agent = await remote.agent(token, shop);
    await call(agent, "create_file", { name: "card" });
    const path = "/mcp";
    const status = (headers: Record<string, string>) => statusOf(path, post(headers));
    const unknown = `od_agent_${"A".repeat(43)}`;
    expect(
      await Promise.all([
        status({}),
        status({ authorization: `Bearer ${unknown}` }),
        status({ authorization: `Basic ${btoa(`claude:${token}`)}` }),
        status({ authorization: token }),
        // In a URL, it would be in the logs of every proxy.
        statusOf(`${path}?token=${token}`, post({})),
      ]),
    ).toEqual([401, 401, 401, 401, 401]);
    const refusal = await fetch(remote.url + path, post({}));
    expect(refusal.headers.get("www-authenticate")).toBe("Bearer");

    const second = remote.store.issue(remote.store.principals()[0]?.id ?? "", 2);
    remote.pass(DAY);
    expect(await status(bearer)).toBe(401);
    await expect(agent.call("list_files")).rejects.toThrow();
    const after = await remote.agent(second.token, shop);
    await call(after, "list_files");
    remote.store.revoke(second.id);
    await expect(after.call("list_files")).rejects.toThrow();
    expect(remote.store.revoke(id)).toBe(true);
  });

  test("the address the MCP of a project had says the new one, the same to anyone (#123)", async () => {
    const { shop, bank } = remote.projects;
    const { bearer } = remote.token("agent", "claude", { shop: "write" });
    const person = remote.token("person", "Ann", { shop: "write" });
    const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const answers = await Promise.all(
      [shop, bank, "0".repeat(16), "..%2f", "card"].flatMap((id) =>
        [bearer, person.bearer, {}, { authorization: "Bearer nothing" }].flatMap((headers) =>
          [post(headers, message), { headers }, { method: "DELETE", headers }].map(async (init) => {
            const response = await fetch(`${remote.url}/projects/${id}/mcp`, init);
            return `${response.status} ${await response.text()}`;
          }),
        ),
      ),
    );
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toStartWith("404 ");
    expect(JSON.parse(answers[0]?.slice(4) ?? "")).toMatchObject({
      jsonrpc: "2.0",
      error: { message: expect.stringContaining(`${remote.url}/mcp now`) },
    });
    expect(logged).not.toHaveBeenCalled();
  });

  test("an agent's opens no view and no session, and a person's calls no tool", async () => {
    const { shop } = remote.projects;
    await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write" });
    const person = remote.token("person", "Ann", { shop: "write" });
    const origin = { origin: remote.url };
    const signIn = (token: string) => post(origin, JSON.stringify({ token }));
    expect(await statusOf("/auth/session", signIn(agent.token))).toBe(403);
    expect(await statusOf("/mcp", post(person.bearer))).toBe(403);
    expect(await statusOf(`/projects/${shop}/sync/documents/x`, { headers: agent.bearer })).toBe(
      403,
    );
    expect(await opens(shop, agent.bearer)).toBe(false);
    expect(await opens(shop, person.bearer)).toBe(true);
  });

  test("a read access reads and opens files, and changes nothing", async () => {
    const { shop } = remote.projects;
    const { pageId, text } = await sameDesign(remote);
    const { token, bearer } = remote.token("agent", "reader", { shop: "read" });
    const agent = await remote.agent(token, shop);
    const { tools } = await agent.client.listTools();
    const names = tools.map(({ name }) => name);
    const others = tools.filter(({ annotations }) => annotations?.readOnlyHint !== true);
    expect(others.map(({ name }) => name)).toEqual(["open_file"]);
    expect(names).toContain("get_tree");
    expect(names).toContain("open_file");
    const writes = ["create_file", "create_page", "add_image", "claim_comment", "checkpoint"];
    for (const name of [...writes, "set_notes"]) expect(names).not.toContain(name);
    const path = await onlyFile(agent);
    await call(agent, "open_file", { path });
    expect(JSON.stringify(await call(agent, "get_tree"))).toContain(pageId);
    await agent.call("create_page", { name: "Mine" }).catch(() => undefined);
    await agent.call("set_notes", { text: "Mine" }).catch(() => undefined);
    expect(await call(agent, "get_notes")).toMatchObject({ length: 0, notes: "" });
    expect(await statusOf(`/projects/${shop}/images`, post(bearer, PNG))).toBe(403);

    const person = remote.token("person", "Bob", { shop: "read" });
    const view = remote.view(person.token, shop, path);
    await live(view);
    expect(await view.execute("renamePage", { pageId, name: "Mine" })).toMatchObject({ ok: false });
    expect(await view.execute("setNotes", { text: "Mine" })).toMatchObject({ ok: false });

    // By hand, past the client: neither the role of the editor, nor a hold on the agents' writes.
    const writer = remote.token("person", "Ann", { shop: "write" });
    const editor = remote.view(writer.token, shop, path);
    await live(editor);
    await until(() => editor.editor === "self");
    const command = {
      name: "renamePage",
      input: { pageId, name: "Mine" },
      copied: [],
      created: [],
    };
    const edit = { kind: "edit", ids: "reader1", entry: "gesture", commands: [command] };
    const heard = await talk(shop, person.bearer, path, (generation) => [
      { type: "take-over" },
      { type: "reserve", generation, n: 1 },
      { type: "operation", generation, n: 2, base: 0, operation: edit },
    ]);
    expect(heard[0]).toMatchObject({ type: "welcome", features: ["presence", "state"] });
    expect(heard.some(({ type }) => type === "editor")).toBe(false);
    expect(heard.at(-1)).toMatchObject({ type: "result", outcome: { reason: "not-allowed" } });
    expect(editor.editor).toBe("self");
    expect(await fs.readFile(join(remote.folder("shop"), "card.opendesign"), "utf8")).toBe(text);
  });
});

test("a view of another machine is told of the document's file by its reference alone", async () => {
  const { shop } = remote.projects;
  const { pageId } = await sameDesign(remote);
  const agent = await remote.agent(remote.token("agent", "a", { shop: "write" }).token, shop);
  const path = await onlyFile(agent);
  const person = remote.token("person", "Ann", { shop: "write" });
  const view = remote.view(person.token, shop, path);
  await live(view);
  await until(() => view.state !== null);
  expect(view.state).toMatchObject({ path, saveError: null });
  // Its folder cannot be written to: why is said without where.
  const folder = remote.folder("shop");
  await fs.chmod(folder, 0o500);
  try {
    const outcome = await view.execute("renamePage", { pageId, name: "Mine" });
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify([outcome, view.state])).not.toContain(remote.base);
  } finally {
    await fs.chmod(folder, 0o700);
  }
});

/** Whether a socket opens there. */
function opens(project: string, headers: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const url = `${remote.url.replace("http", "ws")}/projects/${project}${SYNC_SOCKET_PATH}`;
    const socket = new WebSocket(url, { headers } as never);
    socket.addEventListener("open", () => {
      socket.close();
      resolve(true);
    });
    socket.addEventListener("error", () => resolve(false));
    socket.addEventListener("close", () => resolve(false));
  });
}

/** What a view gets that asks for everything, then sends `messages` once it is welcome. */
function talk(
  project: string,
  headers: Record<string, string>,
  path: string,
  messages: (generation: number) => object[],
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve) => {
    const heard: Record<string, unknown>[] = [];
    const url = `${remote.url.replace("http", "ws")}/projects/${project}${SYNC_SOCKET_PATH}`;
    const socket = new WebSocket(url, { headers } as never);
    socket.addEventListener("open", () => {
      const opened = openDocument(newDocument().text);
      const hello = {
        type: "hello",
        protocols: [2],
        schema: opened.ok ? opened.document.schema : 0,
        features: ["write", "presence", "state"],
        environment: null,
        document: { id: null, path },
        resume: null,
        focused: false,
        editing: true,
      };
      socket.send(JSON.stringify(hello));
    });
    socket.addEventListener("message", ({ data }) => {
      const message = JSON.parse(String(data)) as Record<string, unknown>;
      heard.push(message);
      if (message.type === "welcome") {
        for (const each of messages(message.generation as number)) {
          socket.send(JSON.stringify(each));
        }
      }
      if (message.type === "result") socket.close();
    });
    socket.addEventListener("close", () => resolve(heard));
  });
}

describe("two agents of the same name", () => {
  test("have separate claims, checkpoints, undo and transactions", async () => {
    const { shop } = remote.projects;
    const [one, two] = await Promise.all(
      [1, 2].map(() =>
        remote.agent(remote.token("agent", "claude", { shop: "write" }).token, shop),
      ),
    );
    if (one === undefined || two === undefined) throw new Error("No agent.");
    const { path, pageId } = (await call(one, "create_file", { name: "card" })) as Record<
      string,
      string
    >;
    const board = async (agent: Agent, name: string) =>
      (await call(agent, "create_artboard", { file: path, pageId, name, width: 9, height: 9 }))
        .nodeId as string;
    const first = await board(one, "One's");
    const { checkpointId } = await call(one, "checkpoint", { file: path, name: "before" });
    const second = await board(two, "Two's");

    // A comment of the person, and who has it.
    const person = remote.token("person", "Ann", { shop: "write" });
    const view = remote.view(person.token, shop, path as string);
    await live(view);
    expect(await view.execute("addComment", { nodeId: first, text: "Bigger" })).toMatchObject({
      ok: true,
    });
    const [commentId] = Object.keys(view.document?.comments ?? {});
    await call(one, "claim_comment", { file: path, commentId });
    const taken = await refused(two, "claim_comment", { file: path, commentId });
    expect(taken).toMatchObject({ kind: "claim" });
    expect(taken.message).toMatch(/claude#[0-9a-f]{12}/);

    expect((await call(two, "list_checkpoints", { file: path })).checkpoints).toEqual([]);
    expect(await refused(two, "undo_my_changes", { file: path, to: checkpointId })).toMatchObject({
      kind: "undo",
    });
    const { transactionId } = await call(one, "begin_transaction", { file: path });
    for (const tool of ["commit_transaction", "get_transaction_diff", "rollback_transaction"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const { kind, reason } = await refused(two, tool, { file: path, transactionId });
      expect({ tool, kind, reason }).toEqual({
        tool,
        kind: "transaction",
        reason: "unknown-transaction",
      });
    }
    expect(
      await refused(two, "create_page", { file: path, name: "Theirs", transactionId }),
    ).toMatchObject({
      reason: "unknown-transaction",
    });
    await call(one, "rollback_transaction", { file: path, transactionId });

    await call(two, "undo_my_changes", { file: path });
    const tree = JSON.stringify(await call(one, "get_tree", { file: path }));
    expect(tree).toContain(first);
    expect(tree).not.toContain(second);
  });

  test("a name a client declares gives nothing", async () => {
    const { shop } = remote.projects;
    const [mine, theirs] = [
      remote.token("agent", "claude", { shop: "write" }),
      remote.token("agent", "codex", { shop: "write" }),
    ];
    const agent = await remote.agent(mine.token, shop);
    const { path, pageId } = await call(agent, "create_file", { name: "card" });
    await call(agent, "create_page", { file: path, name: "Mine" });
    const signature = `claude#${mine.principal.slice(0, 12)}`;
    const other = await remote.agent(theirs.token, shop, signature);
    expect(other.client.getInstructions()).toContain(`codex#${theirs.principal.slice(0, 12)}`);
    await other.call("undo_my_changes", { file: path });
    const { pages } = (await call(other, "get_tree", { file: path })) as {
      pages: { id: string }[];
    };
    expect(pages.map(({ id }) => id)).toContain(pageId as string);
    expect(pages).toHaveLength(2);
  });
});

/** Two agents in one design, each with a page of its own: those left once the first undid. */
async function left(tokens: readonly [string, string]) {
  const { shop } = remote.projects;
  const [a, b] = await Promise.all(tokens.map((token) => remote.agent(token, shop, "same")));
  if (a === undefined || b === undefined) throw new Error("No agent.");
  const { path: file } = await call(a, "create_file", { name: "card" });
  await call(a, "create_page", { file, name: "A" });
  await call(b, "create_page", { file, name: "B" });
  const names = async () =>
    ((await call(b, "get_tree", { file })) as { pages: { name: string }[] }).pages
      .map(({ name }) => name)
      .filter((name) => name.length === 1);
  const seen = await call(a, "undo_my_changes", { file, preview: true });
  expect(await names()).toEqual(["A", "B"]);
  const { entries } = await call(a, "undo_my_changes", { file });
  expect(seen.entries).toBe(entries);
  return { names: await names(), whose: seen.whose as string };
}

describe("whose work undo_my_changes takes back", () => {
  test("two tokens of one principal are one author, and the preview says so", async () => {
    const { shop } = remote.projects;
    const { token, principal } = remote.token("agent", "claude", { shop: "write" });
    const second = remote.store.issue(principal, 1);
    const { names, whose } = await left([token, second.token]);
    expect(names).toEqual([]);
    expect(whose).toContain("every client that connects with the same access as you");
    expect(whose).toContain(`claude#${principal.slice(0, 12)}`);
    expect(whose).not.toContain(shop);
  });

  test("two principals of one label are two", async () => {
    const one = remote.token("agent", "claude", { shop: "write" });
    const other = remote.token("agent", "claude", { shop: "write" });
    const { names, whose } = await left([one.token, other.token]);
    expect(names).toEqual(["B"]);
    expect(whose).toContain(`claude#${one.principal.slice(0, 12)}`);
  });
});

/** What each tool takes to say its project, by its schema. */
async function toolsOf(agent: Agent) {
  const { tools } = await agent.client.listTools();
  return tools.map(({ name, inputSchema }) => {
    const { required = [] } = inputSchema as { required?: string[] };
    return { name, by: required.find((each) => ["file", "path", "project"].includes(each)) };
  });
}
/** Another project, with the same design as the others. */
async function another(name: string) {
  const folder = join(remote.base, name);
  await fs.mkdir(folder);
  await fs.copyFile(
    join(remote.folder("shop"), "card.opendesign"),
    join(folder, "card.opendesign"),
  );
  return { folder, id: remote.store.addProject(name, folder).id };
}
/** Those whose images, fonts and catalogue were made: the ones that were opened. */
const openedProjects = () => fs.readdir(join(remote.data, "projects")).catch(() => []);
const listOf = async (agent: Agent, args?: Record<string, unknown>) =>
  (await call(agent, "list_files", args)) as {
    projects: { id: string; name: string; writes: boolean; unavailable?: true }[];
    files: { project: string; path: string; name: string; pages: number | null }[];
    total: number;
  };

// The project of a call is the one its reference names (#123): the server has one MCP for all of them.
describe("one session, several projects", () => {
  test("every tool is refused where it may not go, alike, and says nothing of what it may not name", async () => {
    const { shop, bank } = remote.projects;
    const { pageId, text } = await sameDesign(remote);
    const vault = await another("Vault");
    const { token, principal } = remote.token("agent", "claude", {
      shop: "write",
      bank: "read",
    });
    // The references are those someone let in would be given.
    remote.store.grant(principal, vault.id, "write");
    const agent = await remote.agent(token);
    const { files } = await listOf(agent);
    remote.store.grant(principal, vault.id, null);
    const pathOf = (id: string) => files.find(({ project }) => project === id)?.path ?? "";
    const ids = { pageId, artboardId: "a", textId: "t", commentId: "c", transactionId: "x" };
    const calls = everyCall(ids);

    const tools = await toolsOf(agent);
    const reader = await remote.agent(remote.token("agent", "reader", { bank: "read" }).token);
    const reads = new Set((await toolsOf(reader)).map(({ name }) => name));
    expect(tools.filter(({ by }) => by === undefined).map(({ name }) => name)).toEqual([
      "get_guide",
      "list_files",
    ]);
    const check = async ({ name, by }: { name: string; by?: string }) => {
      const args = calls[name];
      if (args === undefined) throw new Error(`${name} has no call in everyCall.`);
      if (by === undefined) return;
      const none = await refused(agent, name, args);
      expect({ name, reason: none.reason }).toEqual({
        name,
        reason: by === "project" ? "project-required" : "file-required",
      });
      const never = "0".repeat(16);
      const others =
        by === "project"
          ? [vault.id, never, "Vault", ""]
          : [pathOf(vault.id), pathOf(vault.id).replace(vault.id, never), vault.folder, "x"];
      const answers = await Promise.all(
        others.map((other) => agent.call(name, { ...args, [by]: other })),
      );
      const said = new Set(answers.map((answer) => JSON.stringify(answer)));
      expect({ name, answers: said.size }).toEqual({ name, answers: 1 });
      expect(answers[0]?.isError).toBe(true);
      for (const word of ["Vault", vault.id, remote.base]) {
        expect(JSON.stringify([none, ...said])).not.toContain(word);
      }
      if (reads.has(name)) return;
      const there = by === "project" ? bank : pathOf(bank);
      const { reason } = await refused(agent, name, { ...args, [by]: there });
      expect({ name, reason }).toEqual({ name, reason: "read-only" });
    };
    for (const tool of tools) {
      // oxlint-disable-next-line no-await-in-loop -- one tool after the other
      await check(tool);
    }
    const folders = [remote.folder("shop"), remote.folder("bank"), vault.folder];
    const texts = folders.map((folder) => fs.readFile(join(folder, "card.opendesign"), "utf8"));
    expect(await Promise.all(texts)).toEqual([text, text, text]);
    expect(await Promise.all(folders.map((folder) => fs.readdir(folder)))).toEqual(
      folders.map(() => ["card.opendesign"]),
    );
    expect(await openedProjects()).not.toContain(vault.id);
    expect(await openedProjects()).not.toContain(shop);
    // Nor in the log, where nothing of this is a problem.
    expect(logged).not.toHaveBeenCalled();
  }, 60_000);

  test("an invitation to one more is enough, with the tools it gives", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const { token, principal } = remote.token("agent", "claude", { shop: "read" });
    const agent = await remote.agent(token);
    expect((await listOf(agent)).projects).toEqual([{ id: shop, name: "Shop", writes: false }]);
    expect((await toolsOf(agent)).map(({ name }) => name)).not.toContain("create_file");

    remote.store.grant(principal, bank, "write");
    expect((await listOf(agent)).projects).toEqual([
      { id: bank, name: "Bank", writes: true },
      { id: shop, name: "Shop", writes: false },
    ]);
    expect((await toolsOf(agent)).map(({ name }) => name)).toContain("create_file");
    const { path } = await call(agent, "create_file", { project: bank, name: "new" });
    expect(await fs.readdir(remote.folder("bank"))).toContain("new.opendesign");
    // Reads in one, writes in the other.
    const { files } = await listOf(agent, { project: shop });
    await call(agent, "open_file", { path: files[0]?.path });
    await call(agent, "get_document_info", { file: files[0]?.path });
    await call(agent, "create_page", { file: path, name: "From the shop" });
    expect(await refused(agent, "create_page", { file: files[0]?.path, name: "No" })).toMatchObject(
      {
        reason: "read-only",
      },
    );

    remote.store.grant(principal, bank, null);
    expect((await listOf(agent)).projects.map(({ id }) => id)).toEqual([shop]);
    expect((await toolsOf(agent)).map(({ name }) => name)).not.toContain("create_file");
    expect((await refused(agent, "get_tree", { file: path })).reason).toBe("invalid-path");
  });

  test("fifty are listed with none opened, and one that is broken or slow keeps no other", async () => {
    await sameDesign(remote);
    const { token, principal } = remote.token("agent", "claude");
    const { shop, bank } = remote.projects;
    const many = [shop, bank];
    for (let i = many.length; i < 50; i++) {
      // oxlint-disable-next-line no-await-in-loop -- in the order of their names
      many.push((await another(`Project ${i}`)).id);
    }
    for (const id of many) remote.store.grant(principal, id, id === shop ? "read" : "write");
    const agent = await remote.agent(token);
    const all = await listOf(agent, { limit: 100 });
    expect(all.projects.map(({ id }) => id).toSorted()).toEqual(many.toSorted());
    expect(new Set(all.files.map(({ project }) => project)).size).toBe(50);
    expect(all.total).toBe(50);
    expect(await openedProjects()).toEqual([]);
    const path = all.files.find(({ project }) => project === bank)?.path;
    await call(agent, "open_file", { path });
    expect(await openedProjects()).toEqual([bank]);

    const [slow = "", broken = ""] = many.slice(2);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let looks = 0;
    await remote.restart({
      listing: {
        waitMs: 100,
        designsOf: async (project, store) => {
          if (project.id === slow) {
            looks += 1;
            await held;
          }
          return designsOfClosed(project, store);
        },
      },
    });
    await fs.rm(remote.store.project(broken)?.folder ?? "", { recursive: true });
    const again = await remote.agent(token);
    const rest = await listOf(again, { limit: 100 });
    const { projects } = rest;
    expect(projects).toHaveLength(50);
    expect(
      projects
        .filter((each) => each.unavailable)
        .map(({ id }) => id)
        .toSorted(),
    ).toEqual([slow, broken].toSorted());
    expect(rest.total).toBe(48);
    // Where the folders are is for the log alone.
    expect(JSON.stringify(rest)).not.toContain(remote.base);
    // Not looked at again before the first look ended.
    await listOf(again);
    expect(looks).toBe(1);
    release();
    await until(async () => {
      const { projects: now } = await listOf(again, { project: slow });
      return now[0]?.unavailable !== true;
    });
    expect(await refused(again, "create_file", { project: broken, name: "x" })).toMatchObject({
      kind: "host",
      reason: "project-unavailable",
    });
  }, 60_000);

  test("a design whose pages cannot be read in time keeps no other, nor its own project", async () => {
    await sameDesign(remote);
    const { shop, bank } = remote.projects;
    await fs.copyFile(
      join(remote.folder("shop"), "card.opendesign"),
      join(remote.folder("shop"), "stuck.opendesign"),
    );
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let reads = 0;
    await remote.restart({
      listing: {
        waitMs: 100,
        designsOf: async (...asked) => {
          const designs = await designsOfClosed(...asked);
          const stuck = designs.find(({ name }) => name === "stuck");
          if (stuck !== undefined) {
            const { pages } = stuck;
            stuck.pages = async () => {
              reads += 1;
              await held;
              return pages();
            };
          }
          return designs;
        },
      },
    });
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "read", bank: "read" }).token,
    );
    const countsIn = async (project: string) =>
      (await listOf(agent, { project })).files.map(({ name, pages }) => [name, pages]);
    const all = await listOf(agent);
    expect(all.projects.some(({ unavailable }) => unavailable)).toBe(false);
    expect(all.files).toHaveLength(3);
    expect(all.files.find(({ project }) => project === bank)?.pages).toBe(1);
    expect(all.files.find(({ name }) => name === "stuck")?.pages).toBeNull();
    // Not read again before the first read ended.
    await listOf(agent);
    expect(reads).toBe(1);
    release();
    await until(async () => (await countsIn(shop)).every(([, pages]) => pages === 1));
  }, 60_000);

  test("a project whose access ends while it is listed alone is no empty project", async () => {
    await sameDesign(remote);
    const { bank } = remote.projects;
    const { token, principal } = remote.token("agent", "claude", { shop: "read", bank: "read" });
    await remote.restart({
      listing: {
        designsOf: async (project, ...rest) => {
          if (project.id === bank) remote.store.grant(principal, bank, null);
          return designsOfClosed(project, ...rest);
        },
      },
    });
    const agent = await remote.agent(token);
    expect((await refused(agent, "list_files", { project: bank })).reason).toBe("access-ended");
    expect((await refused(agent, "list_files", { project: bank })).reason).toBe("unknown-project");
  });

  test("the pages of a design that is not open are counted once for each state of its file", async () => {
    await sameDesign(remote);
    const project = remote.store.project(remote.projects.shop)!;
    const counts: PageCounts = new Map();
    const count = async () => {
      const [design] = await designsOfClosed(project, remote.store, counts);
      return design?.pages();
    };
    expect(await count()).toBe(1);
    const path = join(remote.folder("shop"), "card.opendesign");
    const known = counts.get(project.id)?.get(path);
    expect(known?.pages).toBe(1);
    // What is kept is what is answered, until the file changes.
    known!.pages = 7;
    expect(await count()).toBe(7);
    await fs.appendFile(path, "\n");
    expect(await count()).toBe(1);
    await fs.rm(path);
    expect(await count()).toBeUndefined();
    expect(counts.get(project.id)?.size).toBe(0);
  });

  test("an open project whose folder went is said unavailable, as one that is not open", async () => {
    await sameDesign(remote);
    const { shop, bank } = remote.projects;
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "read", bank: "read" }).token,
    );
    const { files } = await listOf(agent);
    await call(agent, "open_file", { path: files.find(({ project }) => project === shop)?.path });
    expect(await openedProjects()).toEqual([shop]);
    await fs.rename(remote.folder("shop"), `${remote.folder("shop")}-away`);
    const gone = await listOf(agent);
    expect(gone.projects.filter((each) => each.unavailable).map(({ id }) => id)).toEqual([shop]);
    expect(gone.files.map(({ project }) => project)).toEqual([bank]);
    await fs.rename(`${remote.folder("shop")}-away`, remote.folder("shop"));
    expect((await listOf(agent)).files).toHaveLength(2);
  });

  test("a commit asked again with another design of the project is not said to be done there", async () => {
    await sameDesign(remote);
    const agent = await remote.agent(remote.token("agent", "claude", { shop: "write" }).token);
    const { path: other } = await call(agent, "create_file", {
      project: remote.projects.shop,
      name: "Other",
    });
    const file = (await listOf(agent)).files.find(({ name }) => name === "card")?.path ?? "";
    await call(agent, "open_file", { path: file });
    const { transactionId } = await call(agent, "begin_transaction", { file });
    await call(agent, "create_page", { file, name: "Staged", transactionId });
    await call(agent, "commit_transaction", { file, transactionId });
    const again = { file: other, transactionId };
    expect((await refused(agent, "commit_transaction", again)).reason).toBe("file-mismatch");
    // Its own, by any name after its IDs: a lost answer is given again.
    for (const own of [file, file.replace(/[^/]+$/, "Former.opendesign")]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer, then the other
      expect(await call(agent, "commit_transaction", { file: own, transactionId })).toMatchObject({
        alreadyCommitted: true,
        file,
      });
    }
  });

  test("a bridge whose agent leaves drops what it had begun in each", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const { bearer } = remote.token("agent", "claude", { shop: "write", bank: "write" });
    const headers = join(remote.base, "headers");
    await fs.writeFile(headers, `Authorization: ${bearer.authorization}\n`);
    const over = (url: string) =>
      connectAgentByStdio(
        [process.execPath, BRIDGE, "--url", url, "--headers", headers],
        "claude",
        {},
      );
    const leaving = await over(remote.mcp);
    const { files } = await listOf(leaving);
    const begun = await Promise.all(
      files.map(async ({ path: file }) => {
        await call(leaving, "open_file", { path: file });
        const { transactionId } = await call(leaving, "begin_transaction", { file });
        return { file, transactionId };
      }),
    );
    expect(files.map(({ project }) => project).toSorted()).toEqual([shop, bank].toSorted());
    await leaving.close();
    const next = await remote.agent(bearer.authorization?.split(" ")[1] ?? "");
    await until(async () => {
      const ended = await Promise.all(
        begun.map((each) => refused(next, "commit_transaction", each)),
      );
      return ended.every(({ reason }) => reason === "transaction-ended");
    });

    // One still set to the address of a project: its agent is told, and has no tool.
    const former = await over(`${remote.url}/projects/${shop}/mcp`);
    try {
      expect(former.client.getInstructions()).toContain("at its `/mcp`");
      expect((await refused(former, "list_files")).message).toContain(`${remote.url}/mcp now`);
    } finally {
      await former.close();
    }
  });
});

describe("two projects with the same IDs", () => {
  test("a call reaches its own, whatever else it names, and no hint tells of the other", async () => {
    const { shop, bank } = remote.projects;
    const { pageId, text } = await sameDesign(remote);
    // One session with an access to both: the project is what each call says.
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "write", bank: "write" }).token,
    );
    const { files } = (await call(agent, "list_files")) as {
      files: { project: string; path: string }[];
    };
    const of = (project: string) => files.find((each) => each.project === project)?.path ?? "";
    const [ours, theirs] = [of(shop), of(bank)];
    expect(ours).toStartWith(`opendesign://${shop}/`);
    expect(theirs).toStartWith(`opendesign://${bank}/`);
    await Promise.all([ours, theirs].map((path) => call(agent, "open_file", { path })));
    await call(agent, "rename_page", { file: ours, pageId, name: "Shop's" });
    expect(await fs.readFile(join(remote.folder("bank"), "card.opendesign"), "utf8")).toBe(text);
    const { checkpointId } = await call(agent, "checkpoint", { file: ours, name: "Shop's" });
    const made = await call(agent, "create_page", { file: ours, name: "Secret of the shop" });
    await call(agent, "set_notes", { file: ours, text: "Secret of the shop" });
    const { nodeId } = await call(agent, "create_artboard", {
      file: ours,
      pageId,
      name: "Secret of the shop",
      width: 9,
      height: 9,
    });
    const { src } = await call(agent, "add_image", {
      project: shop,
      source: `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
    });
    const { transactionId } = await call(agent, "begin_transaction", { file: ours });

    // What is the shop's, in calls for the bank.
    const file = theirs;
    const errors = await Promise.all([
      refused(agent, "commit_transaction", { file, transactionId }),
      refused(agent, "get_transaction_diff", { file, transactionId }),
      refused(agent, "rollback_transaction", { file, transactionId }),
      refused(agent, "rollback_transaction", { file }),
      refused(agent, "create_page", { file, name: "Mine", transactionId }),
      refused(agent, "get_tree", { file, transactionId }),
      refused(agent, "undo_my_changes", { file, to: checkpointId }),
      refused(agent, "rename_page", { file, pageId: made.pageId, name: "Mine" }),
      refused(agent, "get_node", { file, nodeIds: [nodeId] }),
      refused(agent, "get_jsx", { file, nodeId }),
      refused(agent, "get_tailwind", { file, nodeId }),
      refused(agent, "duplicate_nodes", { file, nodeIds: [nodeId], parent: pageId }),
      refused(agent, "start_working_on_nodes", { file, nodeIds: [nodeId] }),
    ]);
    expect(errors.slice(0, 3).map(({ reason }) => reason)).toEqual(
      Array.from({ length: 3 }, () => "unknown-transaction"),
    );
    // An image of the shop, in a design of the bank.
    const inserted = await call(agent, "insert_html", {
      file,
      parent: pageId,
      html: `<div><img src="${src as string}" style="width: 9px; height: 9px"></div>`,
    });
    expect(JSON.stringify(inserted.diagnostics)).toContain("unknown-asset");
    await call(agent, "undo_my_changes", { file });
    expect((await call(agent, "list_checkpoints", { file })).checkpoints).toEqual([]);
    const said = JSON.stringify([
      errors,
      inserted,
      await call(agent, "get_document_info", { file }),
      await call(agent, "get_notes", { file }),
      await call(agent, "get_selection", { file }),
      await call(agent, "wait_for_changes", { file, timeoutMs: 0, authors: "all" }),
    ]);
    for (const secret of [`opendesign://${shop}`, "Secret of the shop", "Shop's", remote.base]) {
      expect(said).not.toContain(secret);
    }

    // An undo in one leaves the other as it was, and so does the end of the marks.
    await call(agent, "create_page", { file, name: "Of the bank" });
    await call(agent, "rollback_transaction", { file: ours, transactionId });
    await call(agent, "finish_working_on_nodes", { file });
    const shopText = () => fs.readFile(join(remote.folder("shop"), "card.opendesign"), "utf8");
    const before = await shopText();
    await call(agent, "undo_my_changes", { file });
    expect(await shopText()).toBe(before);
    expect(before).toContain("Secret of the shop");
  });

  test("a view of one is no view of the other, nor of another person", async () => {
    const { shop, bank } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write", bank: "write" });
    const path = await onlyFile(await remote.agent(agent.token, shop));
    const ann = remote.token("person", "Ann", { shop: "write", bank: "write" });
    const bob = remote.token("person", "Bob", { shop: "write" });
    const view = remote.view(ann.token, shop, path);
    await live(view);
    expect(view.document?.pages[pageId]).toBeDefined();
    const { scope } = view;
    if (scope === null) throw new Error("Not connected.");
    const snapshot = snapshotPath(scope);
    const at = (project: string, headers: Record<string, string>) =>
      statusOf(`/projects/${project}${snapshot}`, { headers });
    expect(
      await Promise.all([
        at(shop, ann.bearer),
        at(shop, bob.bearer),
        at(shop, {}),
        at(bank, ann.bearer),
        at(bank, bob.bearer),
      ]),
    ).toEqual([200, 403, 401, 403, 404]);

    const elsewhere = remote.view(ann.token, bank, path);
    await until(() => elsewhere.status.state === "failed");
    expect(elsewhere.status).toMatchObject({ reason: "cannot-open" });
    // The document's own ID says nothing there either, and another's view cannot be taken over.
    for (const [project, { bearer }] of [
      [bank, ann],
      [shop, bob],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const first = await firstMessage(project, bearer, {
        environment: scope.environment,
        document: { id: scope.document, path: null },
        resume: { view: scope.view, generation: scope.generation, revision: null },
      });
      if (project === bank) expect(first).toMatchObject({ reason: "unknown-document" });
      else {
        expect(first).toMatchObject({ type: "welcome", resumed: false });
        expect((first as { view: string }).view).not.toBe(scope.view);
      }
    }
    expect(view.status.state).toBe("live");
  });
});

/** What is answered to a `hello` with those fields. */
function firstMessage(
  project: string,
  headers: Record<string, string>,
  fields: Record<string, unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const url = `${remote.url.replace("http", "ws")}/projects/${project}${SYNC_SOCKET_PATH}`;
    const socket = new WebSocket(url, { headers } as never);
    socket.addEventListener("open", () => {
      const opened = openDocument(newDocument().text);
      const schema = opened.ok ? opened.document.schema : 0;
      const hello = { type: "hello", protocols: [2], schema, features: [], focused: false };
      socket.send(JSON.stringify({ ...hello, editing: false, ...fields }));
    });
    socket.addEventListener("message", ({ data }) => {
      const message = parseSyncServerMessage(JSON.parse(String(data)));
      socket.close();
      resolve(message.ok ? message.value : message);
    });
    socket.addEventListener("error", () => reject(new Error("The socket did not open.")));
  });
}

describe("revocation", () => {
  test("ends the waits and the views that are open, and refuses what comes next", async () => {
    const { shop } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write" });
    const kept = remote.token("agent", "claude", { shop: "write" });
    const ann = remote.token("person", "Ann", { shop: "write" });
    const bob = remote.token("person", "Bob", { shop: "write" });
    const mcp = await remote.agent(agent.token, shop);
    const path = await onlyFile(mcp);
    await call(mcp, "open_file", { path });
    const other = await remote.agent(kept.token, shop);
    const [annView, bobView] = [
      remote.view(ann.token, shop, path),
      remote.view(bob.token, shop, path),
    ];
    await Promise.all([live(annView), live(bobView)]);

    const { cursor } = await call(mcp, "wait_for_changes", { timeoutMs: 0 });
    const ended = mcp.call("wait_for_changes", { since: cursor, timeoutMs: 40_000 }).then(
      () => "answered",
      () => "ended",
    );
    // It runs: the server has it.
    await Bun.sleep(100);
    remote.store.revoke(agent.id);
    remote.store.grant(ann.principal, shop, null);
    expect(await ended).toBe("ended");
    await until(() => annView.status.state === "failed");
    expect(annView.status).toMatchObject({ reason: "access-ended" });
    await call(other, "rename_page", { file: path, pageId, name: "After" });
    await until(() => bobView.document?.pages[pageId]?.name === "After");
    expect(annView.document?.pages[pageId]?.name).not.toBe("After");
    expect(await opens(shop, ann.bearer)).toBe(false);
  });

  test("a live person's grant changes release the editor and renegotiate writing", async () => {
    const { shop } = remote.projects;
    await sameDesign(remote);
    const bot = remote.token("agent", "Bot", { shop: "read" });
    const path = await onlyFile(await remote.agent(bot.token, shop));
    const ann = remote.token("person", "Ann", { shop: "write" });
    const bob = remote.token("person", "Bob", { shop: "write" });
    const first = remote.view(ann.token, shop, path);
    await until(() => first.editor === "self");
    const id = first.scope?.view;
    remote.store.grant(ann.principal, shop, "read");
    await until(() => first.status.state === "live" && !first.features.includes("write"));
    expect(first.editor).toBe("nobody");
    expect(first.scope?.view).toBe(id);
    const second = remote.view(bob.token, shop, path);
    await until(() => second.editor === "self");
    remote.store.grant(ann.principal, shop, "write");
    await until(() => first.features.includes("write") && first.editor === "other");
    expect(second.editor).toBe("self");
    first.takeOver();
    await until(() => first.editor === "self" && second.editor === "other");
  });

  test("between two looks at what is open, nothing more is sent or made", async () => {
    await remote.restart({ checkEveryMs: 60_000 });
    const { shop } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write" });
    const mcp = await remote.agent(agent.token, shop);
    const path = await onlyFile(mcp);
    await call(mcp, "open_file", { path });
    const ann = remote.token("person", "Ann", { shop: "write" });
    const [follows, writes] = [
      remote.view(ann.token, shop, path),
      remote.view(ann.token, shop, path),
    ];
    await Promise.all([live(follows), live(writes)]);
    // Taken down to reading: the view goes on, and changes nothing more.
    remote.store.grant(ann.principal, shop, "read");
    expect(await writes.execute("renamePage", { pageId, name: "Late" })).toMatchObject({
      ok: false,
      reason: "not-allowed",
    });
    // Nor does it hold what agents write, or take the place of who edits.
    writes.reserve(writes.begin());
    follows.takeOver();
    await Bun.sleep(100);
    // An agent that waited for one who holds the design would be refused: `call` would throw.
    await call(mcp, "rename_page", { pageId, name: "Page 1" });
    expect([writes.editor, follows.editor].filter((who) => who === "self")).toHaveLength(1);
    remote.store.grant(ann.principal, shop, null);
    await call(mcp, "rename_page", { pageId, name: "Secret" });
    await until(() => follows.status.state === "failed" && writes.status.state === "failed");
    expect(follows.document?.pages[pageId]?.name).toBe("Page 1");
  });

  test("a write that waited for an image is not made once the access ended", async () => {
    const { shop } = remote.projects;
    const pictures = await startPictures();
    await remote.restart({ network: pictures.network, checkEveryMs: 60_000 });
    const { token, id } = remote.token("agent", "claude", { shop: "write" });
    const agent = await remote.agent(token, shop);
    const { pageId } = await call(agent, "create_file", { name: "card" });
    const { nodeId } = await call(agent, "create_artboard", {
      pageId,
      name: "B",
      width: 90,
      height: 90,
    });
    const file = join(remote.folder("shop"), "card.opendesign");
    const before = await fs.readFile(file, "utf8");
    pictures.before = async () => void remote.store.revoke(id);
    const html = `<img src="${pictures.url}/image.png" style="width: 5px; height: 3px">`;
    await agent.call("insert_html", { parent: nodeId, html }).then(
      (result) => expect(result.isError).toBe(true),
      () => undefined,
    );
    expect(await fs.readFile(file, "utf8")).toBe(before);
    // Nor is the image kept, asked for alone or by the HTML.
    const second = remote.token("agent", "claude", { shop: "write" });
    const other = await remote.agent(second.token, shop);
    pictures.before = async () => void remote.store.revoke(second.id);
    await other.call("add_image", { source: `${pictures.url}/image.png` }).catch(() => undefined);
    const assets = await fs.readdir(join(remote.data, "projects", shop, "assets"));
    expect(assets.filter((name) => /^[0-9a-f]{64}$/.test(name))).toEqual([]);
    await pictures.close();
  });

  test("what waits its turn when the access ends is not made, whoever asked it", async () => {
    await remote.restart({ checkEveryMs: 60_000 });
    const { shop } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const file = join(remote.folder("shop"), "card.opendesign");
    const made = async (name: string) => {
      const { token, principal } = remote.token("agent", name, { shop: "write" });
      return { principal, agent: await remote.agent(token, shop) };
    };
    const [first, writer, undoer, committer, creator] = await Promise.all(
      ["first", "writer", "undoer", "committer", "creator"].map(made),
    );
    if (!first || !writer || !undoer || !committer || !creator) throw new Error("No agent.");
    const path = await onlyFile(first.agent);
    await Promise.all([undoer, committer, writer].map(({ agent }) => onlyFile(agent)));
    await call(first.agent, "open_file", { path });
    const ann = remote.token("person", "Ann", { shop: "write" });
    const view = remote.view(ann.token, shop, path);
    await live(view);
    await call(undoer.agent, "create_page", { name: "Undone by no one" });
    const { transactionId } = await call(committer.agent, "begin_transaction");
    await call(committer.agent, "create_page", { name: "Staged", transactionId });

    const answers: Promise<unknown>[] = [];
    const later = (agent: Agent, tool: string, args: Record<string, unknown>) =>
      answers.push(agent.call(tool, args).catch(() => undefined));
    await withDesignLock(file, async () => {
      // This one has begun, and waits for the disk: the others wait for it.
      later(first.agent, "create_page", { name: "First" });
      await Bun.sleep(100);
      // Taken back before the commit's turn: the document is again the one its block was made on.
      later(first.agent, "undo_my_changes", {});
      answers.push(view.execute("renamePage", { pageId, name: "Late" }));
      later(writer.agent, "create_page", { name: "Late" });
      later(undoer.agent, "undo_my_changes", {});
      later(committer.agent, "commit_transaction", { transactionId });
      await Bun.sleep(100);
      for (const { principal } of [ann, writer, undoer, committer]) {
        remote.store.grant(principal, shop, "read");
      }
      return { ok: true };
    });
    await Promise.all(answers);
    const text = await fs.readFile(file, "utf8");
    expect(text).toContain("Undone by no one");
    expect(text).not.toContain("Late");
    expect(text).not.toContain("Staged");

    const created = join(remote.folder("shop"), "late.opendesign");
    await withDesignLock(created, async () => {
      later(creator.agent, "create_file", { name: "late" });
      await Bun.sleep(100);
      remote.store.grant(creator.principal, shop, "read");
      return { ok: true };
    });
    await Promise.all(answers);
    expect(await fs.readdir(remote.folder("shop"))).not.toContain("late.opendesign");
  });

  test("a writer taken down to reading ends what it runs, and changes nothing more", async () => {
    const { shop } = remote.projects;
    await sameDesign(remote);
    const { token, principal } = remote.token("agent", "claude", { shop: "write" });
    const mcp = await remote.agent(token, shop);
    const path = await onlyFile(mcp);
    await call(mcp, "open_file", { path });
    const { cursor } = await call(mcp, "wait_for_changes", { timeoutMs: 0 });
    const ended = mcp.call("wait_for_changes", { since: cursor, timeoutMs: 40_000 }).then(
      () => "answered",
      () => "ended",
    );
    await Bun.sleep(100);
    remote.store.grant(principal, shop, "read");
    expect(await ended).toBe("ended");
    expect((await call(mcp, "get_document_info", {})).document).toMatchObject({ path });
  });

  test("a call whose end comes once the access ended does nothing", async () => {
    const pictures = await startPictures();
    await remote.restart({ network: pictures.network, checkEveryMs: 60_000 });
    const { shop } = remote.projects;
    await sameDesign(remote);
    const { token, principal, bearer } = remote.token("agent", "claude", { shop: "write" });
    const mcp = await remote.agent(token, shop);
    await call(mcp, "open_file", { path: await onlyFile(mcp) });
    const { transactionId } = await call(mcp, "begin_transaction");
    await call(mcp, "create_page", { name: "Late", transactionId });
    const file = await onlyFile(mcp);

    const headers = {
      ...bearer,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    /** Its headers and half of its body leave now, the rest after `rest`. */
    const slowly = (name: string, args: Record<string, unknown>, rest: Promise<void>) => {
      const message = { jsonrpc: "2.0", id: 1, method: "tools/call" };
      const bytes = Buffer.from(JSON.stringify({ ...message, params: { name, arguments: args } }));
      const body = new ReadableStream({
        async start(controller) {
          controller.enqueue(bytes.subarray(0, 20));
          await rest;
          controller.enqueue(bytes.subarray(20));
          controller.close();
        },
      });
      return fetch(remote.mcp, post(headers, body)).then((response) => response.text());
    };
    const { promise, resolve } = Promise.withResolvers<void>();
    const answers = [
      slowly("commit_transaction", { file, transactionId }, promise),
      slowly("add_image", { project: shop, source: `${pictures.url}/a.png` }, promise),
      slowly("create_file", { project: shop, name: "late" }, promise),
    ];
    await Bun.sleep(300);
    remote.store.grant(principal, shop, "read");
    resolve();
    for (const answer of await Promise.all(answers)) expect(answer).toContain("read-only");
    expect(await fs.readdir(remote.folder("shop"))).toEqual(["card.opendesign"]);
    const text = await fs.readFile(join(remote.folder("shop"), "card.opendesign"), "utf8");
    expect(text).not.toContain("Late");
    expect(pictures.hits).toEqual([]);
  });

  test("a project removed is served no more, and its views end", async () => {
    let ended = 0;
    await remote.restart({ renderer: { ...NO_RENDERS, close: async () => void ended++ } });
    const { shop } = remote.projects;
    await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write" });
    const path = await onlyFile(await remote.agent(agent.token, shop));
    const view = remote.view(remote.token("person", "Ann", { shop: "read" }).token, shop, path);
    await live(view);
    // Two agents have a transaction open there.
    const other = remote.token("agent", "claude", { shop: "write" });
    for (const { token } of [agent, other]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const client = await remote.agent(token, shop);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await call(client, "open_file", { path });
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await call(client, "begin_transaction", { file: path });
    }
    remote.store.removeProject(shop);
    await until(() => view.status.state === "failed");
    await until(() => ended === 1);
    expect(logged).not.toHaveBeenCalled();
    const after = await remote.agent(agent.token);
    expect(await call(after, "list_files")).toEqual({ projects: [], files: [], total: 0 });
    expect(await refused(after, "get_tree", { file: path })).toMatchObject({
      reason: "invalid-path",
    });
  });
});

test("a call that comes as the server stops is refused before it runs, and its bridge says so", async () => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  await remote.restart({ renderer: { ...NO_RENDERS, close: () => held } });
  const { shop } = remote.projects;
  const { bearer } = remote.token("agent", "claude", { shop: "write" });
  const headers = join(remote.base, "headers");
  await fs.writeFile(headers, `Authorization: ${bearer.authorization}\n`);
  const agent = await connectAgentByStdio(
    [process.execPath, BRIDGE, "--url", remote.mcp, "--headers", headers],
    "claude",
    {},
  );
  try {
    await call(agent, "create_file", { project: shop, name: "before" });
    const stopping = remote.service.close();
    expect(await refused(agent, "create_file", { project: shop, name: "late" })).toMatchObject({
      kind: "host",
      reason: "request-refused",
    });
    const answer = await fetch(remote.mcp, post(bearer));
    expect(answer.status).toBe(503);
    // With what a bridge of 0.1.0 looks for, too.
    const text = await answer.text();
    expect(text).toContain('"jsonrpc":"2.0"');
    expect(JSON.parse(text)).toMatchObject({ error: { data: { reason: NOT_RUN } } });
    release();
    await stopping;
    expect(await fs.readdir(remote.folder("shop"))).toEqual(["before.opendesign"]);
  } finally {
    release();
    await agent.close();
  }
});

describe("the files of the machine", () => {
  test("no path leads to one, inside the project or out of it", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const secret = join(remote.base, "secret.opendesign");
    await fs.writeFile(secret, newDocument().text);
    const folder = remote.folder("shop");
    // Links out of the project, to a file, a folder and another project.
    await fs.symlink(secret, join(folder, "file.opendesign"));
    await fs.symlink(remote.base, join(folder, "folder"));
    await fs.symlink(
      join(remote.folder("bank"), "card.opendesign"),
      join(folder, "bank.opendesign"),
    );
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "write" }).token,
      shop,
    );
    const path = await onlyFile(agent);
    const theirs = await onlyFile(
      await remote.agent(remote.token("agent", "x", { bank: "read" }).token, bank),
    );
    const id = path.split("/").at(-1) ?? "";
    const paths = [
      secret,
      join(remote.base, "none.opendesign"),
      join(folder, "card.opendesign"),
      join(folder, "file.opendesign"),
      `${folder}/../secret.opendesign`,
      pathToFileURL(secret).href,
      "card.opendesign",
      "../secret.opendesign",
      theirs,
      `opendesign://${shop}/../${bank}/${theirs.split("/").at(-1)}`,
      `opendesign://${shop}/${id}/../../secret`,
      `opendesign://${shop}/file.opendesign`,
      `opendesign://${shop}/%2e%2e`,
      "/etc/passwd",
      "",
    ];
    // Nor does any tool ask for one.
    const { tools } = await agent.client.listTools();
    expect(JSON.stringify(tools)).not.toMatch(/absolute path|local file/i);
    const errors = await Promise.all(
      paths.flatMap((each) => [
        refused(agent, "open_file", { path: each }),
        refused(agent, "get_tree", { file: each }),
      ]),
    );
    // One answer: whether something is there is not told.
    expect(new Set(errors.map((error) => JSON.stringify(error))).size).toBe(1);
    expect(errors[0]).toMatchObject({ kind: "file", reason: "invalid-path" });
    expect(await refused(agent, "create_file", { path: secret })).toMatchObject({ kind: "schema" });
    for (const name of ["../new", "a/b", "/tmp/new", ".hidden", "file"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect((await refused(agent, "create_file", { name })).kind).toBe("file");
    }
    expect((await fs.readdir(remote.base)).toSorted()).toEqual([
      "bank",
      "data",
      "secret.opendesign",
      "shop",
    ]);
    const person = remote.token("person", "Ann", { shop: "write" });
    for (const each of [secret, join(folder, "card.opendesign"), theirs]) {
      const view = remote.view(person.token, shop, each);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await until(() => view.status.state === "failed");
      expect(view.status).toMatchObject({ reason: "cannot-open" });
    }
  });

  test("no agent has a file exported there, whatever its access", async () => {
    const { shop } = remote.projects;
    await sameDesign(remote);
    const folder = remote.folder("shop");
    /** The server's own data is not where one would be asked for. */
    const files = async () =>
      (await fs.readdir(remote.base, { recursive: true }))
        .filter((each) => !each.startsWith("data"))
        .toSorted();
    const before = await files();
    for (const role of ["write", "read"] as const) {
      const { token } = remote.token("agent", role, { shop: role });
      // oxlint-disable-next-line no-await-in-loop -- one access after the other
      const agent = await remote.agent(token, shop);
      // oxlint-disable-next-line no-await-in-loop -- the same
      const { tools } = await agent.client.listTools();
      expect(JSON.stringify(tools)).not.toContain("export_file");
      expect(agent.client.getInstructions()).toContain("No image or PDF file is written here");
      for (const path of [join(folder, "a.png"), join(remote.base, "a.png"), "a.png"]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const error = await refused(agent, "export_file", { nodeIds: ["n"], path, format: "png" });
        expect(error).toMatchObject({ kind: "host", reason: "not-served" });
        expect(error.message).toContain("No image or PDF file is written here");
        expect(error.message).not.toContain(remote.base);
      }
    }
    expect(await files()).toEqual(before);
  });

  test("a design whose file became a link is opened no more", async () => {
    const { shop } = remote.projects;
    await sameDesign(remote);
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "write" }).token,
      shop,
    );
    const path = await onlyFile(agent);
    const file = join(remote.folder("shop"), "card.opendesign");
    await fs.rm(file);
    await fs.symlink(join(remote.folder("bank"), "card.opendesign"), file);
    const error = await refused(agent, "open_file", { path });
    expect(error).toMatchObject({ kind: "file", reason: "invalid-path" });
    expect(error.message).not.toContain(remote.base);
  });

  test("no answer tells where anything is on the machine", async () => {
    const { shop } = remote.projects;
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "write" }).token,
      shop,
    );
    const said: unknown[] = [];
    const { path, pageId } = await call(agent, "create_file", { name: "card" });
    said.push(path, await refused(agent, "create_file", { name: "card" }));
    await call(agent, "create_artboard", { pageId, name: "B", width: 9, height: 9 });
    said.push(await call(agent, "get_document_info"), await call(agent, "list_files"));
    // The renderer of these tests fails, and says where it is.
    const { reason, message } = await refused(agent, "screenshot", {
      nodeId: ((await call(agent, "find_nodes", { name: "B" })).matches as { id?: string }[])[0]
        ?.id,
    });
    expect(reason).toBe("render-failed");
    expect(message).not.toContain("/opt");
    // Its file goes: a save fails, and keeps the change aside.
    const file = join(remote.folder("shop"), "card.opendesign");
    await fs.writeFile(file, newDocument().text);
    const failed = await refused(agent, "create_page", { name: "Lost" });
    expect(failed.reason).toBe("save-failed");
    const info = await call(agent, "get_document_info");
    said.push(failed, info);
    const text = JSON.stringify(said);
    expect(text).not.toContain(remote.base);
    expect(text).toContain("save-failed");
    // The version kept aside has a name too, and opens.
    const { drafts = [] } = info.document as { drafts?: string[] };
    expect(drafts).toHaveLength(1);
    expect(failed.message).toContain(drafts[0] ?? "?");
    await call(agent, "open_file", { path: drafts[0] });
    await fs.writeFile(file, "not a design");
    expect(JSON.stringify(await refused(agent, "open_file", { path }))).not.toContain(remote.base);
  });

  test("a folder that now leads to another project is not served", async () => {
    await fs.rm(remote.folder("shop"), { recursive: true });
    await fs.symlink(remote.folder("bank"), remote.folder("shop"));
    const agent = await remote.agent(remote.token("agent", "claude", { shop: "write" }).token);
    const { shop } = remote.projects;
    const error = await refused(agent, "create_file", { project: shop, name: "card" });
    expect(error).toMatchObject({ kind: "host", reason: "project-unavailable" });
    // Nothing of the call was done.
    expect(error.message).toContain("was not run");
    const listed = await call(agent, "list_files");
    expect(listed).toEqual({
      projects: [{ id: shop, name: "Shop", writes: true, unavailable: true }],
      files: [],
      total: 0,
    });
    expect(JSON.stringify([error, listed])).not.toContain(remote.base);
    expect(await fs.readdir(remote.folder("bank"))).toEqual([]);
  });

  test("listing after rebuilding a moved open design never registers its missing path again", async () => {
    const { shop } = remote.projects;
    const { token } = remote.token("agent", "Tester", { shop: "write" });
    const agent = await remote.agent(token, shop);
    const { path } = (await call(agent, "create_file", { name: "Source" })) as { path: string };
    const person = remote.token("person", "Ann", { shop: "read" });
    const view = remote.view(person.token, shop, path);
    await live(view);
    const dir = remote.folder("shop");
    await fs.rename(join(dir, "Source.opendesign"), join(dir, "Moved.opendesign"));
    const rebuild = () => catalogueProject(remote.store, remote.store.project(shop)!);
    expect(await rebuild()).toEqual({ added: 1, removed: 1 });
    const moved = await onlyFile(agent);
    expect(moved).not.toBe(path);
    const opened = async () => ((await call(agent, "list_files")).files as object[])[0];
    expect(await opened()).not.toHaveProperty("open");
    expect(view.status.state).toBe("live");
    expect(await rebuild()).toEqual({ added: 0, removed: 0 });

    // A grant change reconnects the view by its in-memory document ID.
    const before = view.scope?.view;
    remote.store.grant(person.principal, shop, "write");
    await until(() => view.status.state === "live" && view.features.includes("write"));
    expect(view.scope?.view).toBe(before);
    expect(remote.store.documents(shop)).toEqual(["Moved.opendesign"]);
    expect(await onlyFile(agent)).toBe(moved);
    expect(await opened()).not.toHaveProperty("open");
    expect(await rebuild()).toEqual({ added: 0, removed: 0 });
    expect((await agent.call("get_tree", { file: path })).isError).toBe(true);
  });

  test("the catalogue rebuilt while it serves keeps the names, and gives no access", async () => {
    const { shop } = remote.projects;
    await sameDesign(remote);
    const { token } = remote.token("agent", "claude", { shop: "write" });
    const agent = await remote.agent(token, shop);
    const path = await onlyFile(agent);
    await fs.writeFile(join(remote.folder("shop"), "more.opendesign"), newDocument().text);
    for (const project of remote.store.projects()) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await catalogueProject(remote.store, project);
    }
    const { files } = (await call(agent, "list_files")) as { files: { path: string }[] };
    expect(files.map((file) => file.path)).toContain(path);
    expect(files).toHaveLength(2);
    const { projects } = await call(await remote.agent(token), "list_files");
    expect(projects).toEqual([{ id: shop, name: "Shop", writes: true }]);
  });
});

type Pictures = {
  url: string;
  network: {
    resolveHost(name: string): Promise<{ address: string; family: 4 }[]>;
    refuses(address: string): string | null;
  };
  /** Run before each answer. */
  before(): Promise<void>;
  hits: string[];
  close(): Promise<void>;
};
/** Images on this machine, at a name of the tests that passes for a public one. */
async function startPictures(): Promise<Pictures> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(req.url ?? "");
    void pictures.before().then(() => {
      if (req.url === "/away") return res.writeHead(302, { location: "http://10.0.0.7/" }).end();
      return res.end(PNG);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const pictures: Pictures = {
    url: `http://pictures.test:${(server.address() as AddressInfo).port}`,
    network: {
      resolveHost: async () => [{ address: "127.0.0.1", family: 4 }],
      refuses: (address) => (address === "127.0.0.1" ? null : refusedRemoteAddress(address)),
    },
    before: async () => undefined,
    hits,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return pictures;
}

describe("images and fonts", () => {
  test("one is given to the project that has it, whoever knows its hash", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const { token, bearer } = remote.token("agent", "claude", { shop: "write" });
    const eve = remote.token("agent", "eve", { bank: "write" });
    const uploaded = await fetch(`${remote.url}/projects/${shop}/images`, post(bearer, PHOTO));
    expect(uploaded.status).toBe(201);
    const hash = sha256(PHOTO);
    const src = `asset://${hash}`;
    expect(await uploaded.json()).toMatchObject({ src, type: "image/png" });
    const inShop = await remote.agent(token, shop);
    const inBank = await remote.agent(eve.token, bank);
    const insert = async (agent: Agent, image: string) => {
      const path = await onlyFile(agent);
      await call(agent, "open_file", { path });
      const { pages } = (await call(agent, "get_tree")) as { pages: { id: string }[] };
      const size = { width: 90, height: 90 };
      const { nodeId } = await call(agent, "create_artboard", {
        pageId: pages[0]?.id,
        name: "B",
        ...size,
      });
      const html =
        `<div><img src="${image}" style="width: 8px; height: 8px">` +
        `<div style="width: 9px; height: 9px; background-image: url(${image})"></div></div>`;
      const { diagnostics } = await call(agent, "insert_html", { parent: nodeId, html });
      return { path, diagnostics };
    };
    const ours = await insert(inShop, src);
    expect(ours.diagnostics).toEqual([]);
    // There, it is an image that nobody has, not one it may not see.
    const unknown = "0".repeat(64);
    const theirs = JSON.stringify((await insert(inBank, src)).diagnostics);
    expect(theirs).toContain(hash);
    expect(theirs.replaceAll(hash, unknown).replaceAll(/"nodeId":"[^"]+"/g, "")).toBe(
      JSON.stringify((await insert(inBank, `asset://${unknown}`)).diagnostics).replaceAll(
        /"nodeId":"[^"]+"/g,
        "",
      ),
    );
    expect(await fs.readdir(join(remote.data, "projects", bank, "assets"))).not.toContain(hash);

    // Through a view of its own project, and of a design that shows it.
    const ann = remote.token("person", "Ann", { shop: "read", bank: "write" });
    const [here, there] = [
      remote.view(ann.token, shop, ours.path),
      remote.view(ann.token, bank, await onlyFile(inBank)),
    ];
    await Promise.all([live(here), live(there)]);
    if (here.scope === null || there.scope === null) throw new Error("Not connected.");
    const at = (project: string, path: string, headers: Record<string, string> = ann.bearer) =>
      statusOf(`/projects/${project}${path}`, { headers });
    expect(
      await Promise.all([
        at(shop, imagePath(here.scope, hash)),
        at(shop, imagePath(here.scope, hash), {}),
        at(shop, imagePath(here.scope, hash), eve.bearer),
        at(bank, imagePath(here.scope, hash)),
        at(bank, imagePath(there.scope, hash)),
        at(shop, imagePath(here.scope, sha256(PNG))),
        at(shop, missingImagesPath(here.scope)),
        at(bank, missingImagesPath(here.scope)),
        at(shop, missingImagesPath(here.scope), {}),
      ]),
    ).toEqual([200, 401, 404, 403, 404, 404, 200, 403, 401]);
  });

  test("a font of one project is of no other", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const bytes = new TextEncoder().encode("a font");
    const hash = sha256(bytes);
    const fonts = join(remote.data, "projects", shop, "fonts");
    await fs.mkdir(fonts, { recursive: true });
    await fs.writeFile(join(fonts, hash), bytes);
    const ann = remote.token("person", "Ann", { shop: "read", bank: "read" });
    const eve = remote.token("person", "Eve", { bank: "write" });
    const at = (project: string, path: string, headers: Record<string, string> = ann.bearer) =>
      statusOf(`/projects/${project}${path}`, { headers });
    expect(
      await Promise.all([
        at(shop, fontPath(hash)),
        at(bank, fontPath(hash)),
        at(shop, fontPath(hash), eve.bearer),
        at(shop, fontPath(hash), {}),
        at(shop, hostListPath("fonts")),
        at(shop, hostListPath("fonts"), eve.bearer),
      ]),
    ).toEqual([200, 404, 404, 401, 200, 404]);
  });

  test("the lists of a project name its designs by their references, and no path", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    await fs.writeFile(join(remote.folder("bank"), "secret.opendesign"), newDocument().text);
    const agent = await remote.agent(remote.token("agent", "a", { shop: "write" }).token, shop);
    const path = await onlyFile(agent);
    await call(agent, "open_file", { path });
    await call(agent, "list_files");
    const ann = remote.token("person", "Ann", { shop: "read" });
    const eve = remote.token("person", "Eve", { bank: "write" });
    const at = async (list: string, headers = ann.bearer, project = shop) => {
      const answer = await fetch(`${remote.url}/projects/${project}${list}`, { headers });
      const text = await answer.text();
      expect(text).not.toContain(remote.base);
      return { status: answer.status, value: answer.ok ? (JSON.parse(text) as never) : null };
    };
    const lists = ["files", "library", "agents", "fonts", "work"] as const;
    const [files, library, agents, fonts, work] = await Promise.all(
      lists.map((list) => at(hostListPath(list))),
    );
    expect(files?.value).toMatchObject({
      folder: "Shop",
      home: "/",
      projects: [{ path, name: "card", missing: false }],
    });
    expect(library?.value).toMatchObject({ images: [], files: [{ path, vanished: false }] });
    expect(agents?.value).toMatchObject({
      agents: [{ name: expect.stringMatching(/^a#/), document: { name: "card", path } }],
      calls: [{ tool: "list_files" }, { tool: "open_file" }],
    });
    expect(fonts?.value).toEqual([] as never);
    expect(work?.value).toEqual([] as never);
    // As the page and the app read them.
    for (const [type, report] of [
      ["projects", files],
      ["library", library],
    ] as const) {
      const read = parseMainMessage({ type, report: report?.value, message: null });
      expect(read.ok ? null : read.message).toBeNull();
    }

    const paths = [
      ...lists.map((list) => hostListPath(list)),
      HOST_PATH,
      HOST_EVENTS_PATH,
      thumbnailPath("0".repeat(64)),
      libraryImagePath("0".repeat(64)),
    ];
    const statuses = (headers: Record<string, string>, project = shop) =>
      Promise.all(paths.map(async (each) => (await at(each, headers, project)).status));
    const all = (status: number) => paths.map(() => status);
    expect(await statuses({})).toEqual(all(401));
    expect(await statuses(eve.bearer)).toEqual(all(404));
    expect(await statuses(ann.bearer, bank)).toEqual(all(404));
    expect(await statuses(remote.token("agent", "b", { shop: "write" }).bearer)).toEqual(all(403));
  });

  test("an image and a thumbnail are given for a design of the project alone", async () => {
    await remote.close();
    remote = await startRemote({
      renderer: { ...NO_RENDERS, capture: async () => ({ ok: true, bytes: PNG, warnings: [] }) },
    } as never);
    const { shop, bank } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const writer = remote.token("agent", "a", { shop: "write" });
    const agent = await remote.agent(writer.token, shop);
    await call(agent, "open_file", { path: await onlyFile(agent) });
    const added = await fetch(`${remote.url}/projects/${shop}/images`, post(writer.bearer, PNG));
    const { src } = (await added.json()) as { src: string };
    await call(agent, "insert_html", {
      parent: pageId,
      html: `<div data-name="Card" style="width:40px;height:40px;background-image:url('${src}')"></div>`,
    });
    const ann = remote.token("person", "Ann", { shop: "read", bank: "read" });
    const get = (project: string, path: string) =>
      fetch(`${remote.url}/projects/${project}${path}`, { headers: ann.bearer });
    let thumbnail = "";
    await until(async () => {
      const report = (await (await get(shop, hostListPath("files"))).json()) as {
        projects: { thumbnail: string | null }[];
      };
      thumbnail = report.projects[0]?.thumbnail ?? "";
      return thumbnail !== "";
    });
    const image = libraryImagePath(src.replace("asset://", ""));
    expect((await get(shop, thumbnailPath(thumbnail))).status).toBe(200);
    expect((await get(shop, image)).status).toBe(200);
    expect((await get(bank, thumbnailPath(thumbnail))).status).toBe(404);
    expect((await get(bank, image)).status).toBe(404);
  });

  test("the app of someone let in opens and makes designs of the project, and nothing else", async () => {
    const { shop, bank } = remote.projects;
    const file = join(remote.folder("shop"), "card.opendesign");
    await sameDesign(remote);
    const text = await fs.readFile(file, "utf8");
    const ann = remote.token("person", "Ann", { shop: "write", bank: "read" });
    const bob = remote.token("person", "Bob", { shop: "read" });
    const agent = remote.token("agent", "a", { shop: "write" });
    const path = await onlyFile(await remote.agent(agent.token, shop));
    const act = async (
      action: string,
      input: unknown,
      headers: Record<string, string> = ann.bearer,
      project = shop,
    ) => {
      const answer = await fetch(
        `${remote.url}/projects/${project}${hostActionPath(action)}`,
        post(headers, JSON.stringify(input)),
      );
      const said = await answer.text();
      expect(said).not.toContain(remote.base);
      return { status: answer.status, said };
    };
    const host = await fetch(`${remote.url}/projects/${shop}${HOST_PATH}`, { headers: bob.bearer });
    expect(await host.json()).toMatchObject({ kind: "project", folder: "Shop" });

    for (const who of [ann, bob]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const opened = await act("open", { path }, who.bearer);
      expect(JSON.parse(opened.said)).toMatchObject({ ok: true, document: { path } });
    }
    for (const other of [file, "../bank/card.opendesign", path.replace(shop, bank)]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(JSON.parse((await act("open", { path: other })).said)).toMatchObject({ ok: false });
    }
    const made = await act("new", {});
    expect(JSON.parse(made.said)).toMatchObject({ ok: true });
    expect(made.said).toContain(`opendesign://${shop}/`);
    expect(await fs.readdir(remote.folder("shop"))).toHaveLength(2);

    expect((await act("new", {}, bob.bearer)).status).toBe(403);
    expect((await act("new", {}, ann.bearer, bank)).status).toBe(403);
    expect((await act("new", {}, bob.bearer, bank)).status).toBe(404);
    expect((await act("new", {}, agent.bearer)).status).toBe(403);
    expect((await act("new", {}, {})).status).toBe(401);
    // A page of a browser, even of here.
    const own = { ...ann.bearer, origin: remote.url };
    expect((await act("new", {}, own)).status).toBe(403);
    for (const [action, input] of [
      ["trash", { paths: [file] }],
      ["export", { document: "d", to: file }],
      ["release", { path: file }],
      ["rename", { path, name: "x" }],
      [IMAGE_BYTES_ACTION, {}],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect((await act(action, input)).status).toBe(404);
    }
    expect(await fs.readdir(remote.folder("shop"))).toHaveLength(2);
    expect(await fs.readdir(remote.folder("bank"))).toHaveLength(1);
    expect(await fs.readFile(file, "utf8")).toBe(text);
  });

  test("the app is told in words why an action was refused", async () => {
    const { shop } = remote.projects;
    const bob = remote.token("person", "Bob", { shop: "read" });
    const at = readRemoteAddress(`${remote.url}/projects/${shop}`);
    if (typeof at === "string") throw new Error(at);
    const client = createRemoteClient(at, () => bob.token);
    const why = () => client.act("new", {}).catch((error: Error) => error.message);
    expect(await why()).toBe("Your access to this project is to read it.");
    // One it has not got is no refusal.
    const ann = remote.token("person", "Ann", { shop: "write" });
    const writer = createRemoteClient(at, () => ann.token);
    expect(await writer.act("trash", { paths: [] })).toBeNull();
    remote.store.grant(bob.principal, shop, null);
    expect(await why()).toContain("no access to it");
  });

  test("what agents did in a design is told by its reference, whoever comes back to it", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const claude = remote.token("agent", "claude", { shop: "write" });
    const agent = await remote.agent(claude.token, shop);
    const path = await onlyFile(agent);
    await call(agent, "open_file", { path });
    await call(agent, "create_page", { name: "SECRET NAME" });
    await refused(agent, "get_node", { nodeIds: ["SECRET ID"] });
    // A reader sees it, as they see the design.
    const ann = remote.token("person", "Ann", { shop: "read", bank: "read" });
    const workIn = async (project: string) => {
      const answer = await fetch(`${remote.url}/projects/${project}${hostListPath("work")}`, {
        headers: ann.bearer,
      });
      const text = await answer.text();
      for (const hidden of ["SECRET", remote.base, "card"]) expect(text).not.toContain(hidden);
      return readAgentWork(JSON.parse(text)) ?? [];
    };
    const view = remote.view(ann.token, shop, path);
    await live(view);
    const { document, generation } = view.scope ?? {};
    const by = `claude#${claude.principal.slice(0, 12)}`;
    const told = await workIn(shop);
    expect(told).toMatchObject([
      {
        document,
        generation,
        requests: [{ agent: by, board: null, changes: 1, undone: 0, saved: "saved" }],
        failures: [{ agent: by, board: null }],
      },
    ]);
    expect(await workIn(bank)).toEqual([]);
    // Gone and back, both the agent and the person find it as it was.
    await agent.close();
    view.close();
    await remote.agent(remote.store.issue(claude.principal, 1).token, shop);
    const again = remote.view(ann.token, shop, path);
    await live(again);
    expect([again.scope?.document, again.scope?.generation]).toEqual([document, generation]);
    expect(await workIn(shop)).toEqual(told);
  });

  test("a first read is told of the agent whose token it is, a reader's and a second token's too", async () => {
    const { shop, bank } = remote.projects;
    await sameDesign(remote);
    const ann = remote.token("person", "Ann", { shop: "read", bank: "read" });
    const readsIn = async (project: string) => {
      const answer = await fetch(`${remote.url}/projects/${project}${hostListPath("work")}`, {
        headers: ann.bearer,
      });
      return (readAgentWork(await answer.json()) ?? []).flatMap(({ reads }) => reads);
    };
    const printed: string[] = [];
    const spies = (["log", "error", "warn", "info"] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args) => void printed.push(args.join(" "))),
    );
    try {
      const reader = remote.token("agent", "looks", { shop: "read" });
      // It says it is another: its access has the last word.
      const agent = await remote.agent(reader.token, shop, "claude-code");
      const path = await onlyFile(agent);
      await call(agent, "open_file", { path });
      await refused(agent, "create_page", { name: "No" });
      await refused(agent, "get_tree", { file: path, nodeId: "gone" });
      expect(await readsIn(shop)).toEqual([]);
      await call(agent, "get_tree", { file: path });
      const by = `looks#${reader.principal.slice(0, 12)}`;
      const [first, ...others] = await readsIn(shop);
      expect([first?.agent, first?.tool, others]).toEqual([by, "get_tree", []]);
      expect(await readsIn(bank)).toEqual([]);

      // Another token of the same agent is the same agent, and goes on once the first is revoked.
      const second = remote.store.issue(reader.principal, 1);
      const next = await remote.agent(second.token, shop);
      remote.store.revoke(reader.id);
      await expect(agent.call("get_tree", { file: path })).rejects.toThrow();
      expect((await readsIn(shop))[0]?.call).toBe(first?.call);
      await call(next, "get_document_info", { file: path });
      const after = await readsIn(shop);
      expect(after).toMatchObject([{ agent: by, tool: "get_document_info" }]);
      expect(after[0]!.call).toBeGreaterThan(first!.call);

      const told = JSON.stringify([
        await (
          await fetch(`${remote.url}/projects/${shop}${hostListPath("agents")}`, {
            headers: ann.bearer,
          })
        ).text(),
        after,
        printed,
      ]);
      for (const { token } of [reader, second, ann]) expect(told).not.toContain(token);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  test("who listens to a project is told of its changes, until the access ends", async () => {
    const { shop } = remote.projects;
    // Longer than the test: the stream itself asks.
    await remote.restart({ checkEveryMs: 600_000 });
    const ann = remote.token("person", "Ann", { shop: "read" });
    const answer = await fetch(`${remote.url}/projects/${shop}${HOST_EVENTS_PATH}`, {
      headers: ann.bearer,
    });
    expect(answer.headers.get("content-type")).toBe("text/event-stream");
    let heard = "";
    const ended = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of answer.body as never as AsyncIterable<Uint8Array>) {
        heard += decoder.decode(chunk);
      }
    })().catch(() => undefined);
    const agent = await remote.agent(remote.token("agent", "a", { shop: "write" }).token, shop);
    await call(agent, "create_file", { name: "New" });
    await until(() => heard.includes("data: files"));
    heard = "";
    remote.store.revoke(ann.id);
    await call(agent, "create_file", { name: "Later" });
    await Promise.race([ended, until(() => heard.includes("data:"))]);
    expect(heard).not.toContain("data:");
  });

  test("a tool and its HTML download from public addresses alone, and read no file", async () => {
    const { shop } = remote.projects;
    const pictures = await startPictures();
    await remote.restart({ network: pictures.network });
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "write" }).token,
      shop,
    );
    const { pageId } = await call(agent, "create_file", { name: "card" });
    const size = { width: 90, height: 90 };
    const { nodeId } = await call(agent, "create_artboard", { pageId, name: "B", ...size });
    const file = join(remote.base, "image.png");
    await fs.writeFile(file, PNG);
    expect(await call(agent, "add_image", { source: `${pictures.url}/image.png` })).toMatchObject({
      src: `asset://${sha256(PNG)}`,
    });
    const sources = [
      `${pictures.url}/away`,
      "http://10.0.0.7/a.png",
      "http://169.254.169.254/latest/meta-data",
      "http://[::1]:7431/mcp",
      file,
      pathToFileURL(file).href,
    ];
    for (const source of sources) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const added = await refused(agent, "add_image", { source });
      expect({ source, ...added }).toMatchObject({ source, kind: "image", reason: "not-allowed" });
      const html =
        `<div><img src="${source}" style="width: 5px; height: 3px"><div style="width: 5px; ` +
        `height: 3px; background-image: url('${source}')"></div></div>`;
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const { diagnostics } = await call(agent, "insert_html", { parent: nodeId, html });
      expect((diagnostics as unknown[]).length).toBeGreaterThan(1);
    }
    expect(pictures.hits.filter((path) => path !== "/image.png" && path !== "/away")).toEqual([]);
    const assets = await fs.readdir(join(remote.data, "projects", shop, "assets"));
    expect(assets.filter((name) => /^[0-9a-f]{64}$/.test(name))).toEqual([sha256(PNG)]);
    await pictures.close();
  });

  test("one cut on its way leaves nothing, and is sent again whole", async () => {
    const { projects, url, data } = remote;
    const { bearer } = remote.token("agent", "cut-short", { shop: "write" });
    const kept = async () =>
      (await fs.readdir(data, { recursive: true }))
        .filter((name) => /assets.*[0-9a-f]{64}/.test(name))
        .toSorted();
    const bytes = PHOTO;
    const before = await kept();
    const to = new URL(`${url}/projects/${projects.shop}/images`);
    const sent = request(to, {
      method: "POST",
      headers: { ...bearer, "content-length": bytes.byteLength },
    });
    const gone = new Promise((resolve) => sent.once("error", resolve));
    sent.write(bytes.subarray(0, bytes.byteLength - 5));
    await Bun.sleep(100);
    sent.destroy();
    await gone;
    await Bun.sleep(100);
    expect(await kept()).toEqual(before);
    const whole = await fetch(to, { method: "POST", headers: bearer, body: bytes });
    expect(whole.status).toBe(201);
    expect((await kept()).length).toBe(before.length + 1);
  });

  test("what is no image, or too large, is not kept", async () => {
    await remote.restart({ limits: { imageBytes: PHOTO.byteLength - 1 } });
    const { bearer } = remote.token("agent", "claude", { shop: "write" });
    const path = `/projects/${remote.projects.shop}/images`;
    // Its size is not said before it comes.
    const chunked = new ReadableStream({
      start(controller) {
        controller.enqueue(PHOTO);
        controller.close();
      },
    });
    expect(
      await Promise.all([
        statusOf(path, post(bearer, "<svg/>")),
        statusOf(path, post(bearer, PHOTO)),
        statusOf(path, { ...post(bearer, chunked), duplex: "half" } as RequestInit),
        statusOf(path, post(bearer, PNG)),
        statusOf(path, { headers: bearer }),
      ]),
    ).toEqual([415, 413, 413, 201, 405]);
  });
});

describe("the browser and the proxy", () => {
  test("only the addresses it was given pass, and nothing forwarded counts", async () => {
    const { bearer } = remote.token("agent", "claude", { shop: "write" });
    const at = (headers: Record<string, string>, base = remote.url) =>
      fetch(`${base}/mcp`, post({ ...bearer, ...headers })).then(({ status }) => status);
    const { local } = remote.service;
    const { host } = new URL(remote.url);
    const passed = await at({ host });
    expect(passed).not.toBe(403);
    expect(
      await Promise.all([
        // The proxy's own address, as one that writes `Host` over would send.
        at({}, local),
        at({ host: "evil.example" }),
        at({ host, origin: "https://evil.example" }),
        at({ host, origin: "null" }),
        at({ host: "evil.example", "x-forwarded-host": host }, local),
      ]),
    ).toEqual([403, 403, 403, 403, 403]);
    // From this machine, with what a proxy or a local client says of itself, and no credential.
    const claims = {
      host,
      "x-forwarded-for": "127.0.0.1",
      forwarded: "for=127.0.0.1",
      "x-real-ip": "127.0.0.1",
      "tailscale-user-login": "owner@example.com",
      "x-forwarded-user": "owner@example.com",
      "cf-connecting-ip": "127.0.0.1",
    };
    expect(await statusOf("/mcp", post(claims))).toBe(401);
    expect(await fetch(`${local}/none`, post({ host })).then(({ status }) => status)).toBe(404);
  });

  test("a session is a cookie of this site, good for its own pages alone", async () => {
    const { shop } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write" });
    const path = await onlyFile(await remote.agent(agent.token, shop));
    const ann = remote.token("person", "Ann", { shop: "write" });
    const origin = { origin: remote.url };
    const body = JSON.stringify({ token: ann.token });
    expect(
      await Promise.all([
        statusOf("/auth/session", post({}, body)),
        statusOf("/auth/session", post({ origin: "https://evil.example" }, body)),
        statusOf("/auth/session", post(origin, JSON.stringify({ token: "od_person_x" }))),
        statusOf("/auth/session", post(origin, "null")),
        statusOf("/auth/session", post(origin, "x".repeat(5000))),
        statusOf("/auth/session", { headers: origin }),
      ]),
    ).toEqual([403, 403, 401, 401, 413, 401]);
    const signed = await fetch(`${remote.url}/auth/session`, post(origin, body));
    expect(signed.status).toBe(200);
    const [set = ""] = signed.headers.getSetCookie();
    expect(set).toMatch(
      /^__Host-agentdesign=[\w-]{43}; Path=\/; Max-Age=\d+; Secure; HttpOnly; SameSite=Strict$/,
    );
    expect(await signed.text()).not.toContain(ann.token);
    const cookie = { cookie: set.split(";")[0] ?? "" };

    // Whose it is, and what they were given: for the page, and for no other site's.
    const account = await fetch(`${remote.url}/auth/session`, { headers: cookie });
    expect(readAccount(await account.json())).toMatchObject({
      name: "Ann",
      projects: [{ id: shop, name: "Shop", writes: true }],
    });
    expect(
      await Promise.all([
        statusOf("/auth/session", { headers: { ...cookie, "sec-fetch-site": "cross-site" } }),
        statusOf("/auth/session", { headers: agent.bearer }),
        statusOf("/auth/session", { headers: ann.bearer }),
        statusOf("/auth/session", { method: "PUT", headers: { ...cookie, ...origin } }),
      ]),
    ).toEqual([403, 403, 200, 405]);

    const page = { ...cookie, ...origin };
    const view = remote.view("", shop, path, page);
    await live(view);
    expect(await view.execute("renamePage", { pageId, name: "Ann's" })).toMatchObject({ ok: true });
    expect(await opens(shop, page)).toBe(true);
    expect(await opens(shop, cookie)).toBe(false);
    expect(await opens(shop, { ...cookie, origin: "https://evil.example" })).toBe(false);
    const upload = (headers: Record<string, string>) =>
      statusOf(`/projects/${shop}/images`, post(headers, PNG));
    expect(
      await Promise.all([
        upload(page),
        upload(cookie),
        upload({ ...page, "sec-fetch-site": "same-site" }),
        // A wrong token is not made up for by the cookie.
        upload({ ...page, authorization: "Bearer od_person_x" }),
        statusOf("/mcp", post(page)),
      ]),
    ).toEqual([201, 403, 403, 401, 403]);

    const out = await fetch(`${remote.url}/auth/session`, { method: "DELETE", headers: page });
    expect(out.status).toBe(204);
    await until(() => view.status.state === "failed");
    expect(await opens(shop, page)).toBe(false);
  });

  test("the page is the same for anyone, and may load what its project gives alone", async () => {
    await remote.close();
    const page = await fs.mkdtemp(join(tmpdir(), "opendesign-page-"));
    try {
      const html =
        '<html><head><link rel="preload" href="renderer.woff2" as="font" /><link rel="stylesheet" href="renderer.css" /><script type="module" src="renderer.js"></script></head></html>';
      await fs.writeFile(join(page, "index.html"), html);
      await fs.writeFile(join(page, "renderer.js"), "1;");
      await fs.writeFile(join(page, "renderer.css"), "a{}");
      await fs.writeFile(join(page, "renderer.woff2"), "font");
      await fs.writeFile(join(page, "other.txt"), "not handed out");
      remote = await startRemote({ page });
      const { shop } = remote.projects;
      const at = async (path: string) => {
        const answer = await fetch(remote.url + path);
        return { status: answer.status, text: await answer.text(), headers: answer.headers };
      };
      const [home, one, none, script, font] = await Promise.all([
        at("/"),
        at(`/projects/${shop}`),
        at("/projects/0123456789abcdef"),
        at("/renderer.js"),
        at("/renderer.woff2"),
      ]);
      expect([home, one, none, script, font].map(({ status }) => status)).toEqual([
        200, 200, 200, 200, 200,
      ]);
      expect(home.text).toContain('name="opendesign-sign-in" content="/auth/session"');
      expect(home.text).toContain('src="/renderer.js"');
      expect(home.text).toContain('href="/renderer.woff2"');
      expect(one.text).toBe(home.text);
      expect(none.text).toBe(home.text);
      const policy = one.headers.get("content-security-policy") ?? "";
      const own = `${remote.url}/projects/${shop}/sync/`;
      expect(policy).toContain(
        `connect-src ${own} ${own.replace("http", "ws")} ${remote.url}/projects/${shop}/images ${remote.url}/auth/session ${remote.url}/auth/invitation;`,
      );
      expect(policy).toContain(`font-src ${remote.url}/renderer.woff2 ${own};`);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).not.toContain("sandbox");
      expect(home.headers.get("content-security-policy")).toContain(
        `font-src ${remote.url}/renderer.woff2; connect-src ${remote.url}/auth/session ${remote.url}/auth/invitation;`,
      );
      for (const path of ["/other.txt", "/index.html", "/projects", `/projects/${shop}/x`]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const { status } = await at(path);
        expect([401, 404]).toContain(status);
      }
      expect(await statusOf("/", { headers: { host: "evil.example" } })).toBe(403);
      expect(await statusOf("/", post({ origin: remote.url }))).toBe(404);
    } finally {
      await fs.rm(page, { recursive: true, force: true });
    }
  });

  test("the page's own text is given in Brotli to who takes it, and nothing else is", async () => {
    await remote.close();
    const page = await fs.mkdtemp(join(tmpdir(), "opendesign-page-"));
    try {
      await fs.writeFile(join(page, "index.html"), "<html><head></head></html>");
      await fs.writeFile(join(page, "renderer.js"), script(1));
      await fs.writeFile(join(page, "renderer.css"), "a{color:red}".repeat(500));
      await fs.writeFile(join(page, "renderer.woff2"), "font".repeat(500));
      await fs.writeFile(join(page, "renderer.js.map"), "{}".repeat(500));
      remote = await startRemote({ page });
      const { shop } = remote.projects;
      /** As it comes, which \`fetch\` would decode. */
      const ask = (path: string, accept?: string, method = "GET", headers = {}) =>
        new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>(
          (resolve, reject) => {
            const encoding = accept === undefined ? {} : { "accept-encoding": accept };
            const asked = request(
              remote.url + path,
              { method, headers: { ...headers, ...encoding } },
              (answer) => {
                const parts: Buffer[] = [];
                answer.on("data", (part: Buffer) => parts.push(part));
                answer.on("end", () =>
                  resolve({
                    status: answer.statusCode ?? 0,
                    headers: answer.headers,
                    body: Buffer.concat(parts),
                  }),
                );
              },
            );
            asked.on("error", reject);
            asked.end();
          },
        );

      for (const path of ["/", `/projects/${shop}`, "/renderer.js", "/renderer.css"]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const [plain, packed, head, plainHead] = await Promise.all([
          ask(path),
          ask(path, "gzip, deflate, br, zstd"),
          ask(path, "gzip, deflate, br, zstd", "HEAD"),
          ask(path, undefined, "HEAD"),
        ]);
        expect(packed.headers["content-encoding"]).toBe("br");
        expect(brotliDecompressSync(packed.body).equals(plain.body)).toBe(true);
        expect(plain.headers["content-encoding"]).toBeUndefined();
        for (const { headers, body } of [plain, packed]) {
          expect(headers["content-length"]).toBe(String(body.byteLength));
          expect(headers["vary"]).toBe("Accept-Encoding");
          expect(headers["cache-control"]).toBe("no-store, no-transform");
        }
        expect(packed.headers["content-type"]).toBe(plain.headers["content-type"]);
        expect(packed.headers["content-security-policy"]).toBe(
          plain.headers["content-security-policy"],
        );
        expect([head.body.byteLength, plainHead.body.byteLength]).toEqual([0, 0]);
        expect(dated(head.headers)).toEqual(dated(packed.headers));
        expect(dated(plainHead.headers)).toEqual(dated(plain.headers));

        // Who takes neither form gets neither, and is told so.
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const [none, noneHead] = await Promise.all(
          ["GET", "HEAD"].map((method) => ask(path, "gzip, identity;q=0", method)),
        );
        expect([none?.status, noneHead?.status]).toEqual([406, 406]);
        expect(none?.headers["vary"]).toBe("Accept-Encoding");
        expect(none?.headers["content-encoding"]).toBeUndefined();
        expect(none?.body.byteLength).toBeLessThan(1_000);
        expect(noneHead?.body.byteLength).toBe(0);
        expect(dated(noneHead!.headers)).toEqual(dated(none!.headers));
      }

      // What is compressed already, what is about a design, and who someone is.
      const { token } = remote.token("person", "Ann", { shop: "write" });
      const bearer = { authorization: `Bearer ${token}` };
      for (const path of [
        "/renderer.woff2",
        "/renderer.js.map",
        "/auth/session",
        `/projects/${shop}/sync/files`,
        "/nothing",
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const { headers, body } = await ask(path, "br", "GET", bearer);
        expect([path, headers["content-encoding"], headers["vary"]]).toEqual([
          path,
          undefined,
          undefined,
        ]);
        expect(body.byteLength).toBeGreaterThan(0);
      }

      // Another build is another page: at the next start, in both forms.
      await fs.writeFile(join(page, "renderer.js"), script(2));
      const decoded = async () =>
        String(brotliDecompressSync((await ask("/renderer.js", "br")).body));
      expect(await decoded()).toBe(script(1));
      await remote.restart();
      expect(await decoded()).toBe(script(2));
      expect(String((await ask("/renderer.js", "identity")).body)).toBe(script(2));
    } finally {
      await fs.rm(page, { recursive: true, force: true });
    }
  });

  test.each([
    [undefined, "identity"],
    ["", "identity"],
    ["gzip, deflate", "identity"],
    ["identity", "identity"],
    ["br", "br"],
    ["BR", "br"],
    ["gzip, deflate, br, zstd", "br"],
    ["gzip;q=1.0, br;q=0.5", "br"],
    ["br;q=0", "identity"],
    ["br;q=0.000, *", "identity"],
    ["br ; q=0.001", "br"],
    ["*", "br"],
    ["identity;q=1, br;q=0.5", "identity"],
    ["identity;q=0.5, br", "br"],
    ["identity;q=0, br;q=0.1", "br"],
    ["*;q=0, br", "br"],
    ["*;q=0, identity;q=0.1", "identity"],
    // Neither form is taken.
    ["br;q=0, identity;q=0", null],
    ["gzip, identity;q=0", null],
    ["*;q=0", null],
    ["gzip, *;q=0", null],
    // Not a weight: nothing is excluded by it, nor chosen.
    ["br;q=2", "identity"],
    ["br;q=", "identity"],
    ["br;level=4", "identity"],
    ["identity;q=none", "identity"],
    ["brotli", "identity"],
    [",,;", "identity"],
  ] as const)("Accept-Encoding: %p gets %p", (accepted, encoding) => {
    expect(encodingFor(accepted)).toBe(encoding);
  });

  test("an address with no TLS, or with a path, is not one to serve", async () => {
    const results = await Promise.all(
      [["http://design.example.com"], ["https://design.example.com/app"], ["design"], []].map(
        (urls) => serveRemote({ data: remote.data, urls, port: 0 }),
      ),
    );
    expect(results.map(({ ok }) => ok)).toEqual([false, false, false, false]);
    const none = await serveRemote({ data: remote.base, urls: [remote.url], port: 0 });
    expect(none.ok).toBe(false);
    // It made none: that would be a server that lets no one in.
    expect(await fs.readdir(remote.base)).not.toContain("access.sqlite");
  });
});

/** A script of that build, long enough to be worth compressing. */
const script = (build: number) => `const build = ${build};\n`.repeat(500);
/** `headers` as another answer has them, a second later or not. */
const dated = (headers: Record<string, unknown>) => ({ ...headers, date: null });

/** The message of a `create_file` for "N1", "N2"… */
const create = (id: number, project: string) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "create_file", arguments: { project, name: `N${id}` } },
});

describe("limits", () => {
  test("one who asks too much waits, and no one else", async () => {
    await remote.restart({
      limits: { requests: { burst: 5, perSecond: 0.1 }, sockets: 1, running: 2 },
    });
    const { shop } = remote.projects;
    const [one, two] = [
      remote.token("agent", "claude", { shop: "write" }),
      remote.token("agent", "claude", { shop: "write" }),
    ];
    const path = `/projects/${shop}/images`;
    const many = await Promise.all(
      Array.from({ length: 8 }, () => fetch(remote.url + path, { headers: one.bearer })),
    );
    const limited = many.filter(({ status }) => status === 429);
    expect(limited.length).toBeGreaterThanOrEqual(3);
    expect(Number(limited[0]?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await statusOf(path, { headers: two.bearer })).toBe(405);
  });

  test("the reads of a page wait for each other, where another call is told to", async () => {
    await remote.close();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    remote = await startRemote({
      limits: { running: 2 },
      renderer: {
        ...NO_RENDERS,
        capture: async () => {
          await held;
          return { ok: true, bytes: PNG, warnings: [] };
        },
      },
    } as never);
    const { shop } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const agent = await remote.agent(remote.token("agent", "a", { shop: "write" }).token, shop);
    await call(agent, "open_file", { path: await onlyFile(agent) });
    await call(agent, "insert_html", {
      parent: pageId,
      html: `<div data-name="Card" style="width:40px;height:40px;background-color:#fff"></div>`,
    });
    const { bearer } = remote.token("person", "Ann", { shop: "write" });
    const get = (path: string) =>
      fetch(`${remote.url}/projects/${shop}${path}`, { headers: bearer });
    let thumbnail: string | null = null;
    await until(async () => {
      const report = (await (await get(hostListPath("files"))).json()) as {
        projects: { thumbnail: string | null }[];
      };
      thumbnail = report.projects[0]?.thumbnail ?? null;
      return thumbnail !== null;
    });
    const reads = Array.from({ length: 12 }, () => get(thumbnailPath(thumbnail ?? "")));
    // Two run: a call that changes something does not wait behind them.
    await until(async () => {
      const made = `/projects/${shop}${hostActionPath("new")}`;
      return (await statusOf(made, post(bearer, "{}"))) === 429;
    });
    release();
    expect((await Promise.all(reads)).map(({ status }) => status)).toEqual(reads.map(() => 200));
    // Every place was given back.
    expect((await get(hostListPath("files"))).status).toBe(200);
  });

  test("several calls in one request are refused: each counts", async () => {
    const { shop } = remote.projects;
    const { bearer } = remote.token("agent", "claude", { shop: "write" });
    const headers = {
      ...bearer,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const send = (body: string) =>
      fetch(remote.mcp, { method: "POST", headers, body }).then(({ status }) => status);
    expect(await send(JSON.stringify([create(1, shop), create(2, shop)]))).toBe(400);
    expect(await send("not JSON")).toBe(400);
    expect(await send(JSON.stringify("x".repeat(5 * 1024 * 1024)))).toBe(413);
    expect(await fs.readdir(remote.folder("shop"))).toEqual([]);
    expect(await send(JSON.stringify(create(3, shop)))).toBe(200);
    expect(await fs.readdir(remote.folder("shop"))).toEqual(["N3.opendesign"]);
  });

  test("one who sends too much is told so, though the rest is still on its way", async () => {
    const { bearer } = remote.token("agent", "claude", { shop: "write" });
    const sent = 6 * 1024 * 1024;
    const socket = connect(Number(new URL(remote.service.local).port), "127.0.0.1");
    let answer = "";
    let failure: Error | null = null;
    socket.on("data", (chunk) => (answer += chunk.toString()));
    socket.on("error", (error) => (failure = error));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const lines = [
      "POST /mcp HTTP/1.1",
      `Host: ${new URL(remote.url).host}`,
      `Authorization: ${bearer["authorization"]}`,
      "Content-Type: application/json",
      `Content-Length: ${sent}`,
    ];
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    socket.write(Buffer.alloc(sent / 2, "x"));
    await until(() => answer.includes("At most"));
    expect(answer).toStartWith("HTTP/1.1 413");
    // Closed now, the connection would be reset, and a proxy that still sends may lose the answer.
    await Bun.sleep(100);
    expect(socket.closed).toBe(false);
    socket.write(Buffer.alloc(sent / 2, "x"));
    await closed;
    expect(failure).toBeNull();
  });

  test("the calls that run, the views and the downloads are counted too", async () => {
    const pictures = await startPictures();
    await remote.restart({
      network: pictures.network,
      limits: { sockets: 1, running: 1, downloads: { burst: 1, perSecond: 0.01 } },
    });
    const { shop } = remote.projects;
    await sameDesign(remote);
    const agent = remote.token("agent", "claude", { shop: "write" });
    const mcp = await remote.agent(agent.token, shop);
    const path = await onlyFile(mcp);
    await call(mcp, "open_file", { path });
    expect((await mcp.call("add_image", { source: `${pictures.url}/a.png` })).isError).toBeFalsy();
    expect(await refused(mcp, "add_image", { source: `${pictures.url}/b.png` })).toMatchObject({
      kind: "image",
      reason: "too-many-requests",
    });
    expect(pictures.hits).toEqual(["/a.png"]);
    const { cursor } = await call(mcp, "wait_for_changes", { timeoutMs: 0 });
    const waiting = mcp.call("wait_for_changes", { since: cursor, timeoutMs: 1000 });
    await until(
      async () => (await statusOf(`/projects/${shop}/images`, { headers: agent.bearer })) === 429,
    );
    await waiting;
    const ann = remote.token("person", "Ann", { shop: "write" });
    await live(remote.view(ann.token, shop, path));
    expect(await opens(shop, ann.bearer)).toBe(false);
    await pictures.close();
  });

  test("a view that sends too fast is read slower, and loses nothing", async () => {
    await remote.restart({ limits: { messages: { burst: 3, perSecond: 40 } } });
    const { shop } = remote.projects;
    const { pageId } = await sameDesign(remote);
    const agent = await remote.agent(
      remote.token("agent", "claude", { shop: "write" }).token,
      shop,
    );
    const view = remote.view(
      remote.token("person", "Ann", { shop: "write" }).token,
      shop,
      await onlyFile(agent),
    );
    await live(view);
    const start = performance.now();
    const made = await Promise.all(
      Array.from({ length: 20 }, (_, i) => view.execute("renamePage", { pageId, name: `N${i}` })),
    );
    expect(made.every(({ ok }) => ok)).toBe(true);
    // Seventeen too many: what comes after them waits its time.
    expect(await view.execute("renamePage", { pageId, name: "Last" })).toMatchObject({ ok: true });
    expect(performance.now() - start).toBeGreaterThan(300);
  });
});
