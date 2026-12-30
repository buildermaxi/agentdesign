import {
  type CommandName,
  createSyncClient,
  type Document,
  type NodeId,
  type SyncClient,
  SYNC_SOCKET_PATH,
} from "@opendesign/core";

const PATIENCE_MS = 20_000;

async function until(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`The scene stopped: ${what}.`);
    // oxlint-disable-next-line no-await-in-loop -- asked again until it is so
    await Bun.sleep(5);
  }
}

/** The person: the view of each design they opened, as the page of a browser has one, at `origin`. */
export function createPerson(origin: string) {
  const views = new Map<string, SyncClient>();
  let front: SyncClient | undefined;

  async function viewOf(path: string): Promise<SyncClient> {
    const known = views.get(path);
    if (known !== undefined) return known;
    const view = createSyncClient({
      transport: {
        open(events) {
          const socket = new WebSocket(origin.replace("http", "ws") + SYNC_SOCKET_PATH);
          socket.addEventListener("open", () => events.opened());
          socket.addEventListener("message", ({ data }) => events.received(String(data)));
          socket.addEventListener("close", () => events.closed());
          return { send: (text) => socket.send(text), close: () => socket.close() };
        },
        async get(resource) {
          const response = await fetch(origin + resource);
          return { status: response.status, body: await response.text() };
        },
      },
      timers: {
        setTimeout: (run, ms) => setTimeout(run, ms),
        clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      },
      document: { path },
      features: ["write", "presence"],
      focused: false,
    });
    views.set(path, view);
    await until(`no view of ${path}`, () => view.status.state === "live");
    return view;
  }

  return {
    /** Puts the design at `path` in front, with these nodes selected, and leaves the one that was. */
    async look(path: string, nodeIds: readonly NodeId[]): Promise<void> {
      const view = await viewOf(path);
      if (front !== view) front?.focus(false);
      front = view;
      view.select(nodeIds);
      view.focus(true);
    },
    async edit(name: CommandName, input: (document: Document) => unknown): Promise<void> {
      const document = front?.document;
      if (front === undefined || document === undefined || document === null) {
        throw new Error("The person looks at no design.");
      }
      const made = await front.execute(name, input(document));
      if (!made.ok) throw new Error(`The person's ${name} was refused: ${JSON.stringify(made)}`);
    },
    leave() {
      for (const view of views.values()) view.close();
    },
  };
}
