// The proxy in front of a remote server, for the tests: `packages/server/tests` and `smoke.ts`.

import { createServer, type IncomingMessage, request, type Server } from "node:http";
import { type AddressInfo, connect as connectSocket } from "node:net";

/**
 * What `tailscale serve`, Cloudflare and nginx do: every request comes from this machine, with the
 * `Host` as it was asked and headers that say where it is from. With a `door`, what Cloudflare
 * Access does besides: whoever has neither its headers nor its cookie is sent to sign in elsewhere.
 */
export async function startProxy(door?: {
  headers: Readonly<Record<string, string>>;
  cookie: string;
}): Promise<{
  url: string;
  to(port: number): void;
  /** Cuts the connections of the views, as a network does. */
  cut(): number;
  close(): Promise<void>;
}> {
  let target = 0;
  const added = {
    "x-forwarded-for": "203.0.113.9",
    "x-forwarded-proto": "https",
    ...(door === undefined ? {} : { "cf-ray": "8f0", "cf-connecting-ip": "203.0.113.9" }),
  };
  const links = new Set<{ destroy(): unknown }>();
  const passes = ({ headers }: IncomingMessage) =>
    door === undefined ||
    headers.cookie?.split("; ").includes(door.cookie) === true ||
    Object.entries(door.headers).every(([name, value]) => headers[name] === value);
  const server: Server = createServer((req, res) => {
    if (!passes(req)) {
      req.resume();
      res.writeHead(302, { location: "https://door.example/login" }).end();
      return;
    }
    const { method, url: path, headers } = req;
    const onward = request(
      { host: "127.0.0.1", port: target, method, path, headers: { ...headers, ...added } },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
        answer.on("error", () => res.destroy());
      },
    );
    onward.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    res.on("close", () => onward.destroy());
    req.pipe(onward);
  });
  server.on("upgrade", (req, socket, head) => {
    if (!passes(req)) {
      socket.end("HTTP/1.1 302 Found\r\nlocation: https://door.example/login\r\n\r\n");
      return;
    }
    links.add(socket);
    socket.on("close", () => links.delete(socket));
    const onward = connectSocket(target, "127.0.0.1", () => {
      const lines = Object.entries({ ...req.headers, ...added }).map(
        ([name, value]) => `${name}: ${String(value)}`,
      );
      onward.write(`GET ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      onward.write(head);
      onward.pipe(socket);
      socket.pipe(onward);
    });
    onward.on("error", () => socket.destroy());
    socket.on("error", () => onward.destroy());
    onward.on("close", () => socket.destroy());
    socket.on("close", () => onward.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    to: (port) => void (target = port),
    cut() {
      const { size } = links;
      for (const link of links) link.destroy();
      return size;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
