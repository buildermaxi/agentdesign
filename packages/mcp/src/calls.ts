import type { McpServer } from "@modelcontextprotocol/server";
import type { OpenDocument } from "./documents.ts";
import { callerName, type VerifiedCaller } from "./tools.ts";

/** How a tool call went. `reason` is the `ToolError`'s; `null` for one refused before it ran. */
export type CallOutcome = { ok: true } | { ok: false; reason: string | null; message: string };

/**
 * What a call is about: the document it was routed to or whose transaction it names, or the path of
 * the file it opened or created. A path stays one: looking it up here would read the `path` of
 * other documents, which tells agents of them (`Tab.tellPath` in the app).
 */
export type CallSubject = OpenDocument | string;

/** What is told about one tool call, while it runs and once it ended. */
export type CallWatcher = {
  /** The call is about this. */
  reached(on: CallSubject): void;
  /** Once, when the call is answered. */
  ended(outcome: CallOutcome): void;
};

/**
 * Told of each tool call as it begins: the tool's name as the client gave it (it may be no tool)
 * and the caller's name, the one its writes are authored by. It must not throw.
 */
export type CallObserver = (call: { tool: string; agent: string }) => CallWatcher;

/** Tells what the call of request `id` is about. */
export type DocumentReached = (id: string | number, on: CallSubject) => void;

/**
 * Tells `observer` of every tool call `server` gets: those the SDK refuses before any tool runs
 * (arguments the schema rejects, a tool that does not exist) too. Gives what the tools call with
 * the document they were routed to.
 */
export function observeCalls(
  server: McpServer,
  observer: CallObserver,
  caller?: VerifiedCaller,
): DocumentReached {
  /** The calls running, by request ID. */
  const running = new Map<string | number, CallWatcher>();
  server.server.use("tools/call", async (request, ctx, next) => {
    const tool: unknown = request.params?.name;
    const watcher = observer({
      tool: typeof tool === "string" ? tool : "",
      agent: caller?.id ?? callerName(ctx.mcpReq.envelope),
    });
    const { id } = ctx.mcpReq;
    running.set(id, watcher);
    try {
      const result = await next(request, ctx);
      watcher.ended(outcomeOf(result));
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      watcher.ended({ ok: false, reason: null, message });
      throw error;
    } finally {
      running.delete(id);
    }
  });
  return (id, on) => running.get(id)?.reached(on);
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
