// What each kind of client is given to read (#40), in bytes, against the baseline that was accepted:
// `fixtures/context-baseline.json`. A text that changed on purpose is measured again with
// `UPDATE_CONTEXT=1 bun test packages/mcp/tests/context.test.ts && bun run fmt`: `docs/server.md`.

import { beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { type ProfileName, PROFILES } from "../src/testing.ts";
import {
  type ContextBaseline,
  type ContextByProfile,
  contextChanges,
  type ContextTotals,
  readContext,
  type ServedContext,
  sizesOf,
  toBaseline,
  totalsOf,
} from "./context.ts";
import { connectProfile } from "./helpers.ts";

const PATH = join(import.meta.dir, "fixtures/context-baseline.json");
const NAMES = Object.keys(PROFILES) as ProfileName[];

let served: Record<ProfileName, ServedContext>;
let measured: ContextByProfile;
let baseline: ContextBaseline;
const sizesOfAll = (contexts: typeof served) =>
  Object.fromEntries(
    NAMES.map((name) => [name, sizesOf(contexts[name])]),
  ) as unknown as ContextByProfile;

beforeAll(async () => {
  served = Object.fromEntries(
    await Promise.all(
      NAMES.map(async (name) => {
        const { client, close } = await connectProfile(name);
        try {
          return [name, await readContext(client)] as const;
        } finally {
          await close();
        }
      }),
    ),
  ) as typeof served;
  measured = sizesOfAll(served);
  if (process.env.UPDATE_CONTEXT === "1") {
    await Bun.write(PATH, `${JSON.stringify(toBaseline(measured), null, 2)}\n`);
  }
  baseline = (await Bun.file(PATH).json()) as ContextBaseline;
});

/**
 * The most each may be. From what they are (2026-12-30): the largest of each kind, and room for one more
 * of its parts, which is a sentence for the instructions, a tool as long as `insert_html`, a step of the
 * guide. `TEXT_BUDGET` bounds the words of the tools; this one their schemas too. A reader is told of
 * reading alone, so it has its own. Raise one only in a PR that says what the new text is worth.
 */
const WRITER: ContextTotals = {
  instructions: 3_300,
  tools: 55_600,
  defaultGuide: 34_500,
  largestTopic: 19_800,
};
const READER: ContextTotals = {
  instructions: 1_850,
  tools: 20_500,
  defaultGuide: 6_500,
  largestTopic: 6_500,
};
const ceilingOf = (name: ProfileName) => (PROFILES[name].connection.writes ? WRITER : READER);
const PARTS = Object.keys(WRITER) as (keyof ContextTotals)[];
const over = (name: ProfileName, totals: ContextTotals) =>
  PARTS.filter((part) => totals[part] > ceilingOf(name)[part]);

/** `served` with a change made to one connection's. */
function changed(name: ProfileName, change: (context: ServedContext) => void): ContextByProfile {
  const copy = structuredClone(served);
  change(copy[name]);
  return sizesOfAll(copy);
}
/** Against what is served now, so that a text not accepted yet fails the first test alone. */
const changesOf = (name: ProfileName, change: (context: ServedContext) => void) =>
  contextChanges(toBaseline(measured), toBaseline(changed(name, change)));

test("what each client is given is what was accepted, thing by thing", () => {
  // Each line is a change: accept them with the command above, and say in the PR what they are worth.
  expect(contextChanges(baseline, toBaseline(measured))).toEqual([]);
  expect(baseline).toEqual(toBaseline(measured));
});

test.each(NAMES)("`%s` stays under its ceilings", (name) => {
  expect(over(name, totalsOf(measured[name]))).toEqual([]);
});

const toolIn = (context: ServedContext, name: string) =>
  context.tools.find((one) => one.name === name)!;
/** What is served to `name`, each thing with a ceiling grown to `more` bytes past it. */
const grown = (name: ProfileName, more: number) =>
  changed(name, (context) => {
    const [ceiling, now] = [ceilingOf(name), totalsOf(measured[name])];
    const to = (part: keyof ContextTotals) => "x".repeat(ceiling[part] - now[part] + more);
    context.instructions += to("instructions");
    toolIn(context, "screenshot").description += to("tools");
    context.guide.default!.text += to("defaultGuide");
    const topic = context.guide.workflow!;
    topic.text += "x".repeat(ceiling.largestTopic - Buffer.byteLength(topic.text) + more);
  });

describe("an increase is caught, by its name", () => {
  test("in a description, counted in bytes and not in characters", () => {
    const { app } = measured;
    const [was, all] = [app["tools/set_text/description"]!, app["tools/set_text"]!];
    expect(
      changesOf("app", (context) => {
        toolIn(context, "set_text").description += "é";
      }),
    ).toEqual([
      `tools/set_text: ${all} → ${all + 2} (+2) for app`,
      `tools/set_text/description: ${was} → ${was + 2} (+2) for app`,
      `total tools of app: ${totalsOf(app).tools} → ${totalsOf(app).tools + 2}`,
    ]);
  });

  test("in one parameter, however deep it is", () => {
    const lines = changesOf("folder", (context) => {
      const { properties } = toolIn(context, "set_text").inputSchema as {
        properties: { updates: { items: { properties: { text: Record<string, unknown> } } } };
      };
      properties.updates.items.properties.text.examples = ["More"];
    });
    expect(lines.map((line) => line.split(":")[0])).toEqual([
      "tools/set_text",
      "tools/set_text/updates",
      "total tools of folder",
    ]);
  });

  test("in a tool that is new, a page of the list, a prompt, a topic and the instructions", () => {
    const lines = changesOf("remoteReader", (context) => {
      context.tools.push({ name: "new_tool", description: "New.", inputSchema: {} });
      context.pages++;
      context.prompts[0]!.got = { messages: [] };
      context.guide.lint!.text += " More.";
      context.instructions += " More.";
    });
    const tool = { name: "new_tool", description: "New.", inputSchema: {} };
    const size = JSON.stringify(tool).length;
    for (const start of [
      `tools/new_tool: not served → ${size} (+${size}) for remoteReader`,
      "tools: pages: 1 → 2 (+1) for remoteReader",
      "prompts/design-review/text: ",
      "guide/lint: ",
      "instructions: ",
    ]) {
      expect(lines.filter((line) => line.startsWith(start))).toHaveLength(1);
    }
  });

  test("in several connections at once, as one line for those that were alike", () => {
    const copy = structuredClone(served);
    for (const name of NAMES) copy[name].guide.code!.text += "!";
    const lines = contextChanges(toBaseline(measured), toBaseline(sizesOfAll(copy)));
    expect(lines).toEqual([
      expect.stringMatching(/^guide\/code: .* \(\+1\) for app, folder, remoteWriter$/),
      expect.stringMatching(/^guide\/code: .* \(\+1\) for remoteReader$/),
    ]);
  });

  test("past a ceiling, even once the baseline has it", () => {
    for (const name of NAMES) {
      expect(over(name, totalsOf(grown(name, 0)[name]))).toEqual([]);
      expect(over(name, totalsOf(grown(name, 1)[name]))).toEqual(PARTS);
    }
  });
});

test("every page of the list is asked for, and counted", async () => {
  const { client, close } = await connectProfile("remoteReader");
  try {
    const all = served.remoteReader.tools;
    const asked: unknown[] = [];
    const paged = new Proxy(client, {
      get(target, key) {
        if (key !== "request") return Reflect.get(target, key).bind?.(target);
        return async ({ params }: { params: { cursor?: string } }) => {
          asked.push(params);
          return params.cursor === undefined
            ? { tools: all.slice(0, 5), nextCursor: "5" }
            : { tools: all.slice(5) };
        };
      },
    });
    const context = await readContext(paged);
    expect(asked).toEqual([{}, { cursor: "5" }]);
    expect(context.pages).toBe(2);
    expect(context.tools).toEqual(all);
  } finally {
    await close();
  }
});

test("the total of the tools is that of the list as one JSON array", () => {
  for (const name of NAMES) {
    const shown = served[name].tools.map(({ name: tool, description, inputSchema }) => ({
      name: tool,
      description,
      inputSchema,
    }));
    expect(totalsOf(measured[name]).tools).toBe(Buffer.byteLength(JSON.stringify(shown)));
  }
});
