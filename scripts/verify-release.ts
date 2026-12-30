// `bun run verify-release <version> [--install] [--releases=<address>]`: a release as anyone gets it, once it is
// published (#19). It fetches every file with no credential, looks at what is in the archives of a server, and
// follows `releases/latest` as the README does. `--install` then installs it, in a home of its own, and has an agent
// save and look at a design: this machine must be one to try things on, as `setup-browser` may use `sudo`. It
// publishes, changes and removes nothing. `verify-release.yml` runs it after a release.
// `--releases`: a mirror, as `scripts/smoke-install.sh` has.

import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const RELEASES = "https://github.com/buildermaxi/agentdesign/releases";
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
const INSTALLER = "install.sh";
const SUMS = "SHA256SUMS";
/** What says which processor a program is for, in the header of an ELF file. */
const MACHINES = { x64: 0x3e, arm64: 0xb7 } as const;
type Arch = keyof typeof MACHINES;
const ARCHS = Object.keys(MACHINES) as Arch[];
const archiveOf = (arch: Arch) => `agentdesign-linux-${arch}.tar.gz`;
/** The app for a Mac (`dmg.ts`). */
export const imageOf = (arch: Arch) => `AgentDesign-macos-${arch}.dmg`;
export const IMAGES: readonly string[] = ARCHS.map(imageOf);
/** Every file of a release: `publish-release.ts` makes none public with one missing. */
export const FILES: readonly string[] = [INSTALLER, SUMS, ...ARCHS.map(archiveOf), ...IMAGES];
/** Up to 0.2.0, a release had no app. */
const hasApp = (version: string) => Bun.semver.order(version, "0.3.0") >= 0;
export const filesOf = (version: string) =>
  FILES.filter((name) => hasApp(version) || !IMAGES.includes(name));
/** How long one download may take. */
const DOWNLOAD_MS = 3 * 60_000;

/** One thing looked at. `ok: null`: it could not be, as what it needs is not there. Never taken for a pass. */
export type Check = { what: string; ok: boolean | null; detail: string };
export type VerifyOptions = {
  version: string;
  /** Where the releases are. */
  releases: string;
  /** A folder of its own, empty. */
  folder: string;
  /** How often a file that is not there yet is asked for, and how long it waits in between. */
  attempts: number;
  waitMs: number;
};

/** Looks at what is published as `version`. What is wrong comes with what repairs it. */
export async function verifyRelease(options: VerifyOptions): Promise<Check[]> {
  const { version, releases, folder } = options;
  const checks: Check[] = [];
  const say = (what: string, ok: boolean | null, detail: string) =>
    checks.push({ what, ok, detail });
  const from = `${releases}/download/v${version}`;

  const files = new Map<string, Uint8Array>();
  await Promise.all(
    filesOf(version).map(async (name) => {
      const got = await download(`${from}/${name}`, options);
      if (typeof got === "string") {
        say(
          `${name} is public`,
          false,
          `${got} Attach the one of the run that made the release: ${upload(version, name)}`,
        );
      } else files.set(name, got);
    }),
  );
  const sums = files.get(SUMS);
  const expected = readSums(sums);
  await Promise.all(
    filesOf(version).map(async (name) => {
      if (name === SUMS) return;
      const bytes = files.get(name);
      if (bytes === undefined) return;
      const what = `${name} is public, and the one of ${SUMS}`;
      if (sums === undefined) return say(what, null, `${SUMS} is not there.`);
      const [sum, found] = [expected.get(name), sha256(bytes)];
      if (sum === found) return say(what, true, found);
      files.delete(name);
      const why =
        sum === undefined ? `${SUMS} does not list it.` : `Its hash is ${found}, not ${sum}.`;
      say(what, false, `${why} Attach both files of the same run: ${upload(version, name, SUMS)}`);
    }),
  );
  for (const arch of ARCHS) {
    const what = `the ${arch} archive is ${version}, for ${arch}`;
    const bytes = files.get(archiveOf(arch));
    if (bytes === undefined)
      say(what, null, "The archive is not there, or is not the one expected.");
    else {
      // oxlint-disable-next-line no-await-in-loop -- one archive in memory unpacked at a time
      const wrong = await wrongIn(bytes, arch, version, join(folder, arch));
      const again = `Publish another version: this one was built wrong.`;
      say(what, wrong === null, wrong === null ? "Its programs say so." : `${wrong} ${again}`);
    }
  }
  checks.push(await checkLatest(files, options));
  return checks.toSorted((a, b) => a.what.localeCompare(b.what));
}

