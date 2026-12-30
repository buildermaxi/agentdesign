// What each host tells its agents (#20), on the four connections there are: `PROFILES`. That a host
// gives the connection of its profile is tested with it: `serve.test.ts`, `app-host.test.ts` and
// `remote.test.ts` of `packages/server`.

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, test } from "bun:test";
import {
  buildGuide,
  connectionOf,
  createMcpServer,
  FULL_CONNECTION,
  guideTopics,
  serverInstructions,
  singleDocument,
  TOOLS,
  type ToolServices,
  VISUAL_CHECKS,
} from "../src/index.ts";
import { type ProfileName, PROFILES, servedTools } from "../src/testing.ts";
import {
  canonical,
  everyService,
  expectSchemaRefusal,
  type ListedTool,
  memoryFixture,
  output,
  pointersOf,
  sizeOf,
  TEXT_BUDGET,
  textsOf,
  toolError,
  type ToolResult,
} from "./helpers.ts";

const NAMES = Object.keys(PROFILES) as ProfileName[];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

/** The SDK's client, connected to a server that is given what the host of `name` gives its own. */
async function connectAs(name: ProfileName) {
  const { connection } = PROFILES[name];
  const { session, host } = memoryFixture();
  const { assets, renderer, app, fonts, transactions, files } = everyService();
  const has = (need: Parameters<typeof connection.services.has>[0]) =>
    connection.services.has(need);
  const services: ToolServices = {
    documents: singleDocument(host),
    images: assets,
    ...(has("assets") ? { assets } : {}),
    ...(has("renderer") ? { renderer } : {}),
    ...(has("app") ? { app } : {}),
    ...(has("fonts") ? { fonts } : {}),
    ...(has("transactions") ? { transactions } : {}),
    ...(has("files") ? { files } : {}),
    ...(connection.references ? { references: { check: () => undefined } } : {}),
  };
  const { caller: id, place, writes } = connection;
  const caller = id === undefined ? undefined : { id, writes, allowed: () => true };
  expect(connectionOf(services, caller, { place })).toEqual({
    ...connection,
    caller: id,
    notes: undefined,
  });
  const server = createMcpServer(services, {
    ...(caller === undefined ? {} : { caller }),
    ...(place === undefined ? {} : { place }),
  });
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-agent", version: "1.0.0" });
  await Promise.all([server.connect(theirs), client.connect(ours)]);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  const { tools } = await client.listTools();
  return {
    client,
    session,
    tools: tools as ListedTool[],
    call: async (tool: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name: tool, arguments: args })) as ToolResult,
  };
}
type Connected = Awaited<ReturnType<typeof connectAs>>;

/** Everything the connection says of how to work, each text with where it is read. */
async function guidanceOf({ client, tools, call }: Connected): Promise<[string, string][]> {
  const { inputSchema } = tools.find(({ name }) => name === "get_guide") as ListedTool;
  const { properties } = inputSchema as { properties: { topic: { enum: string[] } } };
  const topics = properties.topic.enum;
  const guide = async (args: Record<string, unknown>) =>
    output<{ guide: string }>(await call("get_guide", args)).guide;
  const { prompts } = await client.listPrompts();
  return [
    ["the instructions", client.getInstructions() ?? ""],
    ["get_guide", await guide({})],
    ...(await Promise.all(
      topics.map(async (topic): Promise<[string, string]> => [topic, await guide({ topic })]),
    )),
    ...(await Promise.all(
      prompts.map(async ({ name }): Promise<[string, string]> => {
        const { messages } = await client.getPrompt({ name });
        return [`the prompt ${name}`, JSON.stringify(messages)];
      }),
    )),
    ...tools.map((tool): [string, string] => [tool.name, textsOf(tool).join("\n")]),
  ];
}

describe.each(NAMES)("the guidance of `%s`", (name) => {
  const { connection } = PROFILES[name];

  test("names no tool it is not served", async () => {
    const connected = await connectAs(name);
    const served = servedTools(connection);
    expect(connected.tools.map((tool) => tool.name)).toEqual(served);
    const others = TOOLS.map((tool) => tool.name).filter((tool) => !served.includes(tool));
    const named = (await guidanceOf(connected)).flatMap(([where, text]) =>
      others
        .filter((tool) => new RegExp(`(?<![\\w-])${tool}(?![\\w-])`).test(text))
        .map((tool) => `${where}: ${tool}`),
    );
    expect(named).toEqual([]);
  });

  test("sends to no topic it is not served", async () => {
    const connected = await connectAs(name);
    const topics = [...guideTopics(connection).keys()] as string[];
    const sent = connected.tools.flatMap((tool) =>
      pointersOf(tool).map((topic) => `${tool.name}: ${topic}`),
    );
    expect(sent.length).toBeGreaterThan(10);
    expect(sent.filter((each) => !topics.includes(each.split(": ")[1] ?? ""))).toEqual([]);
    for (const [where, text] of await guidanceOf(connected)) {
      const named = [...text.matchAll(/`(\w+)` topic|topics?:? `(\w+)`|get_guide `(\w+)`/g)];
      for (const [, before, after, called] of named) {
        expect({ where, topic: topics.includes(before ?? after ?? called ?? "") }).toEqual({
          where,
          topic: true,
        });
      }
    }
  });

  test("stays within the budget of the tools' texts", async () => {
    const { tools } = await connectAs(name);
    expect(sizeOf(tools)).toBeLessThanOrEqual(TEXT_BUDGET);
  });

  test("its `access` topic holds where it leads, what it may do and its instructions", async () => {
    const { client, call } = await connectAs(name);
    const { guide } = output<{ guide: string }>(await call("get_guide", { topic: "access" }));
    expect(guide).toContain(client.getInstructions() as string);
    expect(guide).toContain(connection.writes ? "read and write" : "read only");
    const place = {
      app: "app",
      folder: "/work/designs",
      remoteWriter: "Shop",
      remoteReader: "Shop",
    };
    expect(guide).toContain(place[name]);
  });
});

