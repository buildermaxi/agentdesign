// Builds the app into `dist/`: the main process (Node), the server it starts (`app-server.mjs`,
// Node), the preload (one CommonJS file), the renderer (browser), the stdio bridge (`mcp.mjs`,
// Node), the server with no window (`serve.mjs`, Node) and what says who may reach a remote one
// (`access.mjs`, Node). `--smoke` also builds the smoke test's Electron entry, `--perf` the perf
// measurements' (`bun run perf`), `--latency` the page of a far host and the entry that drives it
// (`bun run latency`). `bun run dev:fixture` builds its own in a folder of its own (`fixture.ts`).
// `--serve` builds what a machine with no app needs, and nothing else.
// All that is built at once says the same version (`BUILD_VERSION`): the commit, unless it is a release.

import { cp, rm } from "node:fs/promises";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
export const DIST = join(root, "dist");
const desktop = join(root, "packages/desktop");
const ui = join(root, "packages/ui");
const mcp = join(root, "packages/mcp");
const server = join(root, "packages/server");

type Bundle = {
  entry: string;
  outdir: string;
  name: string;
  target: "node" | "browser";
  format: "esm" | "cjs";
};

/** `agentdesign serve`: one file that runs on Node, apart from the app, `playwright-core` included. */
const SERVE: Bundle = {
  entry: join(server, "src/main.ts"),
  outdir: DIST,
  name: "serve.mjs",
  target: "node",
  format: "esm",
};
/** `agentdesign access`, which says who may reach a remote one. */
const ACCESS: Bundle = { ...SERVE, entry: join(server, "src/access-main.ts"), name: "access.mjs" };

/** `agentdesign up` and the rest of an installed server's command (`scripts/release.ts`). */
const CLI: Bundle = { ...SERVE, entry: join(server, "src/cli-main.ts"), name: "cli.mjs" };

/** `agentdesign mcp`, which an agent launches: one file that runs on Node, apart from the app. */
const BRIDGE: Bundle = { ...SERVE, entry: join(mcp, "src/stdio-main.ts"), name: "mcp.mjs" };

/** The renderer: the app's window, and the page `agentdesign serve` gives a browser. */
const RENDERER: Bundle = {
  entry: join(ui, "src/main.ts"),
  outdir: join(DIST, "renderer"),
  name: "renderer.js",
  target: "browser",
  format: "esm",
};

const BUNDLES: Bundle[] = [
  {
    entry: join(desktop, "src/main.ts"),
    outdir: DIST,
    name: "main.mjs",
    target: "node",
    format: "esm",
  },
  // The server of the app's documents: Electron runs it on Node, in a process of its own.
  {
    entry: join(server, "src/app-main.ts"),
    outdir: DIST,
    name: "app-server.mjs",
    target: "node",
    format: "esm",
  },
  // A sandboxed preload cannot load other files and cannot be an ES module.
  {
    entry: join(desktop, "src/preload.ts"),
    outdir: DIST,
    name: "preload.cjs",
    target: "node",
    format: "cjs",
  },
  RENDERER,
  BRIDGE,
  SERVE,
  ACCESS,
];
const SMOKE: Bundle = {
  entry: join(desktop, "tests/smoke/main.ts"),
  outdir: DIST,
  name: "smoke.mjs",
  target: "node",
  format: "esm",
};
/** The app's server as the tests start it: they look inside it (`tests/driver.ts`). */
const DRIVEN_SERVER: Bundle = {
  ...SMOKE,
  entry: join(desktop, "tests/driven-server.ts"),
  name: "driven-server.mjs",
};

/** The entry that runs the rendering tools on both engines (#264), `playwright-core` included. */
const PARITY: Bundle = {
  entry: join(desktop, "tests/parity/main.ts"),
  outdir: DIST,
  name: "parity.mjs",
  target: "node",
  format: "esm",
};

const PERF: Bundle = {
  entry: join(desktop, "tests/perf/main.ts"),
  outdir: DIST,
  name: "perf.mjs",
  target: "node",
  format: "esm",
};

/** The app of `bun run dev:fixture`. */
const FIXTURE: Bundle = {
  ...SMOKE,
  entry: join(desktop, "tests/fixture/main.ts"),
  name: "fixture.mjs",
};

/** The page of a far host (#267), under the names `index.html` loads, and its entry. */
const LATENCY: Bundle[] = [
  {
    entry: join(ui, "tests/latency/page.ts"),
    outdir: join(DIST, "latency"),
    name: "renderer.js",
    target: "browser",
    format: "esm",
  },
  {
    entry: join(desktop, "tests/latency/main.ts"),
    outdir: DIST,
    name: "latency.mjs",
    target: "node",
    format: "esm",
  },
];

