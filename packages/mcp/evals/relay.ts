import { readsDesign } from "@opendesign/mcp";
import { type ToolResult, toolInventory } from "@opendesign/mcp/testing";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Stage, WireCall } from "./case.ts";

/** One tool call of the agent, as it went over the network. */
export type WireRecord = WireCall & {
  /** The path of the server's address it was sent to: on a remote server, the project. */
  path: string;
  /** When its answer came, in ms on `performance.now`. */
  at: number;
  /** `null`: no answer reached the agent, or none that is a tool's. */
  result: ToolResult | null;
};

/** What the grader's requests carry: they are not the agent's, so none is recorded or held. */
export const GRADER_HEADERS = { "x-eval-grader": "1" } as const;

type Answer = { status: number; headers: IncomingMessage["headers"]; body: Buffer };

/**
 * What the agent reaches in place of the server: it passes everything on, records the tool calls with when
 * they were answered, and lets a scene act between a call and its answer. What Claude Code says it did is
 * read apart, from its transcript.
 */
export async function startRelay() {
  let target = { port: 0, keepsHost: false };
  let hook: Parameters<Stage["between"]>[0] | undefined;
  const calls: WireRecord[] = [];
  const faults: unknown[] = [];

  /** Sends `body` on, and gives the answer to `use` as it begins. */
  function onward(req: IncomingMessage, body: Buffer, use: (answer: IncomingMessage) => void) {
    const { "x-eval-grader": _own, ...headers } = req.headers;
    if (!target.keepsHost) headers.host = `127.0.0.1:${target.port}`;
    const sent = request(
      { host: "127.0.0.1", port: target.port, method: req.method, path: req.url, headers },
      use,
    );
    sent.end(body);
    return sent;
  }
  const ask = (req: IncomingMessage, body: Buffer) =>
    new Promise<Answer>((resolve, reject) => {
      onward(req, body, (answer) => {
        const { statusCode: status = 502, headers } = answer;
        read(answer).then((all) => resolve({ status, headers, body: all }), reject);
      }).on("error", reject);
    });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await read(req);
    const call = req.headers["x-eval-grader"] === undefined ? toolCallIn(body) : undefined;
    if (call === undefined) {
      const sent = onward(req, body, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
        answer.on("error", () => res.destroy());
      });
      sent.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
      res.on("close", () => sent.destroy());
      return;
    }
    let answer: Answer | undefined;
    const send = async () => {
      answer ??= await ask(req, body);
      return { failed: resultIn(answer.body)?.isError !== false };
    };
    const kept = hook === undefined || (await hook(call, send));
    if (kept) await send();
    const result = kept && answer !== undefined ? resultIn(answer.body) : null;
    calls.push({ ...call, path: req.url ?? "", at: performance.now(), result });
    // As a proxy whose server went away does: nothing says whether the call was made.
    if (!kept || answer === undefined) res.writeHead(502).end();
    else res.writeHead(answer.status, answer.headers).end(answer.body);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      faults.push(error);
      res.destroy();
    });
  });
  // As the product's: a connection the server closes as a request comes loses it.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    calls,
    /** What went wrong here or in a scene: the run is then not the agent's to answer for. */
    faults,
    /** `keepsHost`: for a server that knows its public address, and checks it. */
    to(port: number, { keepsHost }: { keepsHost: boolean }) {
      target = { port, keepsHost };
    },
    between(next: NonNullable<typeof hook>) {
      hook = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export type Relay = Awaited<ReturnType<typeof startRelay>>;

async function read(stream: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

function toolCallIn(body: Buffer): WireCall | undefined {
  const { method, params } = messageIn(body.toString()) ?? {};
  if (method !== "tools/call") return undefined;
  const { name, arguments: input } = params as { name: string; arguments?: WireCall["input"] };
  return { tool: name, input: input ?? {} };
}

type Message = { method?: string; params?: unknown; result?: ToolResult };
function messageIn(text: string): Message | undefined {
  try {
    return JSON.parse(text) as Message;
  } catch {
    return undefined;
  }
}

/** The tool's result in an answer, plain or as the one event of a stream that has it. */
function resultIn(body: Buffer): ToolResult | null {
  const text = body.toString();
  const plain = messageIn(text)?.result;
  if (plain !== undefined) return { ...plain, isError: plain.isError === true };
  for (const line of text.split("\n")) {
    const result = line.startsWith("data:") ? messageIn(line.slice(5))?.result : undefined;
    if (result !== undefined) return { ...result, isError: result.isError === true };
  }
  return null;
}

/** The tools about no design: to list files or to read the guide is no read of one. */
const OF_NO_DESIGN = new Set(
  toolInventory().flatMap(({ name, routing }) => (routing === "none" ? [name] : [])),
);

/** The place among `calls` of the first that read a design, or -1. */
export const firstReadIn = (calls: readonly WireRecord[]): number =>
  calls.findIndex(
    ({ tool, result }) =>
      result !== null &&
      !OF_NO_DESIGN.has(tool) &&
      // `get_document_info` with none in front.
      result.structuredContent?.document !== null &&
      readsDesign(tool, result as unknown as Record<string, unknown>),
  );
