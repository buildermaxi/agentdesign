// The proxy in front of a remote server, for the tests: `packages/server/tests` and `smoke.ts`.

import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request,
  type Server,
} from "node:http";
import { type AddressInfo, connect as connectSocket } from "node:net";

/** What each supported route adds to a request: where it is from, and for a tailnet, whose device it is. */
const ROUTES = {
  tailscale: {
    "x-forwarded-for": "100.64.0.9",
    "x-forwarded-proto": "https",
    "tailscale-user-login": "someone@example.com",
    "tailscale-user-name": "Someone",
  },
  cloudflare: {
    "x-forwarded-for": "203.0.113.9",
    "x-forwarded-proto": "https",
    "cf-connecting-ip": "203.0.113.9",
    "cf-ray": "8f0",
  },
};

/**
 * What Tailscale Serve and Cloudflare Tunnel do: every request comes from this machine, with the
 * `Host` as it was asked and headers of the route. None of them gives a right.
 */
export async function startProxy(route: keyof typeof ROUTES = "tailscale"): Promise<{
  url: string;
  to(port: number): void;
  /** Cuts the connections of the views, as a network does. */
  cut(): number;
  /**
   * Puts another sign-in page in front, as if someone added one: who has not its `cookie` is sent
   * elsewhere. `null` takes it away.
   */
  guard(cookie: string | null): void;
  /** What was sent to that page: the headers of each request. */
  readonly guardSaw: readonly IncomingHttpHeaders[];
  close(): Promise<void>;
}> {
  let target = 0;
  let door: string | null = null;
  const guardSaw: IncomingHttpHeaders[] = [];
  const added = ROUTES[route];
  const links = new Set<{ destroy(): unknown }>();
  const passes = ({ headers }: IncomingMessage) => {
    if (door === null || headers.cookie?.split("; ").includes(door) === true) return true;
    guardSaw.push(headers);
    return false;
  };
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
    guard: (cookie) => void (door = cookie),
    guardSaw,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
