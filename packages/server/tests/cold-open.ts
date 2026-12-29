// `bun run cold-open`: how long a design of a remote server takes to open in a browser that has nothing
// of it yet, and what travels: the page's files, compressed and not, then the design. The built server on
// Node, behind a proxy, in the Chromium of the screenshots, on one connection slowed the same way for all.
// Prints a table, and writes `cold-open-report.json`. By hand, as `perf`: its times are the machine's.
// What must hold on any machine is in `reconnect-cost.test.ts`.

import { serializeDocument } from "@opendesign/core";
import { perfDocument } from "@opendesign/core/testing";
import * as fs from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { buildServe, DIST } from "../../../scripts/build.ts";
import { startProxy } from "../../../scripts/proxy.ts";

const REPORT = join(import.meta.dir, "../../../cold-open-report.json");
const SIZES = [1_000, 5_000, 20_000];
const RUNS = 3;
/** A good connection to a server at home, 40 ms away. */
const NETWORK = { latency: 40, downloadThroughput: 20e6 / 8, uploadThroughput: 10e6 / 8 };
/** Nothing more came or was drawn for so long: the canvas is settled. */
const QUIET_MS = 500;
const DEADLINE_MS = 60_000;

type Opened = {
  /** What came of the page's own files, headers included, and of the design's text. */
  pageBytes: number;
  snapshotBytes: number;
  /** From the navigation: to the first node of the design on screen, and to the last change of it. */
  usableMs: number;
  settledMs: number;
};

/** In the page before its own script: notes when the canvas first has a node, and when it last changed. */
const WATCH = `(() => {
  const seen = (globalThis.coldOpen = { usable: 0, last: 0 });
  const look = (changes) => {
    if (!changes.some(({ target }) => target.closest?.(".od-canvas"))) return;
    if (document.querySelector(".od-canvas [data-od-id]") === null) return;
    // Painted: the frame after the one that has it.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      seen.last = performance.now();
      seen.usable ||= seen.last;
    }));
  };
  new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true });
})()`;

async function openOnce(
  browser: Browser,
  given: { address: string; cookie: string; compressed: boolean },
): Promise<Opened> {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    ...(given.compressed ? {} : { extraHTTPHeaders: { "accept-encoding": "identity" } }),
  });
  try {
    const [name = "", value = ""] = given.cookie.split("=");
    // As the server's `Set-Cookie` has it: `localhost` counts as secure.
    await context.addCookies([
      { name, value, domain: "localhost", path: "/", secure: true, httpOnly: true },
    ]);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, ...NETWORK });
    const addresses = new Map<string, string>();
    const bytes = { page: 0, snapshot: 0 };
    cdp.on("Network.responseReceived", ({ requestId, response }) => {
      addresses.set(requestId, new URL(response.url).pathname);
    });
    cdp.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
      const path = addresses.get(requestId) ?? "";
      if (path.endsWith("/snapshot")) bytes.snapshot += encodedDataLength;
      else if (!/\/(?:sync|auth)\//.test(path)) bytes.page += encodedDataLength;
    });
    await page.addInitScript(WATCH);
    await page.goto(given.address, { waitUntil: "commit" });
    // Asked again and again from here: the policy of the page lets no text run as code in it.
    let seen = { usable: 0, last: 0, now: 0 };
    const end = Date.now() + DEADLINE_MS;
    while (seen.usable === 0 || seen.now - seen.last < QUIET_MS) {
      if (Date.now() > end) throw new Error("The canvas did not settle.");
      // oxlint-disable-next-line no-await-in-loop -- it is a wait
      await Bun.sleep(50);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      seen = (await page.evaluate(`({ ...coldOpen, now: performance.now() })`)) as typeof seen;
    }
    if (bytes.snapshot === 0) throw new Error("The text of the design was not seen on its way.");
    return {
      pageBytes: bytes.page,
      snapshotBytes: bytes.snapshot,
      usableMs: seen.usable,
      settledMs: seen.last,
    };
  } finally {
    await context.close();
  }
}

const median = (values: readonly number[]) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/** Reading and checking the text of a design, as a view does before it draws it, in that Chromium. */
async function timeDecode(browser: Browser, texts: readonly string[]): Promise<number[]> {
  const core = join(import.meta.dir, "../../core/src/index.ts");
  const built = await Bun.build({ entrypoints: [core], target: "browser", format: "esm" });
  const code = Buffer.from((await built.outputs[0]?.text()) ?? "").toString("base64");
  const page = await browser.newPage();
  try {
    return (await page.evaluate(
      `(async (texts) => {
        const { openDocument } = await import("data:text/javascript;base64,${code}");
        return texts.map((text) => {
          const times = Array.from({ length: 5 }, () => {
            const start = performance.now();
            if (!openDocument(text).ok) throw new Error("This design cannot be read.");
            return performance.now() - start;
          });
          return times.sort((a, b) => a - b)[2];
        });
      })(${JSON.stringify(texts)})`,
    )) as number[];
  } finally {
    await page.close();
  }
}

