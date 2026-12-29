import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { type Connection, FULL_CONNECTION } from "./connection.ts";
import { buildGuide, type GuideTopic } from "./guide.ts";

/** A prompt as one connection is served it. */
type Prompt = {
  name: string;
  title: string;
  description: string;
  /** The request, in the user's voice, before the topic's text. */
  request: string;
  topic: GuideTopic;
};

/**
 * The MCP prompts (#176): topics of the guide the user picks by name in a client that shows
 * prompts, each with a line that says what to do with it. A client that shows none loses nothing:
 * the agent reads the same text with `get_guide`. One that only makes sense with writes is not
 * served to a caller who may only read.
 */
export function promptsFor({ writes }: Connection): Prompt[] {
  if (!writes) {
    return [
      {
        name: "design-review",
        title: "Review a design",
        description: "Checks the selected artboards, or those you name, and reports what it finds.",
        request:
          "Review my design in agentdesign: what I have selected (get_selection), or the artboards " +
          "I name. Follow the guide below, change nothing, then tell me what you found and what " +
          "you suggest.",
        topic: "review",
      },
    ];
  }
  return [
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
}

/** Those of a client of the app. */
export const PROMPTS = promptsFor(FULL_CONNECTION);

export function registerPrompts(server: McpServer, connection: Connection): void {
  const served = promptsFor(connection);
  for (const { name, title, description, request, topic } of served) {
    server.registerPrompt(name, { title, description }, () => ({
      description,
      messages: [
        {
          role: "user",
          content: { type: "text", text: `${request}\n\n${buildGuide(topic, connection)}` },
        },
      ],
    }));
  }
  // One a client still lists from when it could write.
  server.server.use("prompts/get", (request, ctx, next) => {
    const name: unknown = request.params?.name;
    if (
      PROMPTS.some((prompt) => prompt.name === name) &&
      !served.some((each) => each.name === name)
    ) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `\`${String(name)}\` changes a design, and your access to this project is to read it. List the ` +
          "prompts again for those you have.",
      );
    }
    return next(request, ctx);
  });
}