const upload = (version: string, ...names: string[]) =>
  `\`gh release upload v${version} ${names.join(" ")} --clobber\`, from its ${
    hasApp(version)
      ? `artifacts: \`sums\` has ${SUMS}, the ones called \`release\` the rest.`
      : "artifact `release`."
  }`;

/** `releases/latest` is what the README installs: the last stable version, and no other. */
async function checkLatest(
  files: ReadonlyMap<string, Uint8Array>,
  options: VerifyOptions,
): Promise<Check> {
  const { version, releases, attempts, waitMs } = options;
  const at = `${releases}/latest/download`;
  const mine = files.get(SUMS);
  const same = async (name: string) => {
    const got = await download(`${at}/${name}`, { attempts: 1, waitMs: 0 });
    const own = files.get(name);
    return typeof got === "string" ? got : own !== undefined && sha256(got) === sha256(own);
  };
  if (version.includes("-")) {
    const what = "`latest` does not lead to this prerelease";
    if (mine === undefined) return { what, ok: null, detail: `${SUMS} is not there.` };
    const got = await download(`${at}/${SUMS}`, options, true);
    // With no stable version yet, it leads nowhere.
    if (got === GONE) return { what, ok: true, detail: "It leads nowhere yet." };
    // No answer is not an answer: it may lead to this one.
    if (typeof got === "string") return { what, ok: null, detail: `${got} Run this again.` };
    if (sha256(got) !== sha256(mine)) return { what, ok: true, detail: "It leads elsewhere." };
    const detail = `Take it out: \`gh release edit v${version} --prerelease --latest=false\`.`;
    return { what, ok: false, detail };
  }
  const what = "`latest`, which the README installs, leads to this version";
  if (mine === undefined || !files.has(INSTALLER)) {
    return { what, ok: null, detail: "The files of this version are not there." };
  }
  let last: string | boolean = false;
  for (let left = attempts; left > 0; left--) {
    // oxlint-disable-next-line no-await-in-loop -- one try after the other
    const [sums, installer] = await Promise.all([same(SUMS), same(INSTALLER)]);
    last = sums === true ? installer : sums;
    if (last === true) return { what, ok: true, detail: `${at}/${INSTALLER}` };
    // oxlint-disable-next-line no-await-in-loop -- the wait between two tries
    if (left > 1) await Bun.sleep(waitMs);
  }
  const why = typeof last === "string" ? last : "It leads to the files of another version.";
  const repair = `\`gh release edit v${version} --latest\`, unless a newer version was published since: verify that one.`;
  return { what, ok: false, detail: `${why} ${repair}` };
}

/** What `download` gives for a file that may not be there, and is not. */
const GONE = "gone";

/**
 * The file at `url`, asked for with no credential, or why it is not there after so many tries. `mayLack`: that
 * there is none is an answer, `GONE`, and not asked again.
 */
async function download(
  url: string,
  { attempts, waitMs }: Pick<VerifyOptions, "attempts" | "waitMs">,
  mayLack = false,
): Promise<Uint8Array | string> {
  let why = "";
  for (let left = attempts; left > 0; left--) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
      // oxlint-disable-next-line no-await-in-loop -- read as it comes
      if (response.ok) return await response.bytes();
      if (mayLack && response.status === 404) return GONE;
      why = `${url} answered ${response.status}`;
      // Published a moment ago, a file may not be there yet. Any other refusal stays one.
      if (response.status !== 404 && response.status !== 429 && response.status < 500) break;
    } catch (error) {
      why = `${url}: ${error instanceof Error ? error.message : String(error)}`;
    }
    // oxlint-disable-next-line no-await-in-loop -- the wait between two tries
    if (left > 1) await Bun.sleep(waitMs);
  }
  return `${why}, asked ${attempts} time${attempts === 1 ? "" : "s"} at most.`;
}

export const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export function readSums(bytes: Uint8Array | undefined): Map<string, string> {
  const lines = new TextDecoder().decode(bytes ?? new Uint8Array()).split("\n");
  return new Map(
    lines.flatMap((line): [string, string][] => {
      const [, sum, name] = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line) ?? [];
      return sum === undefined || name === undefined ? [] : [[name, sum]];
    }),
  );
}

/** What is not as it must be in an archive, or `null`. Nothing of it is run. */
async function wrongIn(
  bytes: Uint8Array,
  arch: Arch,
  version: string,
  folder: string,
): Promise<string | null> {
  await mkdir(folder, { recursive: true });
  const archive = join(folder, "archive.tar.gz");
  await Bun.write(archive, bytes);
  const name = `agentdesign-linux-${arch}`;
  // The command, `cli.mjs`, reads `VERSION`.
  const programs = ["serve.mjs", "mcp.mjs"];
  const inside = [`${name}/VERSION`, `${name}/node`, ...programs.map((each) => `${name}/${each}`)];
  const tar = Bun.spawn(["tar", "-xzf", archive, "-C", folder, "--no-same-owner", ...inside], {
    stdout: "ignore",
    stderr: "pipe",
  });
  const said = await new Response(tar.stderr).text();
  if ((await tar.exited) !== 0) return `It does not unpack: ${said.trim().split("\n")[0]}.`;
  const at = (file: string) => Bun.file(join(folder, name, file));
  const told = (await at("VERSION").text()).trim();
  if (told !== version) return `It says it is ${told}.`;
  const header = await at("node").slice(0, 20).bytes();
  const machine = header[0] === 0x7f && header[1] === 0x45 ? header[18] : undefined;
  if (machine !== MACHINES[arch]) return "Its Node is for another processor.";
  const texts = await Promise.all(programs.map((each) => at(each).text()));
  const other = programs.filter((_, i) => !texts[i]!.includes(JSON.stringify(version)));
  return other.length === 0 ? null : `${other.join(", ")} of it say another version.`;
}

