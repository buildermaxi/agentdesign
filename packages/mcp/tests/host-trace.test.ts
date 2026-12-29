// The shared trace on the memory host (#259): the reference every host is compared with. The smoke
// test runs the same trace in the app (`packages/desktop/tests/smoke/host-trace.ts`).
//
// `UPDATE_HOST_TRACE=1 bun test packages/mcp/tests/host-trace.test.ts`, then `bun run fmt`, writes
// the two fixtures again. Read their diff: each line of it is a behavior that changed.

import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createMemoryAssetStore,
  createMemoryFontService,
  createTransactions,
  singleDocument,
  type ToolNeed,
  type ToolServices,
} from "../src/index.ts";
import {
  createMemoryWorkspace,
  type HostTrace,
  type InventoryEntry,
  runHostTrace,
  toolInventory,
  traceDifferences,
} from "../src/testing.ts";
import { createNormalizer } from "../src/testing/normalize.ts";
import { connect, fakeApp, fakeFiles, fakeRenderer, memoryFixture } from "./helpers.ts";

const FIXTURES = join(import.meta.dir, "fixtures");
const TRACE = join(FIXTURES, "host-trace.json");
const INVENTORY = join(FIXTURES, "tool-inventory.json");
const UPDATE = process.env.UPDATE_HOST_TRACE === "1";

const RENDERED = "needs the render window: smoke/render.ts, smoke/lint.ts and smoke/tools.ts";
/**
 * The tools the trace does not call, each with where its host is tested instead. A new tool is
 * either called by the trace or listed here.
 */
const NOT_TRACED: Readonly<Record<string, string>> = {
  screenshot: RENDERED,
  get_computed_styles: RENDERED,
  lint: RENDERED,
  render_breakpoints: RENDERED,
  render_modes: RENDERED,
  get_accessibility_tree: RENDERED,
  export_file: "needs a renderer and a disk: smoke/export.ts, and smoke/serve.ts of the server",
  list_fonts: "needs the system's fonts and the cache: smoke/fonts.ts",
  add_google_font: "needs the font cache: smoke/fonts.ts",
};

/** Runs the trace on a new workspace whose ID suffixes come from `newSuffix`. */
async function traced(newSuffix: () => string): Promise<HostTrace> {
  const workspace = await createMemoryWorkspace({ newSuffix });
  try {
    return await runHostTrace(workspace);
  } finally {
    await workspace.close();
  }
}

const numbered = (prefix: string) => {
  let count = 0;
  return () => `${prefix}${++count}x`;
};
/** Eight characters, as the app's: the IDs of two sessions then sort in any order. */
const random = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");

const refuseRename = () => Promise.reject(new Error("no rename here"));

describe("the trace on the memory host", () => {
  let trace: HostTrace;
  beforeAll(async () => {
    trace = await traced(numbered("mem"));
    if (UPDATE) await Bun.write(TRACE, JSON.stringify(trace));
  }, 60_000);

  test("gives the recorded replies, refusals, authors, undo steps and documents", async () => {
    const recorded = (await Bun.file(TRACE).json()) as HostTrace;
    expect(traceDifferences(recorded, trace)).toEqual([]);
    expect(trace).toEqual(recorded);
  });

  test("gives the same record whatever the ID suffixes", async () => {
    // Several draws: an order that depends on the suffixes shows in some of them only.
    const again = await Promise.all([random, random, random, random].map(traced));
    for (const other of again) expect(traceDifferences(trace, other)).toEqual([]);
  }, 60_000);

  test("gives the same record with suffixes that look like its labels, or like words", async () => {
    let [labels, rest] = [0, 0];
    const words = ["color", "start", "1", "s1"];
    const again = await Promise.all([
      traced(() => `s${labels++}`),
      traced(() => words.shift() ?? `rest${rest++}`),
    ]);
    for (const other of again) expect(traceDifferences(trace, other)).toEqual([]);
  }, 60_000);

  test("renames a file only once the request sent before is at the host", async () => {
    const workspace = await createMemoryWorkspace({ newSuffix: numbered("late") });
    const order: string[] = [];
    // The requests that a rename must find outstanding take longer to arrive than any pause.
    const slow = Bun.serve({
      port: 0,
      async fetch(request) {
        const body = await request.text();
        const outstanding =
          body.includes("Poster, moved") ||
          (body.includes("wait_for_changes") && !body.includes('"timeoutMs":0'));
        if (outstanding) {
          await Bun.sleep(400);
          order.push("request");
        }
        const headers = new Headers(request.headers);
        headers.set("host", new URL(workspace.url).host);
        const { method } = request;
        return fetch(workspace.url, { method, headers, ...(body === "" ? {} : { body }) });
      },
    });
    const { human } = workspace;
    const host = {
      ...workspace,
      url: `http://127.0.0.1:${slow.port}/mcp`,
      human: {
        ...human,
        async rename(file: string, name: string) {
          order.push("rename");
          await human.rename(file, name);
        },
      },
    };
    try {
      expect(traceDifferences(trace, await runHostTrace(host))).toEqual([]);
      expect(order).toEqual(["request", "rename", "request", "rename"]);
    } finally {
      await slow.stop(true);
      await workspace.close();
    }
  }, 60_000);

  test("a host that fails during a request fails the trace, and leaves nothing unhandled", async () => {
    const workspace = await createMemoryWorkspace({ newSuffix: numbered("fails") });
    const unhandled: unknown[] = [];
    const note = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", note);
    try {
      const host = { ...workspace, human: { ...workspace.human, rename: refuseRename } };
      expect(await runHostTrace(host).catch(String)).toBe("Error: no rename here");
      await Bun.sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
      await workspace.close();
    }
  }, 60_000);

  test("calls every tool, but those listed with where their host is tested", () => {
    const called = new Set(
      trace.sections.flatMap(({ steps }) =>
        // Only refused, a tool shows nothing of what it does.
        steps.filter((step) => step.refused === undefined).map(({ does }) => does),
      ),
    );
    const missing = toolInventory()
      .map(({ name }) => name)
      .filter((name) => !called.has(name));
    expect(missing.toSorted()).toEqual(Object.keys(NOT_TRACED).toSorted());
  });
});

