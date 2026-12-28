import type { AgentRun, ToolCall } from "./case.ts";
import type { AgentUnderTest } from "./world.ts";

/** What Claude Code reports besides. `dollars`: the list price of its tokens, whoever pays. */
export type ClaudeReport = AgentRun & {
  dollars: number;
  /** Whether it stopped by itself, and not at `maxDollars`. */
  finished: boolean;
  /** The models that answered. */
  models: string[];
  /** Its events as it printed them, one JSON value a line. */
  transcript: string;
};

/** The run says nothing about our texts: no access, a limit, no answer, a server it did not reach. */
export class RunError extends Error {
  /** What Claude Code printed all the same. */
  transcript = "";

  /** `dollars`: what it cost all the same. */
  constructor(
    message: string,
    readonly dollars = 0,
  ) {
    super(message);
  }
}

const SERVER_NAME = "agentdesign";
const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
const TIMEOUT_MS = 15 * 60_000;

/**
 * Claude Code with no window, as a user of ours has it, but for what is theirs: none of the settings,
 * memory and skills of this machine, no tool besides those of our MCP. It uses the sign-in or the API
 * key `claude` has here.
 */
export function claudeCode(options: {
  model: string;
  effort?: string;
  maxDollars: number;
}): AgentUnderTest<ClaudeReport> {
  return async ({ url, folder, prompt }) => {
    const { model, effort, maxDollars } = options;
    const servers = { mcpServers: { [SERVER_NAME]: { type: "http", url } } };
    const child = Bun.spawn(
      [
        "claude",
        "--print",
        "--output-format=stream-json",
        "--verbose",
        `--model=${model}`,
        ...(effort === undefined ? [] : [`--effort=${effort}`]),
        `--max-budget-usd=${maxDollars}`,
        `--mcp-config=${JSON.stringify(servers)}`,
        "--strict-mcp-config",
        "--setting-sources=",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--tools=",
        `--allowedTools=${TOOL_PREFIX.slice(0, -2)}`,
        "--permission-mode=dontAsk",
        "--",
        prompt,
      ],
      { cwd: folder, env: outsideASession(process.env), stdin: "ignore", stderr: "pipe" },
    );
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    const [transcript, errors] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    clearTimeout(timer);
    try {
      if (child.signalCode !== null) {
        // It did not say what it spent: at most this.
        throw new RunError(`Ended by ${child.signalCode}, or too long.`, maxDollars);
      }
      return readTranscript(transcript, model);
    } catch (error) {
      if (error instanceof RunError) {
        error.transcript = transcript;
        if (errors.trim() !== "") error.message += ` ${errors.trim()}`;
      }
      throw error;
    }
  };
}

/** The environment without what tells `claude` that another session of it started it. */
function outsideASession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN"]);
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => kept.has(name) || !/^CLAUDE(CODE$|_)/.test(name)),
  );
}

type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean };
type Event =
  | { type: "system"; subtype: string; mcp_servers?: { name: string; status: string }[] }
  | { type: "assistant"; message: { model: string; content: Block[] } }
  | { type: "user"; message: { content: Block[] | string } }
  | {
      type: "result";
      subtype: string;
      is_error: boolean;
      result?: string;
      total_cost_usd?: number;
    };

function parseEvent(line: string): Event {
  try {
    return JSON.parse(line) as Event;
  } catch {
    throw new RunError(`Claude Code printed: ${line}`);
  }
}

/** What the events of `claude --output-format stream-json` say. Throws a `RunError` when no judge can use them. */
export function readTranscript(transcript: string, model: string): ClaudeReport {
  const calls = new Map<string, ToolCall>();
  const models = new Set<string>();
  let connected = false;
  let answer = "";
  let end: Extract<Event, { type: "result" }> | undefined;
  for (const line of transcript.split("\n")) {
    if (line.trim() === "") continue;
    const event = parseEvent(line);
    if (event.type === "system" && event.subtype === "init") {
      connected = event.mcp_servers?.some(
        ({ name, status }) => name === SERVER_NAME && status === "connected",
      ) as boolean;
    } else if (event.type === "assistant") {
      // A notice of Claude Code itself, a limit say, may come as an answer of `<synthetic>`.
      if (event.message.model !== "<synthetic>") models.add(event.message.model);
      for (const block of event.message.content) {
        if (block.type === "text") answer = block.text;
        if (block.type !== "tool_use") continue;
        const tool = block.name.replace(TOOL_PREFIX, "");
        calls.set(block.id, { tool, input: block.input, failed: false });
      }
    } else if (event.type === "user" && typeof event.message.content !== "string") {
      for (const block of event.message.content) {
        if (block.type !== "tool_result") continue;
        const call = calls.get(block.tool_use_id);
        if (call !== undefined) call.failed = block.is_error === true;
      }
    } else if (event.type === "result") end = event;
  }
  if (end === undefined) throw new RunError("Claude Code ended without a result.");
  const dollars = end.total_cost_usd ?? 0;
  const outOfBudget = end.subtype === "error_max_budget_usd";
  if (end.is_error && !outOfBudget) throw new RunError(end.result ?? end.subtype, dollars);
  if (!connected) throw new RunError("Claude Code did not reach the server.", dollars);
  // An alias (`opus`) names no version to compare; a full ID does, less its `[1m]`.
  const id = model.replace(/\[.*\]$/, "");
  const other = [...models].find((one) => /\d/.test(id) && !one.startsWith(id));
  if (other !== undefined) throw new RunError(`${other} answered, not ${model}.`, dollars);
  return {
    calls: [...calls.values()],
    answer: end.result ?? answer,
    dollars,
    finished: !outOfBudget,
    models: [...models],
    transcript,
  };
}
