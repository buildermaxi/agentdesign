// The port of a server that a test starts later, or again, for the tests and the scripts.

import { createServer, type Server } from "node:net";

/**
 * Where these ports are: below those the system gives to whoever asks for any, and to each connection
 * (from 32768 on Linux, 49152 on macOS). One of those is free only until the next program asks (#100).
 */
const FIRST = 20_000;
const END = 32_000;

/** Listens on `port`, or gives `null` when it is taken. Any other failure to listen is thrown. */
function listen(port: number): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRINUSE" ? resolve(null) : reject(error),
    );
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => resolve(server));
  });
}

/**
 * A port nothing listens on, which stays the caller's until its process ends: a server may take it late,
 * leave it and come back. The port before it is held meanwhile, and says so to the other processes that
 * ask here.
 */
export async function freePort(): Promise<number> {
  const pairs = (END - FIRST) / 2;
  const from = Math.floor(Math.random() * pairs);
  for (let n = 0; n < pairs; n++) {
    const mark = FIRST + ((from + n) % pairs) * 2;
    // oxlint-disable-next-line no-await-in-loop -- the next one only when this one is taken
    const held = await listen(mark);
    if (held === null) continue;
    // oxlint-disable-next-line no-await-in-loop -- as above
    const probe = await listen(mark + 1);
    if (probe !== null) {
      held.unref();
      // oxlint-disable-next-line no-await-in-loop -- as above
      await new Promise((resolve) => probe.close(resolve));
      return mark + 1;
    }
    // oxlint-disable-next-line no-await-in-loop -- as above
    await new Promise((resolve) => held.close(resolve));
  }
  throw new Error(`No port is free from ${FIRST} to ${END}.`);
}
