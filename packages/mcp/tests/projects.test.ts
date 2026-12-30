// One MCP for every project of a server (#123): each call reaches the one it names, and is refused before
// anything is looked at otherwise. Who may reach what on a real server is in `packages/server/tests/remote.test.ts`.

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createProjectsServer,
  createTransactions,
  type OpenDocuments,
  type Projects,
  type ReachableProject,
  singleDocument,
  TOOLS,
  type ToolServices,
} from "../src/index.ts";
import { everyCall, PROFILES, servedTools, type ToolResult } from "../src/testing.ts";
import {
  canonical,
  everyService,
  expectSchemaRefusal,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const HUMAN = { kind: "human" } as const;
const SHOP = "0123456789abcdef";
const BANK = "fedcba9876543210";
/** A project of the server that is not given to the caller. */
const VAULT = "00000000000000aa";
const SERVED = servedTools(PROFILES.remoteWriter.connection);
const DESIGN = { name: "card", modified: null, missing: false };
/** As list_files gives the one of a project. */
const listed = (project: string) => ({
  ...DESIGN,
  project,
  path: `opendesign://${project}/1/card.opendesign`,
  pages: 1,
  open: true,
});
const pathIn = (project: string) => `opendesign://${project}/1/card.opendesign`;

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

/** The design of a project, with what `everyCall` names. */
function projectOf(id: string) {
  const { session, host } = memoryFixture();
  const made = (name: Parameters<typeof session.execute>[0], input: object) => {
    const result = session.execute(name, input as never, { author: HUMAN, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as { [name: string]: string } & { nodeIds: string[] };
  };
  const { pageId = "" } = made("createPage", { name: "Page" });
  const { nodeId = "" } = made("createArtboard", { pageId, name: `Of ${id}`, width: 9, height: 9 });
  const { nodeIds } = made("insertHtml", { parent: nodeId, html: "<p>Hello</p>" });
  made("setToken", { name: "--ink", type: "color", value: "#222222" });
  const { commentId = "" } = made("addComment", { nodeId, text: "Bigger" });
  const { assets, renderer, app } = everyService();
  const inner = singleDocument(host, pathIn(id));
  const documents: OpenDocuments = { ...inner };
  const services: ToolServices = {
    documents,
    assets,
    renderer,
    app,
    transactions: createTransactions(),
    references: { check: () => undefined },
  };
  const named = {
    pageId,
    artboardId: nodeId,
    textId: nodeIds[0] ?? "",
    commentId,
  };
  return { session, services, named };
}

type World = {
  /** What the caller may do, by project: changed as a test goes. */
  rights: Map<string, boolean>;
  /** How many times the access is found there, once a call reached its project. */
  lasts: number;
  /** The projects opened, in order. */
  opened: string[];
  heard: string[];
  /** Runs while the designs of a project are read. */
  during(): void;
};

async function connectTo(rights: [string, boolean][]) {
  const world: World = {
    rights: new Map(rights),
    lasts: Infinity,
    opened: [],
    heard: [],
    during() {},
  };
  const there = new Map([SHOP, BANK, VAULT].map((id) => [id, projectOf(id)]));
  const names: Record<string, string> = { [SHOP]: "Shop", [BANK]: "Bank", [VAULT]: "Vault" };
  const list = (): ReachableProject[] =>
    [...world.rights].map(([id, writes]) => ({ id, name: names[id] ?? id, writes }));
  const projects: Projects = {
    serves: PROFILES.remoteWriter.connection.services,
    list,
    idOf: (reference) => /^opendesign:\/\/([0-9a-f]+)\//.exec(reference)?.[1],
    async reach(id) {
      const writes = world.rights.get(id);
      const project = there.get(id);
      if (writes === undefined || project === undefined) return "no-access";
      world.opened.push(id);
      let left = world.lasts;
      return {
        services: project.services,
        caller: { id: "claude#1", writes, allowed: () => left-- > 0 },
        onCall({ tool }) {
          world.heard.push(`${id}: ${tool}`);
          return { reached() {}, ended() {} };
        },
      };
    },
    async designs(id) {
      world.during();
      const path = pathIn(id);
      return [{ ...DESIGN, path, pages: async () => 1, open: true, active: id === SHOP }];
    },
    heard: (id) => () => {
      world.heard.push(`${id ?? "all"}: heard`);
      return { reached() {}, ended() {} };
    },
  };
  // As its host does: a server for each request, so what is served follows the access.
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const { client, close } = await session();
    try {
      return (await client.callTool({ name, arguments: args })) as ToolResult;
    } finally {
      await close();
    }
  };
  async function session() {
    const server = createProjectsServer(projects, {
      id: "claude#1",
      allowed: () => true,
      notes: () => "",
    });
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await Promise.all([server.connect(theirs), client.connect(ours)]);
    const close = async () => {
      await client.close();
      await server.close();
    };
    return { client, close };
  }
  const texts = () => [...there.values()].map(({ session: each }) => canonical(each));
  return { world, there, call, session, texts };
}

const toolNamed = (name: string) => {
  const tool = TOOLS.find((each) => each.name === name);
  if (tool === undefined) throw new Error(`No tool ${name}.`);
  return tool;
};
/** The arguments of the call of `name` for `project`. */
function argsFor(name: string, project: string, there: ReturnType<typeof projectOf>) {
  const args = everyCall({ ...there.named, transactionId: "none" })[name];
  const { namedBy } = toolNamed(name);
  if (namedBy === "none" || namedBy === "projects") return args;
  return { ...args, [namedBy]: namedBy === "project" ? project : pathIn(project) };
}

test("every tool has its call here, and only two are about no single project", () => {
  const calls = everyCall({
    pageId: "",
    artboardId: "",
    textId: "",
    commentId: "",
    transactionId: "",
  });
  // A tool added gets its call in `everyCall`, and is then refused as the others below.
  expect(Object.keys(calls).toSorted()).toEqual(SERVED.toSorted());
  const about = (namedBy: string) => SERVED.filter((name) => toolNamed(name).namedBy === namedBy);
  expect(about("none")).toEqual(["get_guide"]);
  expect(about("projects")).toEqual(["list_files"]);
  expect(about("project")).toEqual(["add_image", "create_file"]);
  expect(about("path")).toEqual(["open_file"]);
});

test("what says the project is required of every tool, in its schema", async () => {
  const { session } = await connectTo([[SHOP, true]]);
  const { client, close } = await session();
  cleanup.push(close);
  const { tools } = await client.listTools();
  expect(tools.map(({ name }) => name)).toEqual(SERVED);
  for (const { name, inputSchema } of tools) {
    const { namedBy } = toolNamed(name);
    const { required = [] } = inputSchema as { required?: string[] };
    const needs = namedBy === "none" || namedBy === "projects" ? [] : [namedBy];
    expect({
      name,
      needs: required.filter((each) => ["file", "path", "project"].includes(each)),
    }).toEqual({ name, needs });
  }
});

const ABOUT_ONE = SERVED.filter((name) => !["none", "projects"].includes(toolNamed(name).namedBy));

describe("every tool about one project", () => {
  test("that says none is refused with what to give, and opens nothing", async () => {
    const { world, there, call, texts } = await connectTo([
      [SHOP, true],
      [BANK, false],
    ]);
    const before = texts();
    for (const name of ABOUT_ONE) {
      const { namedBy } = toolNamed(name);
      const { [namedBy]: _left, ...args } = argsFor(name, SHOP, there.get(SHOP)!) ?? {};
      for (const given of [args, { ...args, [namedBy]: 7 }, { ...args, [namedBy]: null }]) {
        // oxlint-disable-next-line no-await-in-loop -- one call after the other
        const error = toolError(await call(name, given));
        expect(error.message).toStartWith(`${name} was not run: `);
        expect(error.message).toContain(`\`${namedBy}\``);
        if (namedBy === "project") {
          expect(error).toMatchObject({
            kind: "file",
            reason: "project-required",
            // Those it may write alone.
            projects: [{ id: SHOP, name: "Shop" }],
          });
          expect(error.message).toContain(`"Shop" (\`${SHOP}\`)`);
        } else {
          expect(error).toMatchObject({ kind: "file", reason: "file-required" });
          expect(error.message).toContain("list_files");
        }
        expect(JSON.stringify(error)).not.toContain("Vault");
      }
    }
    expect(world).toMatchObject({ opened: [], heard: [] });
    expect(texts()).toEqual(before);
  });

  test("answers of one with no access as of one that never was, and of what is no reference", async () => {
    const { world, there, call, texts } = await connectTo([[SHOP, true]]);
    const before = texts();
    for (const name of ABOUT_ONE) {
      const { namedBy } = toolNamed(name);
      const args = argsFor(name, SHOP, there.get(SHOP)!);
      const others =
        namedBy === "project"
          ? [VAULT, BANK, "1".repeat(16), "Vault", "Shop", "", "../bank", pathIn(SHOP)]
          : [
              pathIn(VAULT),
              pathIn(BANK),
              pathIn("1".repeat(16)),
              "/etc/passwd",
              "",
              "opendesign://",
              SHOP,
            ];
      const said = new Set<string>();
      for (const other of others) {
        // oxlint-disable-next-line no-await-in-loop -- one call after the other
        said.add(JSON.stringify(await call(name, { ...args, [namedBy]: other })));
      }
      expect({ name, answers: said.size }).toEqual({ name, answers: 1 });
      const [answer = ""] = said;
      expect(answer).toContain(namedBy === "project" ? "unknown-project" : "invalid-path");
      for (const word of ["Vault", VAULT, "Bank", BANK]) expect(answer).not.toContain(word);
    }
    expect(world).toMatchObject({ opened: [], heard: [] });
    expect(texts()).toEqual(before);
  });

  test("changes nothing of one that is read only, though it writes in another", async () => {
    const { there, call, texts } = await connectTo([
      [SHOP, true],
      [BANK, false],
    ]);
    const readable = servedTools(PROFILES.remoteReader.connection);
    const before = texts();
    for (const name of ABOUT_ONE) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      const result = await call(name, argsFor(name, BANK, there.get(BANK)!));
      const { reason, message } = result.isError
        ? toolError(result)
        : { reason: null, message: "" };
      if (readable.includes(name))
        expect({ name, reason }).not.toEqual({ name, reason: "read-only" });
      else {
        expect({ name, reason }).toEqual({ name, reason: "read-only" });
        expect(message).toContain("get_guide `access`");
      }
    }
    expect(texts()).toEqual(before);
    // The transaction of a writer is no way in either.
    const staged = await call("get_tree", { file: pathIn(BANK), transactionId: "t-1" });
    expect(toolError(staged)).toMatchObject({ reason: "read-only" });
  });

  test("gives nothing and writes nothing once its access ended in the middle", async () => {
    for (const name of ABOUT_ONE) {
      // Found when the call begins to run, then no more: before a write, and before the answer.
      for (const lasts of [0, 1]) {
        // oxlint-disable-next-line no-await-in-loop -- one call after the other
        const { world, there, call, texts } = await connectTo([[SHOP, true]]);
        const before = texts();
        world.lasts = lasts;
        // oxlint-disable-next-line no-await-in-loop
        const result = await call(name, argsFor(name, SHOP, there.get(SHOP)!));
        const { reason } = result.isError ? toolError(result) : { reason: null };
        expect({ name, lasts, reason }).toEqual({ name, lasts, reason: "access-ended" });
        expect({ name, same: texts()[0] === before[0] }).toEqual({ name, same: true });
      }
    }
  });

  test("reaches the one it names, and is told to its people alone", async () => {
    const { world, there, call } = await connectTo([
      [SHOP, true],
      [BANK, true],
    ]);
    const bank = there.get(BANK)!;
    output(await call("rename_page", argsFor("rename_page", BANK, bank)));
    expect(canonical(bank.session)).toContain("Made");
    expect(canonical(there.get(SHOP)!.session)).not.toContain("Made");
    expect(world).toMatchObject({ opened: [BANK], heard: [`${BANK}: rename_page`] });
  });
});

describe("what an agent is told, as its access changes", () => {
  test("is what it may do in at least one project, from its next request", async () => {
    const { world, call, session } = await connectTo([[BANK, false]]);
    const tools = async () => {
      const { client, close } = await session();
      const { tools: served } = await client.listTools();
      await close();
      return served.map(({ name }) => name);
    };
    const reading = servedTools(PROFILES.remoteReader.connection);
    expect(await tools()).toEqual(reading);
    const page = { file: pathIn(SHOP), name: "Made" };
    expect(toolError(await call("create_page", page))).toMatchObject({ reason: "read-only" });
    world.rights.set(SHOP, true);
    expect(await tools()).toEqual(SERVED);
    output(await call("create_page", page));
    const guide = async () =>
      output<{ guide: string }>(await call("get_guide", { topic: "access" })).guide;
    const mixed = await guide();
    expect(mixed).toContain(`"Shop" (\`${SHOP}\`, read and write)`);
    expect(mixed).toContain(`"Bank" (\`${BANK}\`, read only)`);
    expect(mixed).not.toContain("Vault");
    world.rights.clear();
    expect(await tools()).toEqual(reading);
    expect(await guide()).toContain("no project now");
    expect(toolError(await call("get_tree", { file: pathIn(SHOP) }))).toMatchObject({
      reason: "invalid-path",
    });
  });
});

describe("list_files", () => {
  test("gives every project that may be reached and its designs, and opens none", async () => {
    const { world, call } = await connectTo([
      [SHOP, true],
      [BANK, false],
    ]);
    const shop = { id: SHOP, name: "Shop", writes: true };
    const bank = { id: BANK, name: "Bank", writes: false };
    expect(output(await call("list_files"))).toEqual({
      projects: [shop, bank],
      files: [{ ...listed(SHOP), active: true }, listed(BANK)],
      total: 2,
    });
    expect(output(await call("list_files", { project: BANK }))).toEqual({
      projects: [bank],
      files: [listed(BANK)],
      total: 1,
    });
    const first = output<{ nextCursor: string }>(await call("list_files", { limit: 1 }));
    expect(output(await call("list_files", { cursor: first.nextCursor }))).toMatchObject({
      files: [listed(BANK)],
      total: 2,
    });
    expect(world.opened).toEqual([]);
    expect(world.heard.slice(0, 2)).toEqual(["all: heard", `${BANK}: heard`]);
  });

  test("narrowed to one that is not reached, says those that are", async () => {
    const { world, call } = await connectTo([[SHOP, false]]);
    const answers = await Promise.all(
      [VAULT, "1".repeat(16), "Vault", "", 7, null].map((project) =>
        call("list_files", { project }),
      ),
    );
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(toolError(answers[0] as ToolResult)).toMatchObject({
      reason: "unknown-project",
      projects: [{ id: SHOP, name: "Shop" }],
    });
    expect(world.heard).toEqual([]);
    expectSchemaRefusal(await call("list_files", { projects: [SHOP] }));
  });

  test("tells nothing of a project whose access ended while it was read", async () => {
    const { world, call } = await connectTo([
      [SHOP, true],
      [BANK, true],
    ]);
    world.during = () => world.rights.delete(BANK);
    const answer = output(await call("list_files"));
    expect(answer).toMatchObject({ projects: [{ id: SHOP }], total: 1 });
    expect(JSON.stringify(answer)).not.toContain(BANK);
  });
});