test("a tab behind what the user looks at is told of the app alone: no other has one (#94)", async () => {
  for (const name of NAMES) {
    // oxlint-disable-next-line no-await-in-loop -- one connection after the other
    const guidance = await guidanceOf(await connectAs(name));
    const named = guidance.filter(([, text]) =>
      /background tab|open in the background|open behind|your tab/.test(text),
    );
    expect({ name, where: named.map(([where]) => where) }).toEqual({
      name,
      where:
        name === "app" ? expect.arrayContaining(["get_guide", "open_file", "create_file"]) : [],
    });
  }
});

describe("a caller who may only read", () => {
  test("is told to inspect and to report, and never how to write", async () => {
    const { client, call } = await connectAs("remoteReader");
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("You may read this project, not change it");
    expect(instructions).toContain("Report what you find");
    const { guide } = output<{ guide: string }>(await call("get_guide"));
    expect(guide).toContain("## How to inspect");
    expect(guide).not.toContain("## How to work");
    expect(guide).not.toContain("## Supported CSS");
    const { prompts } = await client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(["design-review"]);
  });

  test("is told in `review` what to report, never to change it", () => {
    const review = buildGuide("review", PROFILES.remoteReader.connection);
    for (const words of [
      "Set them with",
      "do not guess a height",
      "what you left",
      "is done",
      "use them for",
    ]) {
      expect(review).not.toContain(words);
      expect(buildGuide("review")).toContain(words);
    }
    expect(review).toContain("suggest `height: fit-content`");
  });

  test("is refused a tool of its former list with why and what to do, and nothing is written", async () => {
    const { session, call } = await connectAs("remoteReader");
    const before = canonical(session);
    for (const tool of ["create_page", "undo_my_changes", "list_checkpoints"]) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      const error = toolError(await call(tool, { name: "P" }));
      expect(error).toMatchObject({ kind: "host", reason: "read-only" });
      expect(error.message).toStartWith(`${tool} was not run: `);
      expect(error.message).toContain("get_guide `access`");
    }
    expect(canonical(session)).toBe(before);
  });

  test("is refused a prompt of its former list with why, and an unknown one as before", async () => {
    const { client } = await connectAs("remoteReader");
    await expect(client.getPrompt({ name: "port-a-screen" })).rejects.toThrow("to read it");
    await expect(client.getPrompt({ name: "nope" })).rejects.toThrow("nope");
  });
});

describe("a caller the host verified", () => {
  test("is told that its access makes its writes its own, never the name its client gives", async () => {
    const connected = await connectAs("remoteWriter");
    const texts = await guidanceOf(connected);
    const wrong = texts.filter(([, text]) =>
      /client(?:'s|s with the same| with the same) name|per client name|sharing a name/.test(text),
    );
    expect(wrong.map(([where]) => where)).toEqual([]);
    const { guide } = output<{ guide: string }>(await connected.call("get_guide"));
    expect(guide).toContain("every client that connects with this access counts as one author");
  });
});

describe("an argument of when the caller could write", () => {
  test("is refused as the access that ended, not as a mistake", async () => {
    const { call } = await connectAs("remoteReader");
    for (const [tool, args] of [
      ["get_tree", { transactionId: "t-1" }],
      ["get_guide", { topic: "import" }],
      ["get_guide", { topic: "css" }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      const error = toolError(await call(tool, args));
      expect(error).toMatchObject({ kind: "host", reason: "read-only" });
      expect(error.message).toContain("get_guide `access`");
    }
    expectSchemaRefusal(await call("get_guide", { topic: "colors" }));
    expectSchemaRefusal(await call("get_tree", { nope: 1 }));
  });
});

describe("a server without a service", () => {
  test("says so at the connection, and refuses its tools with what to do instead", async () => {
    const { client, call } = await connectAs("folder");
    expect(client.getInstructions()).toContain("No image can be added here");
    const error = toolError(await call("add_image", { source: "https://example.com/a.png" }));
    expect(error).toMatchObject({ kind: "host", reason: "not-served" });
    expect(error.message).toContain("draw a placeholder");
    await expect(call("no_such_tool")).rejects.toThrow("no_such_tool");
  });

  test("names, as the checks a browser is needed for, only tools every host serves", () => {
    const served = new Set(servedTools(PROFILES.remoteReader.connection));
    expect(VISUAL_CHECKS.filter((name) => !served.has(name))).toEqual([]);
    expect(VISUAL_CHECKS).toContain("screenshot");
  });

  test("tells each one it lacks, with what to do instead", () => {
    const all = serverInstructions(FULL_CONNECTION);
    for (const need of ["assets", "renderer", "app", "fonts", "transactions", "files"] as const) {
      const services = new Set(FULL_CONNECTION.services);
      services.delete(need);
      const less = serverInstructions({ ...FULL_CONNECTION, services });
      expect(less.length).toBeGreaterThan(all.length);
      expect(buildGuide("access", { ...FULL_CONNECTION, services })).toContain(less);
    }
  });
});