describe("createNormalizer", () => {
  test("keeps the feeds of two documents apart", () => {
    const normalizer = createNormalizer([]);
    const cursors = ["one:4", "two:4", "one:5"];
    for (const cursor of cursors) normalizer.learn({ cursor });
    expect(cursors.map((cursor) => normalizer.value({ cursor }))).toEqual([
      { cursor: "<feed 1>:4" },
      { cursor: "<feed 2>:4" },
      { cursor: "<feed 1>:5" },
    ]);
    // As a call gives it back.
    expect(normalizer.value({ since: "two:4" })).toEqual({ since: "<feed 2>:4" });
  });

  test("replaces the IDs it knows, once each, and no word that looks like one", () => {
    const normalizer = createNormalizer([]);
    normalizer.learn({ nodeId: "1-s2" });
    normalizer.learn({ nodeId: "1-color" });
    expect(normalizer.value({ "1-s2": "1-color, 1-s2", style: "background-color: red" })).toEqual({
      "1-s1": "1-s2, 1-s1",
      style: "background-color: red",
    });
  });
});

describe("traceDifferences", () => {
  const one: HostTrace = {
    sections: [
      { name: "card", steps: [{ by: "builder", does: "set_text", reply: { file: "/a", ok: 1 } }] },
    ],
  };
  const changed = (change: (copy: HostTrace) => void): string[] => {
    const copy = structuredClone(one);
    change(copy);
    return traceDifferences(one, copy);
  };

  test("says the step and the field, with both values", () => {
    expect(changed(() => {})).toEqual([]);
    expect(
      changed(({ sections }) => {
        Object.assign(sections[0]?.steps[0] ?? {}, { by: "human", reply: { file: "/b", ok: 1 } });
      }),
    ).toEqual([
      'card, step 1 (human: set_text) › by: expected "builder", got "human"',
      'card, step 1 (human: set_text) › reply › file: expected "/a", got "/b"',
    ]);
  });

  test("says a step or a section missing, one too many, and fields in another order", () => {
    expect(changed(({ sections }) => sections[0]?.steps.pop())).toHaveLength(1);
    expect(changed(({ sections }) => sections.push({ name: "more", steps: [] }))).toEqual([
      'section 2: expected nothing, got "more"',
    ]);
    expect(
      changed(({ sections }) => {
        Object.assign(sections[0]?.steps[0] ?? {}, { reply: { ok: 1, file: "/a" } });
      }),
    ).toEqual(["card, step 1 (builder: set_text) › reply: the same fields in another order"]);
  });
});

describe("the tool inventory", () => {
  test("is the recorded one: a tool gone, added or served otherwise is a change to accept", async () => {
    const inventory = toolInventory();
    if (UPDATE) await Bun.write(INVENTORY, JSON.stringify(inventory));
    expect(inventory).toEqual((await Bun.file(INVENTORY).json()) as InventoryEntry[]);
  });

  const OPTIONAL = [
    "assets",
    "images",
    "renderer",
    "app",
    "fonts",
    "transactions",
    "files",
  ] as const;
  // `references` serves no tool: it changes how those of a remote host name a file.
  const all: Required<Omit<ToolServices, "references">> = {
    documents: singleDocument(memoryFixture().host),
    assets: createMemoryAssetStore().store,
    images: createMemoryAssetStore().store,
    renderer: fakeRenderer().renderer,
    app: fakeApp().app,
    fonts: createMemoryFontService(null),
    transactions: createTransactions(),
    files: fakeFiles().files,
  };
  test.each([
    ["no service but the documents", []],
    ...OPTIONAL.map((need) => [`${need} alone`, [need]] as const),
    ["what looks at images, without what adds them", ["images", "renderer"]],
    ["what adds images, which says those there are", ["assets", "renderer"]],
    ["every service", [...OPTIONAL]],
  ] as [string, (typeof OPTIONAL)[number][]][])(
    "says what is served with %s",
    async (_, services) => {
      const given = Object.fromEntries(services.map((name) => [name, all[name]]));
      const connection = await connect(all.documents, given);
      try {
        const { tools } = await connection.client.listTools();
        const served = new Set<ToolNeed>(["document", ...services]);
        // `assets` says which images there are, as `images` does.
        if (served.has("assets")) served.add("images");
        expect(tools.map(({ name }) => name)).toEqual(
          toolInventory()
            .filter(({ needs }) => needs.every((need) => served.has(need)))
            .map(({ name }) => name),
        );
      } finally {
        await connection.close();
      }
    },
  );
});
