// `bun run smoke`: builds the app and the smoke test's entry, then runs it in real Electron seven
// times: the main run, an app started again on the main run's font cache with the font server gone,
// one whose MCP port this process already holds, one that finds an agentdesign of another version
// there, one that joins the `agentdesign serve` it finds there, and two on a project of a server of
// another machine (`--only=remote`: these alone).
//
// During the main run, this process stands in for Google Fonts: its CSS API answers for the
// families of `SERVED`, every face asked for being the fixture `Redacted-Regular.ttf`, served from
// the same origin, after `CSS_DELAY_MS` (so a capture right after a write has to wait for the
// download). It is stopped before the second run, which is the "network off" of a restart.
//
// `--only=<group>,<group>` runs some of the main run's checks alone, and `--no-build` runs what is
// in `dist/` already: several may then run at once.

import { existsSync, rmSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, DIST } from "./build.ts";
import { startProxy } from "./proxy.ts";
import { runElectron } from "./electron.ts";

const FONT = join(import.meta.dir, "../packages/server/tests/fixtures/fonts/Redacted-Regular.ttf");
/**
 * The families the stand-in serves: `Redacted` written by an agent, `Nunito` by an opened file,
 * `Karla` picked in the panel.
 */
const SERVED = new Set(["Redacted", "Nunito", "Karla"]);
const CSS_DELAY_MS = 1000;

/** `--only=images,tools`: the main run alone, with these groups of checks (`smoke/main.ts`). */
const only = process.argv.slice(2).filter((arg) => arg.startsWith("--only="));

if (!process.argv.includes("--no-build") && !(await build({ smoke: true }))) process.exit(1);

const font = await readFile(FONT);
const fontServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url);
    // `?family=Name:ital,wght@0,400;1,700`, as the app asks (`searchParams` reads `+` as a space).
    const asked = /^([A-Za-z0-9 ]+):ital,wght@((?:[01],\d+;?)+)$/.exec(
      url.searchParams.get("family") ?? "",
    );
    const family = asked?.[1];
    if (url.pathname === "/css2" && family !== undefined && SERVED.has(family)) {
      await Bun.sleep(CSS_DELAY_MS);
      const faces = (asked?.[2] ?? "").split(";").map((tuple) => tuple.split(","));
      return new Response(
        faces
          .map(
            ([italic, weight]) =>
              `@font-face {\n  font-family: '${family}';\n  font-style: ` +
              `${italic === "1" ? "italic" : "normal"};\n  font-weight: ${weight};\n` +
              `  src: url(${url.origin}/files/redacted.ttf) format('truetype');\n}\n`,
          )
          .join(""),
        { headers: { "content-type": "text/css" } },
      );
    }
    // A page of another origin, a secure context (a loopback address) that may ask for permissions.
    if (url.pathname === "/page") {
      return new Response("<!doctype html><p>other</p>", {
        headers: { "content-type": "text/html" },
      });
    }
    if (url.pathname === "/files/redacted.ttf") {
      return new Response(font, { headers: { "content-type": "font/ttf" } });
    }
    return new Response("Not found", { status: 404 });
  },
});
const fontOrigin = `http://127.0.0.1:${fontServer.port}`;
const fontsDir = await mkdtemp(join(tmpdir(), "opendesign-smoke-fonts-"));

/**
 * The app on a project of a server of another machine: it is left, found again, then left for this machine and found once more. It needs
 * the Chromium of `bun run install-browser`: an agent looks at its work there with no window.
 */
