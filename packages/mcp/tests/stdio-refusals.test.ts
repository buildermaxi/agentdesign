// What the bridge makes of an answer that is not the app's own, as a proxy's (#70): whether a write
// was made, and which secrets of the address are in what is said of it.

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { NOT_RUN, singleDocument, startMcpServer } from "../src/index.ts";
import { redactor } from "../src/redact.ts";
import { memoryFixture, output, toolError, type ToolResult } from "./helpers.ts";

const BRIDGE = join(import.meta.dir, "../src/stdio-main.ts");

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

/** An answer of a proxy in place of the app's: before the call reaches the app, or once it was made. */
type Answer = {
  when: "before" | "after";
  status: number;
  body: string | ((asked: URL, id: unknown) => string);
};

/** An app behind a proxy, and an agent whose bridge is given `query` and `login` in its address. */
async function behindProxy({ query = "", login = "" } = {}) {
  const { host, session } = memoryFixture();
  const app = await startMcpServer({ services: { documents: singleDocument(host) }, port: 0 });
  if (!app.ok) throw new Error(app.message);
  cleanup.push(() => app.close());
  const state: { answer: Answer | null; calls: number } = { answer: null, calls: 0 };
  const proxy = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { answer } = state;
      const { method } = request;
      const body = await request.text();
      const said = () => {
        const { id } = JSON.parse(body === "" ? "{}" : body) as { id?: unknown };
        const text =
          typeof answer?.body === "string" ? answer.body : answer?.body(new URL(request.url), id);
        const headers = { "content-type": "application/json" };
        return new Response(text, { status: answer?.status ?? 500, headers });
      };
      if (answer?.when === "before") return said();
      if (body.includes('"tools/call"')) state.calls += 1;
      const headers = new Headers(request.headers);
      headers.set("host", new URL(app.url).host);
      const given = await fetch(app.url, { method, headers, ...(body === "" ? {} : { body }) });
      if (answer === null) return given;
      await given.text();
      return said();
    },
  });
  cleanup.push(() => proxy.stop(true));
  const client = new Client(
    { name: "stdio-agent", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BRIDGE, "--url", `http://${login}127.0.0.1:${proxy.port}/mcp${query}`],
    stderr: "pipe",
  });
  let logged = "";
  transport.stderr?.on("data", (chunk) => (logged += String(chunk)));
  await client.connect(transport);
  cleanup.push(() => client.close());
  // The bridge is connected to the app from here on: what follows is of a call, not of an opening.
  await client.listTools();
  return {
    client,
    state,
    logged: () => logged,
    pages: () => Object.values(session.document.pages).map(({ name }) => name),
    create: async (name: string) =>
      (await client.callTool({ name: "create_page", arguments: { name } })) as ToolResult,
  };
}

const rpcError = (error: object) => JSON.stringify({ jsonrpc: "2.0", error, id: null });

/** What `agentdesign serve --remote` 0.1.0 answers as it stops: nothing in it is the server's alone. */
const STOPPING_0_1_0 = rpcError({ code: -32000, message: "The server is stopping." });
const STOPPING = rpcError({
  code: -32000,
  message: "The server is stopping.",
  data: { reason: NOT_RUN },
});

describe("a 503 in place of an answer", () => {
  test.each([
    ["a proxy's own JSON-RPC error", rpcError({ code: -32603, message: "Upstream timed out." })],
    ["the words of a server of 0.1.0", STOPPING_0_1_0],
    ["another reason", rpcError({ code: -32000, message: "No.", data: { reason: "overloaded" } })],
    ["the mark in other words than the server's", `Upstream said: ${STOPPING}`],
    ["the mark with no JSON-RPC error", JSON.stringify({ error: { data: { reason: NOT_RUN } } })],
    ["the mark in answer to a request", STOPPING.replace('"id":null', '"id":1')],
    ["the mark outside of the error's data", rpcError({ code: -32000, message: NOT_RUN })],
  ])("after the write was made is unknown, never refused: %s", async (_, body) => {
    const { state, create, pages } = await behindProxy();
    state.answer = { when: "after", status: 503, body };
    const told = toolError(await create("Once"));
    expect(pages()).toEqual(["Once"]);
    expect(state.calls).toBe(1);
    expect(told).toMatchObject({ kind: "host", reason: "outcome-unknown" });
    expect(told.message).toContain("may or may not have been done");
  });

  test("of a server of 0.1.0 that stops is unknown too: it does not say enough", async () => {
    const { state, create, pages } = await behindProxy();
    state.answer = { when: "before", status: 503, body: STOPPING_0_1_0 };
    expect(toolError(await create("P")).reason).toBe("outcome-unknown");
    expect(pages()).toEqual([]);
  });

  test("that the server marked is refused, and the same call is made once it is back", async () => {
    const { state, create, pages } = await behindProxy();
    state.answer = { when: "before", status: 503, body: STOPPING };
    const refused = toolError(await create("P"));
    expect(refused).toMatchObject({ kind: "host", reason: "request-refused" });
    expect(refused.message).toContain("The server is stopping.");
    expect(state.calls).toBe(0);
    state.answer = null;
    output(await create("P"));
    expect(pages()).toEqual(["P"]);
  });

  test("the mark with another status is no refusal: the server gives it with 503 alone", async () => {
    const { state, create } = await behindProxy();
    state.answer = { when: "after", status: 502, body: STOPPING };
    expect(toolError(await create("P")).reason).toBe("outcome-unknown");
  });
});

