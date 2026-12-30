import type { AgentRun, ToolCall } from "./case.ts";
import type { AgentUnderTest } from "./world.ts";

/** What Claude Code reports besides. `dollars`: the list price of its tokens, whoever pays. */
export type ClaudeReport = AgentRun & {
  dollars: number;
  /** Whether it stopped by itself, and not at `maxDollars`. */
  finished: boolean;
  /** The plan is used up, or what comes now is billed beside it: no other run may start. */
  limited: boolean;
  /** The models that answered. */
  models: string[];
  /** Its events as it printed them, one JSON value a line. */
  transcript: string;
};

/**
 * Why a run says nothing about our texts. `access`: no sign-in, or a limit of the plan or the key, which
 * the next run would meet too. `infrastructure`: Claude Code or a server failed. `scene`: what the case is
 * about did not happen.
 */
export type NotJudged = "access" | "infrastructure" | "scene";

/** Claude Code did no work that can be judged. */
export class RunError extends Error {
  /** What Claude Code printed all the same. */
  transcript = "";

  /** `dollars`: what it cost all the same. `undefined`: it did not say. */
  constructor(
    message: string,
    public dollars?: number,
    /** Not `cause`, which is an `Error`'s own. */
    public why: NotJudged = "infrastructure",
  ) {
    super(message);
  }
}

/** The server whose tools go by their own name; those of another keep its name before them. */
const SERVER_NAME = "agentdesign";
const TOOL_PREFIX = `mcp__${SERVER_NAME}__`;
/** What Claude Code says of an access it does not have, in the text of its result: it has no code for it. */
const NO_ACCESS =
  /not logged in|\/login|api key|authenticat|unauthori[sz]ed|\b40[13]\b|\b429\b|rate.?limit|usage limit|session limit|weekly limit|limit reached|hit your limit|quota|credit|billing/i;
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
  return async ({ servers: given, folder, prompt }) => {
    const { model, effort, maxDollars } = options;
    const mcpServers = Object.fromEntries(
      Object.entries(given).map(([name, server]) => [
        name,
        { type: "command" in server ? "stdio" : "http", ...server },
      ]),
    );
    const child = Bun.spawn(
      [
        "claude",
        "--print",
        "--output-format=stream-json",
        "--verbose",
        `--model=${model}`,
        ...(effort === undefined ? [] : [`--effort=${effort}`]),
        `--max-budget-usd=${maxDollars}`,
        `--mcp-config=${JSON.stringify({ mcpServers })}`,
        "--strict-mcp-config",
        "--setting-sources=",
        "--disable-slash-commands",
        "--no-session-persistence",
        "--tools=",
        `--allowedTools=${Object.keys(given)
          .map((name) => `mcp__${name}`)
          .join(",")}`,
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
        throw new RunError(`Ended by ${child.signalCode}, or too long.`);
      }
      return readTranscript(transcript, model);
    } catch (error) {
      if (error instanceof RunError) {
        error.transcript = transcript;
        // Counted for the most it may be, and never for nothing.
        error.dollars ??= maxDollars;
        if (errors.trim() !== "") error.message += ` ${errors.trim()}`;
        if (NO_ACCESS.test(errors)) error.why = "access";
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
  | { type: "tool_result"; tool_use_id: string; is_error?: boolean; content?: unknown };
/** What Claude Code says of the plan it runs on. `isUsingOverage`: what comes now is billed beside it. */
type RateLimit = { status?: string; isUsingOverage?: boolean };
type Event =
  | { type: "rate_limit_event"; rate_limit_info?: RateLimit }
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
    const why = NO_ACCESS.test(line) ? "access" : "infrastructure";
    throw new RunError(`Claude Code printed: ${line}`, undefined, why);
  }
}

/** The text of a tool's result, which is one, or blocks of which some are. */
const textIn = (content: unknown): string =>
  Array.isArray(content)
    ? (content as { text?: string }[]).map(({ text = "" }) => text).join("\n")
    : String(content ?? "");

/** What the events of `claude --output-format stream-json` say. Throws a `RunError` when no judge can use them. */
export function readTranscript(transcript: string, model: string): ClaudeReport {
  const calls = new Map<string, ToolCall>();
  const models = new Set<string>();
  let connected = false;
  let limited = false;
  let answer = "";
  let end: Extract<Event, { type: "result" }> | undefined;
  for (const line of transcript.split("\n")) {
    if (line.trim() === "") continue;
    const event = parseEvent(line);
    if (event.type === "system" && event.subtype === "init") {
      const servers = event.mcp_servers ?? [];
      connected =
        servers.some(({ name }) => name === SERVER_NAME) &&
        servers.every(({ status }) => status === "connected");
    } else if (event.type === "rate_limit_event") {
      const { status, isUsingOverage } = event.rate_limit_info ?? {};
      limited ||= status === "rejected" || isUsingOverage === true;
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
        if (call === undefined || block.is_error !== true) continue;
        call.failed = true;
        call.error = textIn(block.content);
      }
    } else if (event.type === "result") end = event;
  }
  const why = limited ? "access" : "infrastructure";
  if (end === undefined) throw new RunError("Claude Code ended without a result.", undefined, why);
  const dollars = end.total_cost_usd;
  const outOfBudget = end.subtype === "error_max_budget_usd";
  if (end.is_error && !outOfBudget) {
    const said = end.result ?? end.subtype;
    throw new RunError(said, dollars, NO_ACCESS.test(said) ? "access" : why);
  }
  if (!connected) throw new RunError("Claude Code did not reach the server.", dollars, why);
  // An alias (`opus`) names no version to compare; a full ID does, less its `[1m]`.
  if (dollars === undefined) throw new RunError("Claude Code did not say what it spent.");
  const id = model.replace(/\[.*\]$/, "");
  const other = [...models].find((one) => /\d/.test(id) && !one.startsWith(id));
  if (other !== undefined) throw new RunError(`${other} answered, not ${model}.`, dollars);
  return {
    calls: [...calls.values()],
    answer: end.result ?? answer,
    dollars,
    finished: !outOfBudget,
    limited,
    models: [...models],
    transcript,
  };
}
