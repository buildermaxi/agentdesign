// `bun packages/desktop/tests/installed-app.ts <image.dmg> <version>`: the app of a disk image, installed as a
// person does, at work (#121). Its signature is whole, macOS has its name for the Dock, an agent makes a design and looks at it,
// and its secrets are where those of an app run from its source are. For a Mac to throw away: it writes in
// Applications and in the app's own data folder, and refuses to start where one of them has it.

import { VISUAL_CHECKS } from "@opendesign/mcp";
import { connectAgent } from "@opendesign/mcp/testing";
import { createHostClient } from "@opendesign/server";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const DATA = join(homedir(), "Library/Application Support/agentdesign");
const DESIGNS = join(homedir(), "Documents/agentdesign");
const APP = "/Applications/AgentDesign.app";
const ORIGIN = "http://127.0.0.1:7431";
/** What macOS keeps the key of the app's secrets under. */
const KEY = "agentdesign Safe Storage";

function output(...command: string[]): { ok: boolean; text: string } {
  const { success, stdout, stderr } = Bun.spawnSync(command, { timeout: 60_000 });
  return { ok: success, text: `${stdout.toString()}${stderr.toString()}`.trim() };
}

function must(...command: string[]): string {
  const { ok, text } = output(...command);
  if (!ok) throw new Error(`${command.join(" ")} failed: ${text}`);
  return text;
}

function equal(found: unknown, expected: unknown, what: string): void {
  if (found !== expected) throw new Error(`${what}: ${String(found)}, not ${String(expected)}.`);
  console.log(`  ok  ${what}: ${String(expected)}`);
}

async function until<T>(
  what: string,
  look: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    // oxlint-disable-next-line no-await-in-loop -- one look after the other
    const found = await look();
    if (found !== undefined) return found;
    // oxlint-disable-next-line no-await-in-loop -- the wait between two looks
    await Bun.sleep(500);
  }
  throw new Error(`${what} did not happen within a minute.`);
}

