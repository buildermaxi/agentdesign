import type { ChannelPort } from "./app-channel.ts";

/** What Electron gives a utility process to talk to the one that started it. */
type ParentPort = {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): void;
};

/** The channel to the app, or `null` in a process the app did not start. */
export function parentPort(): ChannelPort | null {
  // Node's own types have none: this package never depends on Electron.
  const { parentPort: port } = process as unknown as { parentPort?: ParentPort };
  if (port === undefined) return null;
  return {
    postMessage: (message) => port.postMessage(message),
    onMessage: (listener) => port.on("message", ({ data }) => listener(data)),
  };
}