export async function build(options: {
  smoke: boolean;
  perf?: boolean;
  latency?: boolean;
  fixture?: boolean;
  /** Of a release. */
  version?: string;
  /** The folder it goes in, emptied first: `dist/` unless given. */
  into?: string;
}): Promise<boolean> {
  const { into = DIST } = options;
  await rm(into, { recursive: true, force: true });
  const bundles = [
    ...BUNDLES,
    ...(options.smoke ? [SMOKE] : []),
    ...(options.smoke || options.perf === true ? [DRIVEN_SERVER] : []),
    ...(options.perf === true ? [PERF] : []),
    ...(options.latency === true ? LATENCY : []),
    ...(options.fixture === true ? [FIXTURE] : []),
  ];
  if (!(await bundleAll(bundles, options.version ?? (await sourceBuild()), { into }))) return false;
  const pages = ["renderer", ...(options.latency === true ? ["latency"] : [])];
  await Promise.all(pages.map((page) => copyPage(page, into)));
  // Rendered from `icon.svg` beside it.
  await cp(join(desktop, "assets/icon.png"), join(into, "icon.png"));
  return true;
}

/**
 * What a page is besides its script. The icon is the one a browser shows (`page-files.ts`), the font
 * the interface's (#289), with the license it is given under.
 */
async function copyPage(page: string, into = DIST): Promise<void> {
  await Promise.all([
    ...["index.html", "renderer.css"].map((file) =>
      cp(join(ui, "src", file), join(into, page, file)),
    ),
    cp(join(desktop, "assets/icon.png"), join(into, page, "icon.png")),
    cp(join(ui, "assets/geist/Geist-Variable.woff2"), join(into, page, "renderer.woff2")),
    cp(join(ui, "assets/geist/LICENSE.txt"), join(into, page, "renderer.woff2.LICENSE.txt")),
  ]);
}

/**
 * Builds what a machine with no app needs: `serve.mjs`, its page, `access.mjs`, `cli.mjs` and `mcp.mjs`.
 * `elsewhere`: to run on another machine, with `playwright-core` in a `node_modules` beside them. A
 * bundle that holds it looks for its files where they were on this one. `version`: of a release.
 */
export async function buildServe({
  elsewhere = false,
  version,
}: { elsewhere?: boolean; version?: string } = {}): Promise<boolean> {
  const external = elsewhere ? ["playwright-core"] : [];
  const bundles = [SERVE, ACCESS, CLI, BRIDGE, RENDERER];
  if (!(await bundleAll(bundles, version ?? (await sourceBuild()), { external }))) return false;
  await copyPage("renderer");
  return true;
}
/** Builds `parity.mjs` alone, in the same way. */
export const buildParity = async () => bundleAll([PARITY], await sourceBuild());

/** What git says of this clone, or nothing. */
function git(...args: string[]): string {
  const ran = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "ignore" });
  return ran.success ? ran.stdout.toString().trim() : "";
}

/**
 * What a build of this clone is called: `0.2.0+source.<commit>`, and `.changed` when files that git
 * follows differ from it. With no git, no commit.
 */
async function sourceBuild(): Promise<string> {
  const { version } = (await Bun.file(join(desktop, "package.json")).json()) as { version: string };
  const commit = Bun.which("git") === null ? "" : git("rev-parse", "--short=12", "HEAD");
  if (commit === "") return `${version}+source`;
  const changed = git("status", "--porcelain", "--untracked-files=no") === "" ? "" : ".changed";
  return `${version}+source.${commit}${changed}`;
}

async function bundleAll(
  bundles: readonly Bundle[],
  version: string,
  { external = [], into = DIST }: { external?: readonly string[]; into?: string } = {},
): Promise<boolean> {
  const results = await Promise.all(
    bundles.map((bundle) =>
      Bun.build({
        entrypoints: [bundle.entry],
        outdir: join(into, relative(DIST, bundle.outdir)),
        naming: bundle.name,
        target: bundle.target,
        format: bundle.format,
        external: ["electron", ...external],
        sourcemap: "linked",
        define: { AGENTDESIGN_BUILD: JSON.stringify(version) },
      }),
    ),
  );
  const failed = results.filter((result) => !result.success);
  for (const log of failed.flatMap((result) => result.logs)) console.error(log);
  return failed.length === 0;
}

if (import.meta.main) {
  const ok = process.argv.includes("--serve")
    ? await buildServe()
    : await build({
        smoke: process.argv.includes("--smoke"),
        perf: process.argv.includes("--perf"),
        latency: process.argv.includes("--latency"),
      });
  if (!ok) process.exit(1);
}
