import type { Asked, ChannelPort, QuitOutcome, ToApp, ToServer } from "./app-channel.ts";
import {
  type AppHost,
  type AppHostTests,
  type Discarded,
  type NativeSide,
  startAppHost,
} from "./app-host.ts";
import { errorMessage } from "./atomic-write.ts";

export type AppProcessOptions = {
  /** Tests only. */
  tests?: AppHostTests;
  /** Tests only: the server started. */
  started?(host: AppHost): void;
  /** Its documents are all saved and closed: the process ends. */
  exit(): void;
};

/** The server's end of the channel (`app-channel.ts`): starts the server when it is told to. */
export function runAppProcess(port: ChannelPort, options: AppProcessOptions): void {
  const post = (message: ToApp) => port.postMessage(message);
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let lastId = 0;
  const ask =
    <K extends keyof Asked>(what: K) =>
    (input: Parameters<Asked[K]>[0]) =>
      new Promise((resolve, reject) => {
        waiting.set(++lastId, { resolve, reject });
        post({ type: "ask", id: lastId, what, input });
      }) as ReturnType<Asked[K]>;
  const native: NativeSide = {
    renderer: {
      capture: ask("capture"),
      measure: ask("measure"),
      accessibility: ask("accessibility"),
      print: ask("print"),
    },
    shrink: ask("shrink"),
    trash: ask("trash"),
    agentOpened: ask("agentOpened"),
    settle: ask("settle"),
    resume: (document) => post({ type: "resume", document }),
    closed: (document, message) => post({ type: "closed", document, message }),
    report: (message, path) => post({ type: "report", message, path }),
  };
  let host: AppHost | null = null;

  async function start({ settings }: ToServer & { type: "start" }): Promise<void> {
    try {
      host = await startAppHost(settings, native, options.tests);
      options.started?.(host);
      const { origin, agents, identity } = host;
      post({ type: "started", server: { origin, agents, environment: identity.environment } });
    } catch (error) {
      post({ type: "not-started", message: errorMessage(error) });
    }
  }

  async function ending(discard: readonly Discarded[]): Promise<QuitOutcome> {
    try {
      return (await host?.quit(discard)) ?? { ok: true };
    } catch (error) {
      return { ok: false, unsaved: [], message: errorMessage(error) };
    }
  }

  async function quit({ discard }: ToServer & { type: "quit" }): Promise<void> {
    const outcome = await ending(discard);
    post({ type: "quit-outcome", outcome });
    if (outcome.ok) options.exit();
  }

  port.onMessage((given) => {
    const message = given as ToServer;
    switch (message.type) {
      case "start":
        return void start(message);
      case "shown":
        return host?.shown(message.document);
      case "installed-fonts":
        return host?.installedFonts(message.result);
      case "quit":
        return void quit(message);
      case "answer":
      case "failure": {
        const { id } = message;
        const asker = waiting.get(id);
        waiting.delete(id);
        if (message.type === "answer") asker?.resolve(message.value);
        else asker?.reject(new Error(message.message));
      }
    }
  });
}
