import type { McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_MODE, MAX_WORK_NODES } from "@opendesign/core";
import { type CallCheck, checkOf } from "./checks.ts";
import { ID_ARGUMENTS, type OpenDocument } from "./documents.ts";
import type { HostWitness } from "./host.ts";
import { callerName, isReadTool, type VerifiedCaller } from "./tools.ts";

/** How a tool call went. `reason` is the `ToolError`'s; `null` for one refused before it ran. */
export type CallOutcome = { ok: true } | { ok: false; reason: string | null; message: string };

/**
 * What a call is about: the document it was routed to or whose transaction it names, or the path of
 * the file it opened or created. A path stays one: looking it up here would read the `path` of
 * other documents, which tells agents of them (`Tab.tellPath` in the app).
 */
export type CallSubject = OpenDocument | string;

/**
 * What a call was for, once it ended: the IDs its arguments name, as the client gave them (they may
 * name nothing), and what it checked.
 */
export type CallAbout = {
  commentId: string | null;
  transactionId: string | null;
  ids: readonly string[];
  check: CallCheck | null;
  /** It read the design, if it reached one, for the agent to know something of it. */
  reads: boolean;
};

/** What is told about one tool call, while it runs and once it ended. */
export type CallWatcher = {
  /** The call is about this. */
  reached(on: CallSubject): void;
  /** Told what it reads and changes there. */
  witness?: HostWitness;
  /** Once, when the call is answered. */
  ended(outcome: CallOutcome, about: CallAbout): void;
};

/**
 * Told of each tool call as it begins: the tool's name as the client gave it (it may be no tool)
 * and the caller's name, the one its writes are authored by. It must not throw.
 */
export type CallObserver = (call: { tool: string; agent: string }) => CallWatcher;

/** The watcher of the call of request `id`, while it runs. */
export type WatcherOf = (id: string | number) => CallWatcher | undefined;

/**
 * Tells `observer` of every tool call `server` gets: those the SDK refuses before any tool runs
 * (arguments the schema rejects, a tool that does not exist) too. Gives what the tools tell of the
 * document they were routed to.
 */
export function observeCalls(
  server: McpServer,
  observer: CallObserver,
  caller?: VerifiedCaller,
): WatcherOf {
  /** The calls running, by request ID. */
  const running = new Map<string | number, CallWatcher>();
  server.server.use("tools/call", (request, ctx, next) => {
    const agent = caller?.id ?? callerName(ctx.mcpReq.envelope);
    return watchCall(observer, agent, request.params, async (watcher) => {
      const { id } = ctx.mcpReq;
      running.set(id, watcher);
      try {
        return await next(request, ctx);
      } finally {
        running.delete(id);
      }
    });
  });
  return (id) => running.get(id);
}

/** Runs a call with `params`, as its client sent them, and tells `observer` of it. */
export async function watchCall<Result extends Record<string, unknown>>(
  observer: CallObserver,
  agent: string,
  params: Record<string, unknown> | undefined,
  run: (watcher: CallWatcher) => Promise<Result>,
): Promise<Result> {
  const { name: tool, arguments: args } = params ?? {};
  const watcher = observer({ tool: typeof tool === "string" ? tool : "", agent });
  try {
    const result = await run(watcher);
    watcher.ended(outcomeOf(result), {
      ...aboutOf(args, checkOf(tool, args, result)),
      reads: readsDesign(tool, result),
    });
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    watcher.ended({ ok: false, reason: null, message }, aboutOf(args));
    throw error;
  }
}

/** What a call with `args` was for. They are the client's own: it may have been refused for them. */
function aboutOf(args: unknown, check?: CallCheck): CallAbout {
  const given =
    typeof args === "object" && args !== null && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
  return {
    commentId: idOf(given.forComment ?? given.commentId),
    transactionId: idOf(given.transactionId),
    ids: idsAt(given).slice(0, MAX_WORK_NODES),
    check: check ?? null,
    reads: false,
  };
}

/** The list or the text some reading tools answer with: empty, it says nothing of the design. */
const FOUND: ReadonlyMap<unknown, string> = new Map([
  ["get_selection", "nodes"],
  ["find_nodes", "matches"],
  ["get_comments", "comments"],
  ["get_tokens", "tokens"],
  ["get_notes", "notes"],
]);

/** Whether `get_tokens` answered with more than the one mode a new design has. */
function hasOwnModes(answer: unknown): boolean {
  const modes = (answer as { modes?: unknown } | undefined)?.modes;
  return Array.isArray(modes) && modes.some((mode) => mode !== DEFAULT_MODE);
}

/** Whether a call of `tool` answered with something of a design: what counts as an agent's read of it (#32). */
export function readsDesign(tool: unknown, result: Record<string, unknown>): boolean {
  if (result.isError === true || !isReadTool(tool)) return false;
  if (tool === "get_tokens" && hasOwnModes(result.structuredContent)) return true;
  const field = FOUND.get(tool);
  if (field === undefined) return true;
  const found = (result.structuredContent as Record<string, unknown> | undefined)?.[field];
  return (Array.isArray(found) || typeof found === "string") && found.length > 0;
}

const idOf = (value: unknown) => (typeof value === "string" ? value : null);

/** As `idsIn`, no deeper than a list's entries: nothing checked how deep these arguments go. */
function idsAt(args: Record<string, unknown>, deeper = true): string[] {
  return Object.entries(args).flatMap(([name, value]) =>
    (Array.isArray(value) ? (value as unknown[]) : [value]).flatMap((each) => {
      if (typeof each === "string") return ID_ARGUMENTS.has(name) ? [each] : [];
      const nested = deeper && typeof each === "object" && each !== null && !Array.isArray(each);
      return nested ? idsAt(each as Record<string, unknown>, false) : [];
    }),
  );
}

/** What a call's result says: a tool's failure is `{ error }`, the SDK's is text alone. */
function outcomeOf(result: Record<string, unknown>): CallOutcome {
  if (result.isError !== true) return { ok: true };
  const error = (result.structuredContent as { error?: unknown } | undefined)?.error;
  if (typeof error === "object" && error !== null) {
    const { reason, message } = error as { reason?: unknown; message?: unknown };
    if (typeof reason === "string" && typeof message === "string") {
      return { ok: false, reason, message };
    }
  }
  const content = Array.isArray(result.content) ? (result.content as { text?: unknown }[]) : [];
  const texts = content.flatMap(({ text }) => (typeof text === "string" ? [text] : []));
  return { ok: false, reason: null, message: texts.join("\n") };
}
