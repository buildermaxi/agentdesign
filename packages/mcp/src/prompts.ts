import type { McpServer } from "@modelcontextprotocol/server";
import { buildGuide, type GuideTopic } from "./guide.ts";

/**
 * The MCP prompts (#176): topics of the guide the user picks by name in a client that shows
 * prompts, each with a line that says what to do with it. A client that shows none loses nothing:
 * the agent reads the same text with `get_guide`.
 */
export const PROMPTS: readonly {
  name: string;
  title: string;
  description: string;
  /** The request, in the user's voice, before the topic's text. */
  request: string;
  topic: GuideTopic;
}[] = [
  {
    name: "design-review",
    title: "Review a design",
    description:
      "Checks the selected artboards, or the ones the agent worked on, and fixes what it finds.",
    request:
      "Review my design in agentdesign: what I have selected (get_selection), or, when nothing is " +
      "selected, the artboards you worked on. Follow the guide below, fix what you find, then " +
      "tell me what you changed and what you left.",
    topic: "review",
  },
  {
    name: "port-a-screen",
    title: "Port a screen from another tool",
    description: "Rebuilds in agentdesign a screen exported as HTML or JSX by another tool.",
    request:
      "Port a screen from another tool into agentdesign: the HTML or JSX I give you, which you ask " +
      "me for if you do not have it. Call get_guide first if you have not yet, then follow the " +
      "guide below.",
    topic: "import",
  },
];

export function registerPrompts(server: McpServer): void {
  for (const { name, title, description, request, topic } of PROMPTS) {
    server.registerPrompt(name, { title, description }, () => ({
      description,
      messages: [
        { role: "user", content: { type: "text", text: `${request}\n\n${buildGuide(topic)}` } },
      ],
    }));
  }
}
