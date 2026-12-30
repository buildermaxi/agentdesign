import type { Client } from "@modelcontextprotocol/client";
import { notRunningInstructions } from "../src/index.ts";
import { type ProfileName, PROFILES } from "../src/testing.ts";

/**
 * What a client receives from us before and beside a design (#40), in UTF-8 bytes, as it comes over the
 * protocol: the instructions, each tool, each prompt, each topic of the guide. What a model is then
 * given of it is the client's to decide, so these are bytes and not tokens.
 */

/** What a client got of one connection. */
export type ServedContext = {
  instructions: string;
  /** How many answers of `tools/list` it took. */
  pages: number;
  tools: { name: string; description?: string | undefined; inputSchema: unknown }[];
  /** `listed`: the entry of `prompts/list`; `got`: the answer of `prompts/get`. */
  prompts: { name: string; listed: unknown; got: unknown }[];
  /** By topic, `default` with none: the text, and the whole answer, which holds it twice. */
  guide: Record<string, { text: string; response: unknown }>;
};

/** Asks for all of it, as a client does. */
export async function readContext(client: Client): Promise<ServedContext> {
  const tools: ServedContext["tools"] = [];
  let pages = 0;
  let cursor: string | undefined;
  do {
    // Not `listTools`, which asks for every page itself and gives them as one.
    // oxlint-disable-next-line no-await-in-loop -- each page says where the next one is
    const page = await client.request({
      method: "tools/list",
      params: cursor === undefined ? {} : { cursor },
    });
    tools.push(...page.tools);
    pages++;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  const schema = tools.find(({ name }) => name === "get_guide")?.inputSchema;
  const topics = (schema as { properties: { topic: { enum: string[] } } }).properties.topic.enum;
  const { prompts } = await client.listPrompts();
  return {
    instructions: client.getInstructions() ?? "",
    pages,
    tools,
    prompts: await Promise.all(
      prompts.map(async (listed) => ({
        name: listed.name,
        listed,
        got: await client.getPrompt({ name: listed.name }),
      })),
    ),
    guide: Object.fromEntries(
      await Promise.all(
        [undefined, ...topics].map(async (topic) => {
          const args = topic === undefined ? {} : { topic };
          const { content, structuredContent } = await client.callTool({
            name: "get_guide",
            arguments: args,
          });
          const { guide: text } = structuredContent as { guide: string };
          return [topic ?? "default", { text, response: { content, structuredContent } }] as const;
        }),
      ),
    ),
  };
}

const bytes = (value: unknown) =>
  Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");

/** Bytes by what they are of: `tools/set_styles/style` is one parameter of one tool. */
export type ContextSizes = Record<string, number>;

/**
 * A tool counts as `{ name, description, inputSchema }`, what a model may be shown of it: its
 * annotations are for the client. Its description and each parameter are in it, and have a line each.
 */
export function sizesOf({ instructions, pages, tools, prompts, guide }: ServedContext) {
  const sizes: ContextSizes = { instructions: bytes(instructions), "tools: pages": pages };
  for (const { name, description = "", inputSchema } of tools) {
    sizes[`tools/${name}`] = bytes({ name, description, inputSchema });
    sizes[`tools/${name}/description`] = bytes(description);
    const { properties = {} } = inputSchema as { properties?: Record<string, unknown> };
    for (const [field, schema] of Object.entries(properties)) {
      sizes[`tools/${name}/${field}`] = bytes(schema);
    }
  }
  for (const { name, listed, got } of prompts) {
    sizes[`prompts/${name}`] = bytes(listed);
    sizes[`prompts/${name}/text`] = bytes(got);
  }
  for (const [topic, { text, response }] of Object.entries(guide)) {
    sizes[`guide/${topic}`] = bytes(text);
    sizes[`guide/${topic}/response`] = bytes(response);
  }
  return sizes;
}

/** The parts with a ceiling, each a sum or the largest of its kind. */
export type ContextTotals = {
  instructions: number;
  /** All tools, as one JSON array. */
  tools: number;
  defaultGuide: number;
  largestTopic: number;
};

export function totalsOf(sizes: ContextSizes): ContextTotals {
  const matching = (pattern: RegExp) =>
    Object.entries(sizes).flatMap(([path, size]) => (pattern.test(path) ? [size] : []));
  const tools = matching(/^tools\/[^/]+$/);
  return {
    instructions: sizes.instructions ?? 0,
    // Its brackets, and a comma after each but the last.
    tools: tools.reduce((total, size) => total + size + 1, 1),
    defaultGuide: sizes["guide/default"] ?? 0,
    largestTopic: Math.max(0, ...matching(/^guide\/(?!default)[^/]+$/)),
  };
}

const NAMES = Object.keys(PROFILES) as ProfileName[];
export type ContextByProfile = Record<ProfileName, ContextSizes>;

/** What the bridge says when it opened before anything answered, at the address of the app. */
const offlineSize = () => bytes(notRunningInstructions(new URL("http://127.0.0.1:7431/mcp")));

/**
 * The baseline as it is kept: a line for each thing measured, its bytes on each profile, `null` where it
 * is not served. No total is in it: two branches that change two tools then change two lines.
 */
export type ContextBaseline = {
  profiles: ProfileName[];
  /** The instructions of the bridge while nothing answers: no profile, and no tool. */
  offlineInstructions: number;
  bytes: Record<string, (number | null)[]>;
};

export function toBaseline(measured: ContextByProfile): ContextBaseline {
  const paths = new Set(NAMES.flatMap((name) => Object.keys(measured[name])));
  return {
    profiles: NAMES,
    offlineInstructions: offlineSize(),
    bytes: Object.fromEntries(
      [...paths].map((path) => [path, NAMES.map((name) => measured[name][path] ?? null)]),
    ),
  };
}

const sized = (size: number | null) => (size === null ? "not served" : String(size));

const signed = (difference: number) => `${difference < 0 ? "" : "+"}${difference}`;

/** What differs, a line each, the largest change first, then what became of each total. */
export function contextChanges(before: ContextBaseline, after: ContextBaseline): string[] {
  type Change = { path: string; from: number | null; to: number | null; profiles: string[] };
  const changes: Change[] = [];
  const add = (path: string, profile: string, from: number | null, to: number | null) => {
    if (from === to) return;
    const same = changes.find((one) => one.path === path && one.from === from && one.to === to);
    if (same === undefined) changes.push({ path, from, to, profiles: [profile] });
    else same.profiles.push(profile);
  };
  add("instructions", "offline", before.offlineInstructions, after.offlineInstructions);
  const at = (baseline: ContextBaseline, path: string, name: ProfileName) =>
    baseline.bytes[path]?.[baseline.profiles.indexOf(name)] ?? null;
  for (const path of new Set([...Object.keys(before.bytes), ...Object.keys(after.bytes)])) {
    for (const name of NAMES) add(path, name, at(before, path, name), at(after, path, name));
  }
  const delta = ({ from, to }: Pick<Change, "from" | "to">) => (to ?? 0) - (from ?? 0);
  const line = (change: Change) =>
    `${change.path}: ${sized(change.from)} → ${sized(change.to)} (${signed(delta(change))}) ` +
    `for ${change.profiles.join(", ")}`;
  const totals = NAMES.flatMap((name) => {
    const of = (baseline: ContextBaseline) =>
      totalsOf(
        Object.fromEntries(
          Object.keys(baseline.bytes).flatMap((path) => {
            const size = at(baseline, path, name);
            return size === null ? [] : [[path, size]];
          }),
        ),
      );
    const [was, is] = [of(before), of(after)];
    return (Object.keys(is) as (keyof ContextTotals)[])
      .filter((part) => was[part] !== is[part])
      .map((part) => `total ${part} of ${name}: ${was[part]} → ${is[part]}`);
  });
  return [
    ...changes.toSorted((a, b) => Math.abs(delta(b)) - Math.abs(delta(a))).map(line),
    ...totals,
  ];
}