const echoingError = (_: URL, id: unknown) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code: -32050, message: "No t0ken-1", data: { "t0ken-1": ["of t0ken-1", 7] } },
  });
const redacted = (address: string, text: string) => redactor(new URL(address))(text);
const COMMON = "https://design.example.com/mcp?branch=main&v=2&on=true&port=503";

describe("a secret of the address", () => {
  test("that a proxy echoes is in nothing the agent gets, nor in stderr", async () => {
    const secrets = /t0ken|s3cret|a\/b\+c|a%2Fb/i;
    const { state, client, create, logged } = await behindProxy({
      query: "?key=t0ken-1&next=a%2Fb%2Bc%3D%3D",
      login: "ann:s3cret-pass@",
    });
    state.answer = {
      when: "before",
      // Not 401 nor 403: one of another sign-in page ends the connection, and its text is not kept.
      status: 413,
      body: ({ search, searchParams }) =>
        `Unknown key t0ken-1, next ${searchParams.get("next")} of ${search} for s3cret-pass.`,
    };
    const { message } = toolError(await create("P"));
    expect(message).toContain("Unknown key [hidden], next [hidden]");
    expect(message).not.toMatch(secrets);
    const listed = await client.listTools().catch((error: unknown) => String(error));
    expect(listed).toContain("Unknown key [hidden]");
    expect(listed).not.toMatch(secrets);

    // What the bridge logs by itself quotes the answer too.
    state.answer = { ...state.answer, status: 502 };
    await create("P");
    await client.close();
    expect(logged()).toContain("Unknown key [hidden]");
    expect(logged()).not.toMatch(secrets);
  });

  test.each([400, 200])(
    "in a JSON-RPC error of a proxy, given with %d, is taken out",
    async (status) => {
      const { state, create, client } = await behindProxy({ query: "?key=t0ken-1" });
      state.answer = { when: "before", status, body: echoingError };
      const error: unknown = await create("P").catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: -32050, data: { "[hidden]": ["of [hidden]", 7] } });
      expect(String(error)).toContain("No [hidden]");
      const listed: unknown = await client.listTools().catch((thrown: unknown) => thrown);
      expect(String(listed)).toContain("No [hidden]");
    },
  );

  test("is in no complaint about the command line", () => {
    for (const args of [
      ["--url", "htp://ann:s3cret@design.example.com/mcp?key=t0ken"],
      ["--url", "ann:s3cret@design.example.com/mcp?key=t0ken"],
      ["https://ann:s3cret@design.example.com/mcp?key=t0ken"],
      ["--url https://ann:s3cret@design.example.com/mcp?key=t0ken"],
    ]) {
      const run = Bun.spawnSync([process.execPath, BRIDGE, ...args], { stdin: "ignore" });
      expect(run.exitCode).toBe(2);
      expect(run.stderr.toString()).toContain("Usage: agentdesign mcp");
      expect(run.stderr.toString()).not.toMatch(/s3cret|t0ken/);
    }
  });

  test.each([
    ["encoded", "?key=a%2Fb%3Dc", "no a%2Fb%3Dc", "no [hidden]"],
    ["encoded in small letters", "?key=a%2Fb%3Dc", "no a%2fb%3dc", "no [hidden]"],
    ["decoded", "?key=a%2Fb%3Dc", "no a/b=c", "no [hidden]"],
    ["encoded, given bare", "?key=a/b=c", "no a%2Fb%3Dc", "no [hidden]"],
    ["a space given as a plus", "?key=one+two", "no 'one two'", "no '[hidden]'"],
    ["a plus kept as it is", "?key=ab%2Fc+d", "no ab/c+d", "no [hidden]"],
    ["in JSON", "?key=a%22b%5Cc", String.raw`{"key":"a\"b\\c"}`, '{"key":"[hidden]"}'],
    ["in JSON that escapes its slashes", "?key=ab%2Fcd", String.raw`"ab\/cd"`, '"[hidden]"'],
    ["in JSON of code units", "?key=ab%26cé", String.raw`"ab\u0026c\u00E9"`, '"[hidden]"'],
    ["in HTML", "?key=ab%26c'%22", "<p>ab&amp;c&#39;&quot;</p>", "<p>[hidden]</p>"],
    ["partly encoded", "?key=ab%2Fc%3Dé", "ab%2Fc=%c3%A9", "[hidden]"],
    [
      "encoded twice",
      "?key=ab%2Fcd%2B",
      "/start?rd=x%253Fkey%253Dab%252Fcd%252B",
      "/start?rd=x%253Fkey%253D[hidden]",
    ],
    [
      "encoded twice, next to its name",
      "?key=main",
      "rd=x%253Fkey%253Dmain",
      "rd=x%253Fkey%253D[hidden]",
    ],
    ["with no name", "?t0ken-1", "no t0ken-1", "no [hidden]"],
    ["badly encoded", "?key=a%zzbcdef", "no a%zzbcdef", "no [hidden]"],
    ["within a longer word", "?key=0123456789ab", "no x0123456789abx", "no x[hidden]x"],
    ["within an encoded address", "?key=t0ken", "to %3Fkey%3Dt0ken%26", "to %3Fkey%3D[hidden]%26"],
    ["one that starts another", "?a=t0ken&b=t0ken-1", "t0ken-1 t0ken", "[hidden] [hidden]"],
    ["with what a pattern reads", "?key=a.b*(c)", "a.b*(c) axb", "[hidden] axb"],
  ])("is taken out %s", (_, query, text, left) => {
    expect(redacted(`https://design.example.com/mcp${query}`, text)).toBe(left);
  });

  test("the parts of the login are, encoded or not, and what a browser makes of them", () => {
    const clean = (text: string) =>
      redacted("https://build-bot:p%40ss@design.example.com/mcp", text);
    expect(clean("no build-bot")).toBe("no [hidden]");
    expect(clean("no p%40ss, p@ss")).toBe("no [hidden], [hidden]");
    expect(clean(`Basic ${btoa("build-bot:p@ss")}`)).toBe("Basic [hidden]");
    // A password is one whatever it looks like.
    expect(redacted("https://ann:monkey@design.example.com/mcp", "no monkey")).toBe("no [hidden]");
  });

  test("a value that is a short common word is left, but next to its name", () => {
    const said = "HTTP 503: the main domain has 2 true answers";
    expect(redacted(COMMON, said)).toBe(said);
    expect(redacted(COMMON, "bad branch=main, v=2")).toBe("bad branch=[hidden], v=[hidden]");
    expect(redacted(COMMON, '{"branch": "main", "v":2}')).toBe(
      '{"branch": "[hidden]", "v":[hidden]}',
    );
    expect(redacted(COMMON, "branch=mainly")).toBe("branch=mainly");
  });

  test("a long one is taken out too, and one too long to look for takes the text with it", () => {
    const long = "aB3dEf9-".repeat(1000);
    expect(redacted(`https://design.example.com/mcp?key=${long}`, `no ${long}, sorry`)).toBe(
      "no [hidden], sorry",
    );
    const longest = "%26%2F".repeat(20_000);
    expect(
      redacted(`https://design.example.com/mcp?key=${longest}`, `no ${longest}, sorry`),
    ).not.toContain("%26%2F");
  });

  test("what the address shows anyway is left, and the address stays whole", () => {
    const address = "https://design.example.com/projects/1/mcp";
    const clean = (text: string) => redacted(`${address}?in=projects&of=example.com#x`, text);
    expect(clean(`fetch ${address}?in=projects&of=example.com#x failed`)).toBe(
      `fetch ${address} failed`,
    );
    expect(clean(`fetch ${address} failed`)).toBe(`fetch ${address} failed`);
  });
});