async function access(data: string, ...args: string[]): Promise<string> {
  const command = Bun.spawn(["node", join(DIST, "access.mjs"), data, ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const said = await new Response(command.stdout).text();
  if ((await command.exited) !== 0) throw new Error(`access ${args[0]} failed.`);
  return said;
}

if (!(await buildServe())) process.exit(1);
/** What ends each thing that was started, the last first: whatever fails, nothing is left. */
const ends: (() => Promise<unknown>)[] = [];
try {
  const browser = await chromium.launch({ chromiumSandbox: true });
  ends.push(() => browser.close());
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-cold-")));
  ends.push(() => fs.rm(base, { recursive: true, force: true }));
  const [data, folder] = [join(base, "data"), join(base, "designs")];
  await fs.mkdir(folder);
  const texts = new Map(
    SIZES.map((nodes) => [
      nodes,
      serializeDocument(perfDocument({ nodes, artboards: nodes / 50, shape: "mixed", seed: 1 })),
    ]),
  );
  for (const [nodes, text] of texts) {
    // oxlint-disable-next-line no-await-in-loop -- three files
    await fs.writeFile(join(folder, `n${nodes}.opendesign`), text);
  }
  const project =
    /\(([0-9a-f]{16})\)/.exec(await access(data, "project", "add", "Shop", folder))?.[1] ?? "";
  await access(data, "person", "add", "Ann");
  await access(data, "grant", "Ann", "Shop", "write");
  const token = (await access(data, "token", "Ann")).split("\n")[0] ?? "";
  const proxy = await startProxy();
  ends.push(() => proxy.close());
  const args = ["--remote", data, "--url", proxy.url, "--port", "0"];
  const server = Bun.spawn(["node", join(DIST, "serve.mjs"), ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  ends.push(() => {
    server.kill("SIGTERM");
    return server.exited;
  });
  let line = "";
  for await (const chunk of server.stdout) {
    line += new TextDecoder().decode(chunk);
    if (line.includes("\n")) break;
  }
  proxy.to(Number(/ at http:\/\/127\.0\.0\.1:(\d+)\n$/.exec(line)?.[1]));
  const signed = await fetch(`${proxy.url}/auth/session`, {
    method: "POST",
    headers: { origin: proxy.url },
    body: JSON.stringify({ token }),
  });
  const cookie = signed.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const listed = await fetch(`${proxy.url}/projects/${project}/sync/files`, {
    headers: { cookie, origin: proxy.url },
  });
  const { projects } = (await listed.json()) as { projects: { name: string; path: string }[] };
  const rows: (Record<string, number | boolean> & { nodes: number })[] = [];
  const decodes = await timeDecode(browser, [...texts.values()]);
  for (const nodes of SIZES) {
    const path = projects.find(({ name }) => name === `n${nodes}`)?.path ?? "";
    const address = `${proxy.url}/projects/${project}#${encodeURIComponent(path)}`;
    const runs: Record<"true" | "false", Opened[]> = { true: [], false: [] };
    // In turn, so that what else the machine does weighs on both alike. The first is not kept: the
    // server opens the file then.
    // oxlint-disable-next-line no-await-in-loop -- one size at a time: they are timed
    await openOnce(browser, { address, cookie, compressed: true });
    for (let run = 0; run < RUNS; run++) {
      for (const compressed of [false, true]) {
        // oxlint-disable-next-line no-await-in-loop -- one at a time: they are timed
        const opened = await openOnce(browser, { address, cookie, compressed });
        runs[`${compressed}`].push(opened);
      }
    }
    for (const compressed of [false, true]) {
      const of = (field: keyof Opened) =>
        Math.round(median(runs[`${compressed}`].map((one) => one[field])));
      rows.push({
        nodes,
        compressed,
        pageBytes: of("pageBytes"),
        snapshotBytes: of("snapshotBytes"),
        usableMs: of("usableMs"),
        settledMs: of("settledMs"),
      });
    }
  }
  console.table(rows);
  const decodeMs = Object.fromEntries(SIZES.map((nodes, at) => [nodes, Math.round(decodes[at]!)]));
  console.log("Reading the text of the design (ms):", decodeMs);
  const report = { cpu: cpus()[0]?.model, network: NETWORK, runs: RUNS, decodeMs, rows };
  await fs.writeFile(REPORT, `${JSON.stringify(report, null, 2)}\n`);
} finally {
  // oxlint-disable-next-line no-await-in-loop -- one may need the next
  for (const end of ends.toReversed()) await end();
}
