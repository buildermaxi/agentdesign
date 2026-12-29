// `bun run smoke`: builds the app and the smoke test's entry, then runs it in real Electron eight times
// (`smoke-plan.ts`): the main run, an app started again on the main run's font cache with the font server
// gone, one whose MCP port this process already holds, one that finds an agentdesign of another version
// there, one that joins the `agentdesign serve` it finds there, and three, one after the other, on a
// project of a server of another machine.
//
// During the main run, this process stands in for Google Fonts: its CSS API answers for the
// families of `SERVED`, every face asked for being the fixture `Redacted-Regular.ttf`, served from
// the same origin, after `CSS_DELAY_MS` (so a capture right after a write has to wait for the
// download). It is stopped before the second run, which is the "network off" of a restart.
//
// `--only=<group>,<group>` runs some of the main run's groups, or of the other runs, alone, and
// `--no-build` runs what is in `dist/` already: several may then run at once. `--shard=<name>` runs a part
// of it all, as CI does. What each run did is compared with `smoke-plan.ts`: one that left something out
// fails, and a failure leaves a report (`smoke-report.ts`).

import { existsSync, rmSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, DIST } from "./build.ts";
import { startProxy } from "./proxy.ts";
import { electronPath, runElectron } from "./electron.ts";
import { MAIN_GROUPS, OTHER_RUNS, type OtherRun, planOf, runsOf } from "./smoke-plan.ts";
import {
  conclude,
  failuresOf,
  readRunReport,
  reportPath,
  type Run,
  whyNotOffline,
} from "./smoke-report.ts";

const FONT = join(import.meta.dir, "../packages/server/tests/fixtures/fonts/Redacted-Regular.ttf");
/**
 * The families the stand-in serves: `Redacted` written by an agent, `Nunito` by an opened file,
 * `Karla` picked in the panel.
 */
const SERVED = new Set(["Redacted", "Nunito", "Karla"]);
const CSS_DELAY_MS = 1000;

const args = process.argv.slice(2);
const plan = planOf(args);
const whole = plan.main.length === MAIN_GROUPS.length;
const reportName = ["smoke", ...args.filter((arg) => /^--(only|shard)=/.test(arg))]
  .join("")
  .replaceAll(/[^\w-]+/g, "-")
  .replaceAll("--", "-");

// Before any run: with no Electron, none can start, and that is one failure, not one of each.
try {
  await electronPath();
} catch (error) {
  const failure = {
    scenario: "Electron",
    phase: "download",
    problem: error instanceof Error ? error.message : String(error),
    reproduce: "bun run install-electron",
  };
  process.exit(await conclude([failure], { path: reportPath(reportName) }));
}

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
/** Where each run of Electron writes what it did. */
const reportsDir = await mkdtemp(join(tmpdir(), "opendesign-smoke-reports-"));

/** Every run asked for, in order, filled in as each ends. */
const runs: Run[] = runsOf(plan).map(({ run, groups }) => ({
  run,
  groups,
  exitCode: null,
  report: null,
  seconds: 0,
}));

/** Runs Electron as the run `name` of the plan, and resolves with its exit code. */
async function electron(name: string, switches: readonly string[]): Promise<number> {
  const run = runs.find((one) => one.run === name);
  if (run === undefined) throw new Error(`No run of the smoke test is named ${name}.`);
  const report = join(reportsDir, `${name}.json`);
  const start = performance.now();
  run.exitCode = await runElectron("smoke.mjs", [...switches, `--report=${report}`]);
  run.seconds = (performance.now() - start) / 1000;
  run.report = await readRunReport(report);
  return run.exitCode;
}

/**
 * The app on a project of a server of another machine: it is left, found again, then left for this machine and found once more. It needs
 * the Chromium of `bun run install-browser`: an agent looks at its work there with no window.
 */
async function onRemote(): Promise<void> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "opendesign-smoke-remote-")));
  // `--origin=<https URL> --port=<port>`: through the proxy that leads there to this port, by hand.
  // One that asks who comes first also takes `--headers=<file>` and `--door=<cookie name>=<value>`.
  const given = args.filter((arg) => /^--(?:origin|port|headers|door)=/.test(arg));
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
      electron(`remote-${which}`, [`--remote=${which}`, ...place, `--folder=${folder}`]);
    // Each starts from what the one before left.
    void (
      (await run("first")) ||
      (await run("again")) ||
      (await run("last")) ||
      (await run("added"))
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

async function onMain(): Promise<void> {
  await electron("main", [
    `--fonts-dir=${fontsDir}`,
    `--font-server=${fontOrigin}`,
    ...(whole ? [] : [`--only=${plan.main.join(",")}`]),
  ]);
}

/** The app started again on the main run's font cache, the font server gone. */
async function onOffline(): Promise<void> {
  const why = whyNotOffline(runs);
  if (why !== undefined) throw new Error(why);
  await fontServer.stop(true);
  await electron("offline", [`--fonts-offline=${fontsDir}`, `--font-server=${fontOrigin}`]);
}

/** The app started, as the run `name`, while `server` holds its port. */
async function withPortHeldBy(name: string, server: Server, why: readonly string[]): Promise<void> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await electron(name, [`--port-taken=${portOf(server)}`, ...why]);
  } finally {
    server.close();
  }
}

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
const newerServer = () =>
  createHttpServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(newer));
  });

/** `agentdesign serve`, as somebody would start it before the app: it outlives the app that joins it. */
async function onJoined(): Promise<void> {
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
    await electron("joined", [`--joins=${port}`, `--folder=${folder}`]);
    if (serve.exitCode !== null) {
      throw new Error("agentdesign serve ended with the app that joined it.");
    }
  } finally {
    clearInterval(restarts);
    serve.kill();
    await serve.exited;
    await rm(folder, { recursive: true, force: true });
  }
}

/** Runs `body`, which starts the runs of `names`: what it throws is the failure of the first with none. */
async function attempt(names: readonly string[], body: () => Promise<void>): Promise<void> {
  try {
    await body();
  } catch (error) {
    console.error(error);
    const mine = runs.filter(({ run }) => names.includes(run));
    const run = mine.find(({ exitCode }) => exitCode === null) ?? mine.at(-1);
    if (run !== undefined) run.error = error instanceof Error ? (error.stack ?? "") : String(error);
  }
}

const OTHERS: Record<OtherRun, () => Promise<void>> = {
  offline: onOffline,
  "port-taken": () => withPortHeldBy("port-taken", createServer(), []),
  "other-version": () =>
    withPortHeldBy("other-version", newerServer(), ["--why=it is version 99.0.0"]),
  joined: onJoined,
  remote: onRemote,
};

try {
  if (plan.main.length > 0) await attempt(["main"], onMain);
  for (const name of plan.others) {
    // One after the other: each has the screen and the focus for itself.
    // oxlint-disable-next-line no-await-in-loop -- see above
    await attempt(
      OTHER_RUNS[name].map(({ run }) => run),
      OTHERS[name],
    );
  }
} finally {
  await fontServer.stop(true);
  await Promise.all(
    [fontsDir, reportsDir].map((path) => rm(path, { recursive: true, force: true })),
  );
}

console.log();
for (const { run, report, seconds } of runs) {
  const checks = report?.checks ?? [];
  const groups = new Set(checks.map(({ group }) => group)).size;
  console.log(`${run}: ${checks.length} checks in ${groups} groups, ${seconds.toFixed(1)} s`);
}
const tools = runs.find(({ report }) => report !== null)?.report?.versions ?? {};
process.exit(await conclude(failuresOf(runs), { path: reportPath(reportName), tools }));
