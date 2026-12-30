import type { Agent, ToolResult } from "@opendesign/mcp/testing";
import type { ToolCall } from "./case.ts";

type Output = Record<string, unknown>;
/** What `get_node` says of a node, in part. */
export type Described = { children: string[] };
export type Solver = {
  /** What the user said. */
  prompt: string;
  /** A call that has to succeed. The tool of a server other than `agentdesign` is `mcp__<server>__<tool>`. */
  call(tool: string, input?: Record<string, unknown>): Promise<Output>;
  /** A call that may fail: `undefined` then. */
  tries(tool: string, input?: Record<string, unknown>): Promise<Output | undefined>;
  /** The ID of the node named `name`, in the design in front or in `file`. */
  find(name: string, file?: string): Promise<string>;
};

export type Solve = (solver: Solver) => Promise<string>;
/** The good answer to each case, by its ID. */
export type Solutions = Readonly<Record<string, Solve>>;
/** Another answer to one. `says`: a part of what its check says of it, so that it fails for what it is. */
export type Attempt = { id: string; what: string; says?: string; solve: Solve };

/** Solves with `solution` through the MCP servers of `agents`, as an agent does, and reports the same of itself. */
export async function solveWith(
  agents: Readonly<Record<string, Agent>>,
  prompt: string,
  solution: Solve,
): Promise<{ calls: ToolCall[]; answer: string }> {
  const calls: ToolCall[] = [];
  async function made(
    tool: string,
    input: Record<string, unknown>,
  ): Promise<{ output?: Output; error?: string }> {
    const [, server = "agentdesign", name = tool] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
    const failure = (error: string) => {
      calls.push({ tool, input, failed: true, error });
      return { error };
    };
    let result: ToolResult;
    try {
      result = await agents[server]!.call(name, input);
    } catch (error) {
      // No answer, or one that is no tool's.
      return failure(String(error));
    }
    if (result.isError === true) {
      return failure(result.content.map(({ text = "" }) => text).join("\n"));
    }
    calls.push({ tool, input, failed: false });
    return { output: result.structuredContent ?? {} };
  }
  const call: Solver["call"] = async (tool, input = {}) => {
    const { output, error } = await made(tool, input);
    if (output === undefined) throw new Error(`${tool}: ${error}`);
    const { diagnostics = [] } = output as { diagnostics?: unknown[] };
    if (diagnostics.length > 0) throw new Error(`${tool}: ${JSON.stringify(diagnostics)}`);
    return output;
  };
  const tries: Solver["tries"] = async (tool, input = {}) => (await made(tool, input)).output;
  const find: Solver["find"] = async (name, file) => {
    const { matches } = (await call("find_nodes", {
      name,
      ...(file === undefined ? {} : { file }),
    })) as { matches: { id: string; name: string }[] };
    const match = matches.find((one) => one.name === name);
    if (match === undefined) throw new Error(`Nothing is named ${name}.`);
    return match.id;
  };
  return { answer: await solution({ prompt, call, tries, find }), calls };
}