/** Whether macOS keeps a key of that name. It asks for the entry, not for what is in it. */
const hasKey = (name: string) => output("security", "find-generic-password", "-s", name).ok;
/** The names of the keys of that kind, whichever app they are of: without what is in them. */
const keyNames = () =>
  output("security", "dump-keychain").text.match(/(?<="svce"<blob>=")[^"]* Safe Storage(?=")/g) ??
  [];
const programOf = (app: string) => join(app, "Contents/MacOS/AgentDesign");
const isRunning = () => output("pgrep", "-f", programOf(APP)).ok;
/** What the Dock says of each thing in it. */
const DOCK =
  'tell application "System Events" to tell process "Dock" to get name of every UI element of list 1';

/** Opens the app as the Finder does, and closes it once `work` is done. */
async function opened(name: string, args: string[], work: () => Promise<void>): Promise<void> {
  const said = join(await mkdtemp(join(tmpdir(), "agentdesign-said-")), "output.txt");
  must("open", "--stdout", said, "--stderr", said, APP, "--args", ...args);
  try {
    await work();
  } catch (error) {
    console.error(`The app is ${isRunning() ? "running" : "closed"}. It wrote:`);
    console.error(await readFile(said, "utf8").catch(() => "nothing"));
    throw error;
  } finally {
    // What a person would see, on a failure too.
    const shot = process.env.SCREENSHOTS;
    if (shot !== undefined) {
      await mkdir(shot, { recursive: true });
      output("screencapture", "-x", join(shot, `${name}.png`));
    }
    output("pkill", "-f", programOf(APP));
    await until("The end of the app", () => (isRunning() ? undefined : true));
  }
}

/** An agent makes a design and looks at it: the server, the window's render and the disk all work. */
async function design(version: string): Promise<void> {
  const agent = await connectAgent(`${ORIGIN}/mcp`, "installed-app");
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await agent.call(tool, args);
    if (result.isError === true) throw new Error(`${tool}: ${JSON.stringify(result.content)}`);
    return (result.structuredContent ?? {}) as Record<string, unknown>;
  };
  try {
    const { path, pageId } = await call("create_file", { name: "card" });
    equal(
      (await call("get_document_info", {})).appVersion,
      version,
      "the version an agent is told",
    );
    const board = { pageId, name: "Board", width: 200, height: 100 };
    const { nodeId } = await call("create_artboard", board);
    const html = '<p style="margin: 0; font: 16px sans-serif">From the image</p>';
    await call("insert_html", { parent: nodeId, html });
    await call("screenshot", { nodeId });
    await until("The save of the design", async () =>
      (await readFile(String(path), "utf8")).includes("From the image") ? true : undefined,
    );
    console.log(
      `  ok  an agent made a design, saw it (one of ${VISUAL_CHECKS.length} checks), and it is saved`,
    );
  } finally {
    await agent.close();
  }
}

const [image, version] = process.argv.slice(2);
if (image === undefined || version === undefined || process.platform !== "darwin") {
  console.error("Usage, on a Mac: installed-app.ts <image.dmg> <version>");
  process.exit(2);
}
const used = [DATA, DESIGNS, APP].find((path) => existsSync(path));
if (used !== undefined) {
  console.error(`agentdesign is used on this Mac: ${used} is there. Nothing was done.`);
  process.exit(2);
}
const at = await mkdtemp(join(tmpdir(), "agentdesign-image-"));
const attach = ["hdiutil", "attach", image, "-readonly", "-nobrowse", "-mountpoint", at];
await until("The opening of the image", () => {
  const { ok, text } = output(...attach);
  // macOS may still be at work on an image that was just made. Anything else is the image's fault.
  if (!ok && !/temporarily unavailable|resource busy/i.test(text)) {
    throw new Error(`The image does not open: ${text}`);
  }
  return ok || undefined;
});
try {
  const app = join(at, "AgentDesign.app");
  must("codesign", "--verify", "--deep", "--strict", app);
  const about = (key: string) =>
    must("plutil", "-extract", key, "raw", join(app, "Contents/Info.plist"));
  equal(about("CFBundleShortVersionString"), version, "the version of the app");
  equal(must("readlink", join(at, "Applications")), "/Applications", "the folder to drag it to");
  equal(
    must("lipo", "-archs", programOf(app)),
    process.arch === "x64" ? "x86_64" : "arm64",
    "its processor",
  );

  must("ditto", app, APP);
  await opened("first-start", [], async () => {
    const identity = await until("The start of the app", async () => {
      const said = await createHostClient(ORIGIN).identity();
      return said.ok ? said.identity : undefined;
    });
    equal(identity.version, version, "the version of its server");
    const known = must("lsappinfo", "info", "-only", "name", about("CFBundleIdentifier"));
    equal(/"([^"]+)"$/.exec(known)?.[1], "AgentDesign", "its name for the Dock");
    // The Dock of the runner with an Intel processor cannot be read, and shows no app that runs, not even Apple's.
    if (output("osascript", "-e", DOCK).ok) {
      await until("Its name in the Dock", () =>
        output("osascript", "-e", DOCK).text.split(", ").includes("AgentDesign") ? true : undefined,
      );
      console.log("  ok  the Dock shows it as AgentDesign");
    } else console.log("  --  the Dock could not be read");
    await design(version);
  });

  // With the sign-in of a server kept, it asks macOS for the key of its secrets as it starts.
  const project = "https://agentdesign.invalid/projects/0123456789abcdef";
  await mkdir(DATA, { recursive: true });
  const secrets = { [new URL(project).origin]: Buffer.from("none").toString("base64") };
  await writeFile(join(DATA, "servers.json"), JSON.stringify(secrets));
  await opened("with-a-sign-in", [`--join=${project}`], async () => {
    try {
      await until(`The key "${KEY}"`, () => (hasKey(KEY) ? true : undefined));
    } catch (error) {
      console.error(`The keys there are: ${keyNames().join(", ") || "none"}.`);
      throw error;
    }
    equal(hasKey("AgentDesign Safe Storage"), false, `a key beside "${KEY}"`);
  });
} finally {
  await until("The closing of the image", () => {
    const { ok, text } = output("hdiutil", "detach", at, "-force");
    // As for its opening: something of macOS may still read it. Nothing of the app is judged here.
    if (!ok && !/resource busy/i.test(text)) {
      throw new Error(`The image does not close: ${text}`);
    }
    return ok || undefined;
  });
  await rm(DATA, { recursive: true, force: true });
  await rm(DESIGNS, { recursive: true, force: true });
  await rm(APP, { recursive: true, force: true });
}