/**
 * Installs the version on this machine as the README has it, in a home of its own, and has an agent work with it:
 * first with no browser, then with the one `setup-browser` installs.
 */
async function install({ version, releases, folder }: VerifyOptions): Promise<Check> {
  const what = `installed on ${process.arch}: saved, then seen`;
  if (process.getuid?.() === 0)
    return { what, ok: false, detail: "Run it as a user who is not root." };
  const home = join(folder, "home");
  await mkdir(home);
  // A clean home, and nothing of who runs this: no token, no browser of another folder.
  const stable = !version.includes("-");
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: folder,
    ...(releases === RELEASES ? {} : { AGENTDESIGN_RELEASES_URL: releases }),
    ...(stable ? {} : { AGENTDESIGN_VERSION: version }),
  };
  const from = stable ? `${releases}/latest/download` : `${releases}/download/v${version}`;
  const script = join(home, INSTALLER);
  const command = join(home, ".local/bin/agentdesign");
  const work = join(import.meta.dir, "../packages/server/tests/installed-build.ts");
  const steps: [string, string[]][] = [
    ["the installer was not fetched", ["curl", "-fsSL", "-o", script, `${from}/${INSTALLER}`]],
    ["the installer failed", ["sh", script]],
    ["it does not work with no browser", [process.execPath, work, command, version, "--blind"]],
    ["`agentdesign setup-browser` failed", [command, "setup-browser"]],
    ["it does not work with its browser", [process.execPath, work, command, version]],
  ];
  for (const [failed, step] of steps) {
    console.log(`\n$ ${step.join(" ")}`);
    const child = Bun.spawn(step, { env, stdio: ["ignore", "inherit", "inherit"] });
    // oxlint-disable-next-line no-await-in-loop -- one step after the other
    if ((await child.exited) !== 0) {
      return {
        what,
        ok: false,
        detail: `${failed}: what it says is in the log. Publish a version that repairs it.`,
      };
    }
  }
  return { what, ok: true, detail: "Every program says this version; the six visual checks ran." };
}

/** What was looked at, for a person, the parts of a machine that was not at hand included. */
export function reportOf(version: string, checks: readonly Check[], installed: boolean): string {
  const count = (what: string, state: Check["ok"]) => {
    const { length } = checks.filter(({ ok }) => ok === state);
    return length === 0 ? [] : [`${length} ${what}`];
  };
  const open = [...count("to repair", false), ...count("not checked", null)];
  const signs = { true: "ok", false: "**FAILED**", null: "not checked" };
  const others = ARCHS.filter((arch) => !installed || arch !== process.arch);
  return [
    `### agentdesign ${version}, as published: ${open.length === 0 ? "all is well" : open.join(", ")}`,
    "",
    "| | What | |",
    "|---|---|---|",
    ...checks.map(({ what, ok, detail }) => `| ${signs[`${ok}`]} | ${what} | ${detail} |`),
    "",
    `Not run on this machine: ${others.join(", ")}. Nothing was published or changed.`,
    "",
  ].join("\n");
}

if (import.meta.main) {
  const [given = "", ...options] = process.argv.slice(2);
  const version = given.replace(/^v/, "");
  const releases = options.find((each) => each.startsWith("--releases="))?.slice(11) ?? RELEASES;
  const installs = options.includes("--install");
  const known = options.every((each) => each === "--install" || each.startsWith("--releases="));
  if (!VERSION.test(version) || !known) {
    console.error("Usage: bun run verify-release <version> [--install] [--releases=<address>]");
    process.exit(2);
  }
  const folder = await mkdtemp(join(tmpdir(), "agentdesign-release-"));
  try {
    const asked = { version, releases, folder, attempts: 6, waitMs: 10_000 };
    const checks = await verifyRelease(asked);
    const well = checks.every(({ ok }) => ok === true);
    const what = `installed on ${process.arch}`;
    if (installs) {
      checks.push(
        well ? await install(asked) : { what, ok: null, detail: "What is published comes first." },
      );
    }
    const report = reportOf(version, checks, checks.at(-1)?.ok === true && installs);
    console.log(`\n${report}`);
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary !== undefined) await appendFile(summary, report);
    process.exitCode = checks.every(({ ok }) => ok === true) ? 0 : 1;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
