import type { McpServer } from "@modelcontextprotocol/server";
import { type Connection, FULL_CONNECTION } from "../connection.ts";
import { GUIDE_TOPIC_NAMES, guideTopics } from "../guide.ts";
import { PROMPTS, promptsFor } from "../prompts.ts";
import { type ToolDefinition, TOOLS, type ToolServices } from "../tools.ts";
import { PROFILES, servedTools } from "./profiles.ts";

/**
 * The generated parts of `docs/mcp.md` (#20), each between two comments that name it. They are read
 * from the registry and the guide, so a tool or a topic changed without them fails a test.
 */

const profiles = Object.values(PROFILES);
const { remoteWriter, remoteReader } = PROFILES;

const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");
const table = (heads: readonly string[], rows: readonly (readonly string[])[]) =>
  [heads, heads.map(() => "---"), ...rows]
    .map((row) => `| ${row.map(cell).join(" | ")} |`)
    .join("\n");
const mark = (served: boolean) => (served ? "yes" : "–");

/** What `tool` is described as to `connection`. */
function descriptionFor(tool: ToolDefinition, connection: Connection): string {
  let description = "";
  const server = {
    registerTool: (_name: string, config: { description: string }) => {
      ({ description } = config);
    },
  };
  // Only described: nothing here is called.
  const services = connection.references ? { references: {} } : {};
  tool.register(server as unknown as McpServer, services as ToolServices, connection);
  return description;
}

/** The first sentence, which says what a tool does: the rest is for who calls it. */
const summary = (description: string) => /^.*?[^.]\.(?= |$)/s.exec(description)?.[0] ?? description;

/** The same for every connection that has the tool, each other wording after whose it is. */
function summaries(tool: ToolDefinition): string {
  const usual = summary(descriptionFor(tool, FULL_CONNECTION));
  const served = profiles.filter(({ connection }) => tool.servedTo(connection));
  const others = Map.groupBy(served, ({ connection }) => summary(descriptionFor(tool, connection)));
  others.delete(usual);
  return [
    usual,
    ...[...others].map(([text, whose]) => {
      const both = [remoteWriter, remoteReader].every((each) => whose.includes(each));
      return `**${both ? "Remote" : whose.map(({ title }) => title).join("; ")}:** ${text}`;
    }),
  ].join("<br>");
}

const renders = ({ needs }: ToolDefinition) => needs.includes("renderer");
const reads = ({ annotations }: ToolDefinition) => annotations.readOnlyHint;

function toolTables(): string {
  const groups: [title: string, holds: (tool: ToolDefinition) => boolean][] = [
    ["Read", (tool) => reads(tool) && !renders(tool)],
    ["Render and measure", renders],
    ["Write, and work with the user", (tool) => !reads(tool) && !renders(tool)],
  ];
  return groups
    .map(([title, holds]) => {
      const rows = TOOLS.filter(holds).map((tool) =>
        [`\`${tool.name}\``, summaries(tool)].concat(
          profiles.map(({ connection }) => mark(tool.servedTo(connection))),
        ),
      );
      return `### ${title}\n\n${table(["Tool", "Does", ...profiles.map((each) => each.title)], rows)}`;
    })
    .join("\n\n");
}

function profileTable(): string {
  const all = servedTools(FULL_CONNECTION);
  const lacks = ({ writes, services }: Connection) => {
    if (!writes) return "every tool that writes, or reads what only a writer makes";
    const served = servedTools({ ...FULL_CONNECTION, writes, services });
    const missing = all.filter((name) => !served.includes(name));
    return missing.length === 0 ? "nothing" : missing.map((name) => `\`${name}\``).join(", ");
  };
  return table(
    ["Connection", "Given by", "Tools", "Without", "A design is named by"],
    profiles.map(({ title, what, connection }) => [
      title,
      what,
      String(servedTools(connection).length),
      lacks(connection),
      connection.references ? "`opendesign://…`, never a path" : "its absolute path",
    ]),
  );
}

function topicTable(): string {
  const [writer, reader] = [remoteWriter, remoteReader].map((each) => guideTopics(each.connection));
  return table(
    ["Topic", "With the right to write", "To read only"],
    GUIDE_TOPIC_NAMES.map((name) => [
      `\`${name}\``,
      writer?.get(name) ?? "–",
      reader?.get(name) ?? "–",
    ]),
  );
}

function promptTable(): string {
  const reading = promptsFor(remoteReader.connection);
  return table(
    ["Prompt", "With the right to write", "To read only"],
    PROMPTS.map(({ name, description }) => [
      `\`${name}\``,
      description,
      reading.find((each) => each.name === name)?.description ?? "–",
    ]),
  );
}

/** Each generated part, by the name its comments give it. */
export const referenceParts = (): Record<string, string> => ({
  connections: profileTable(),
  tools: toolTables(),
  topics: topicTable(),
  prompts: promptTable(),
});

/** `page` with its generated parts written again. Throws when one has no place in it. */
export function withReference(page: string): string {
  let text = page;
  for (const [name, part] of Object.entries(referenceParts())) {
    const [start, end] = [`<!-- generated: ${name} -->`, `<!-- end: ${name} -->`];
    const [from, to] = [text.indexOf(start), text.indexOf(end)];
    if (from === -1 || to < from) throw new Error(`No place for the generated part \`${name}\`.`);
    text = `${text.slice(0, from + start.length)}\n${part}\n${text.slice(to)}`;
  }
  return text;
}
