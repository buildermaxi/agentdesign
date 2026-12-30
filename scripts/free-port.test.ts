import { afterEach, expect, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { freePort } from "./free-port.ts";

const open: Server[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((one) => new Promise((resolve) => one.close(resolve))));
});

/** Listens on `port` (`0`: one the system picks) and gives the port, or the code of the failure. */
function take(port: number): Promise<number | string | undefined> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => resolve(error.code));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      open.push(server);
      resolve((server.address() as { port: number }).port);
    });
  });
}

test("a port is the caller's to take, to leave and to take again", async () => {
  const port = await freePort();
  expect(await take(port)).toBe(port);
  expect(await take(port)).toBe("EADDRINUSE");
  await new Promise((resolve) => open.pop()?.close(resolve));
  expect(await take(port)).toBe(port);
});

test("the system gives it to no one else (#100)", async () => {
  const mine = await Promise.all(Array.from({ length: 20 }, freePort));
  const given = await Promise.all(Array.from({ length: 200 }, () => take(0)));
  // Not only by chance: what it gives is all on one side or the other of these.
  const [low, high] = [Math.min(...mine), Math.max(...mine)];
  expect(given.filter((port) => typeof port !== "number" || (port > low && port < high))).toEqual(
    [],
  );
});

test("no two callers have the same, in one process or in several", async () => {
  // One that takes the first pair it tries, always the same, so that all want the same port.
  const script = `
    Math.random = () => 0.5;
    const { freePort } = await import(${JSON.stringify(join(import.meta.dir, "free-port.ts"))});
    console.log(JSON.stringify([await freePort(), await freePort()]));
    await Bun.stdin.text();`;
  const callers = [1, 2, 3].map(() =>
    Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe" }),
  );
  const ports = await Promise.all(
    callers.map(async ({ stdout }) => {
      for await (const line of stdout) return JSON.parse(Buffer.from(line).toString()) as number[];
      return [];
    }),
  );
  for (const { stdin } of callers) void stdin.end();
  // It holds nothing open that keeps its process.
  expect(await Promise.all(callers.map(({ exited }) => exited))).toEqual([0, 0, 0]);
  expect(new Set(ports.flat()).size).toBe(6);
});