async function onRemote(): Promise<number> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "opendesign-smoke-remote-")));
  // `--origin=<https URL> --port=<port>`: through the proxy that leads there to this port, by hand.
  // One that asks who comes first also takes `--headers=<file>` and `--door=<cookie name>=<value>`.
  const given = process.argv.slice(2).filter((arg) => /^--(?:origin|port|headers|door)=/.test(arg));
  // Else through one that asks who comes first, as Cloudflare Access: the page has its cookie, the
  // app the headers of `--join-headers`.
  const cookie = "CF_Authorization=let-in";
  const headers = { "cf-access-client-id": "an-id.access", "cf-access-client-secret": "a-secret" };
  const proxy = await startProxy({ headers, cookie });
  const port = await freePort();
  proxy.to(port);
  const file = join(folder, "headers");
  await writeFile(
    file,
    Object.entries(headers)
      .map((header) => header.join(": "))
      .join("\n"),
  );
  const door = [`--origin=${proxy.url}`, `--port=${port}`, `--door=${cookie}`, `--headers=${file}`];
  const place = given.length === 0 ? door : given;
  try {
    const run = (which: string) =>
      runElectron("smoke.mjs", [`--remote=${which}`, ...place, `--folder=${folder}`]);
    return (
      (await run("first")) || (await run("again")) || (await run("last")) || (await run("added"))
    );
  } finally {
    await proxy.close();
    await rm(folder, { recursive: true, force: true });
  }
}
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = portOf(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
const portOf = (server: Server): number => {
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("No port held.");
  return address.port;
};
if (only.includes("--only=remote")) process.exit(await onRemote());

let main: number;
let offline = 0;
try {
  main = await runElectron("smoke.mjs", [
    `--fonts-dir=${fontsDir}`,
    `--font-server=${fontOrigin}`,
    ...only,
  ]);
  if (only.length === 0) {
    await fontServer.stop(true);
    offline = await runElectron("smoke.mjs", [
      `--fonts-offline=${fontsDir}`,
      `--font-server=${fontOrigin}`,
    ]);
  }
} finally {
  await fontServer.stop(true);
  await rm(fontsDir, { recursive: true, force: true });
}

if (only.length > 0) process.exit(main);

/** The app started while `server` holds its port. */
async function withPortHeldBy(server: Server, why: readonly string[]): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const code = await runElectron("smoke.mjs", [`--port-taken=${portOf(server)}`, ...why]);
  server.close();
  return code;
}
const portTaken = await withPortHeldBy(createServer(), []);

// An agentdesign newer than this one: what it says of itself, with a protocol this one has not.
const newer = {
  name: "agentdesign",
  version: "99.0.0",
  protocols: [99],
  schema: 99,
  environment: "newer",
  kind: "folder",
  folder: "/",
};
const newerServer = createHttpServer((_request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(newer));
});
const otherVersion = await withPortHeldBy(newerServer, ["--why=it is version 99.0.0"]);

// `agentdesign serve`, as somebody would start it before the app: it outlives the app that joins it.
const folder = await realpath(await mkdtemp(join(tmpdir(), "opendesign-smoke-served-")));
const startServe = (port: string) =>
  Bun.spawn(
    [
      "node",
      join(DIST, "serve.mjs"),
      folder,
      "--port",
      port,
      "--assets",
      join(folder, "assets"),
      "--fonts",
      join(folder, "fonts"),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
let serve = startServe("0");
let joined = 1;
let restarts: ReturnType<typeof setInterval> | undefined;
try {
  let said = "";
  for await (const chunk of serve.stdout) {
    said += Buffer.from(chunk).toString("utf8");
    if (said.includes("\n")) break;
  }
  const port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(said)?.[1];
  if (port === undefined) throw new Error(`agentdesign serve did not start: ${said}`);
  // The check of a server that stops and is back asks for it by these files: it is not the app's.
  restarts = setInterval(() => {
    if (existsSync(join(folder, "stop"))) {
      rmSync(join(folder, "stop"));
      serve.kill();
    } else if (existsSync(join(folder, "start"))) {
      rmSync(join(folder, "start"));
      serve = startServe(port);
    }
  }, 50);
  joined = await runElectron("smoke.mjs", [`--joins=${port}`, `--folder=${folder}`]);
  if (serve.exitCode !== null) {
    console.error("agentdesign serve ended with the app that joined it.");
    joined = 1;
  }
} finally {
  clearInterval(restarts);
  serve.kill();
  await serve.exited;
  await rm(folder, { recursive: true, force: true });
}

const remote = await onRemote();

process.exit(
  [main, offline, portTaken, otherVersion, joined, remote].find((code) => code !== 0) ?? 0,
);
