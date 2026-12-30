// The app of `bun run dev:fixture`, started by `scripts/fixture.ts` in a folder of its own, `--folder`, where
// all it writes goes: the app as a person has it, on a synthetic design or a copy of `--file`, or on a
// project of a remote server of its own (`--remote`). `--replay` plays the requests of `request-replay.ts`
// on it and leaves; `--pause` leaves the person's part to a person. It ends when its input does.

import {
  connectAgent,
  type PersonEdit,
  REPLAY_AGENT,
  type ReplayHost,
  replayRequests,
  syntheticDesign,
} from "@opendesign/mcp/testing";
import { app, type BrowserWindow, type WebContents } from "electron";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { type RunningApp, startApp } from "../../src/app.ts";
import { runEntry } from "../entry.ts";
import { access, startRemote, TEST_VAULT, tokenOf } from "../smoke/remote.ts";
import { trashOf } from "./trash.ts";

const distDir = dirname(fileURLToPath(import.meta.url));
const argument = (name: string) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const folder = argument("folder") ?? "";
const pause = process.argv.includes("--pause");
const designs = join(folder, "designs");
/** How long the page may take to show what is asked of it, and a person to do what they are told. */
const PAGE_MS = 10_000;
const PERSON_MS = 30 * 60_000;

const say = (text: string) => console.log(text);

/** Waits until `look` gives something. */
async function until<T>(what: string, look: () => T | Promise<T>): Promise<NonNullable<T>> {
  const deadline = Date.now() + PAGE_MS;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- looks again a moment later
    const found = await look();
    if (found !== null && found !== undefined && found !== false) return found as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    // oxlint-disable-next-line no-await-in-loop -- see above
    await sleep(50);
  }
}

/**
 * Runs `script` in the page until it gives true. Its events are the page's own and not the system's, so
 * that a replay works in a window that is covered or lost the focus.
 */
const inPage = (page: WebContents, what: string, script: string) =>
  until(what, async () => (await page.executeJavaScript(`(() => {${script}})()`)) as boolean);

/** Types `text` in the field that `selector` finds. */
const fill = (page: WebContents, selector: string, text: string) =>
  inPage(
    page,
    `the field ${selector}`,
    `const field = document.querySelector(${JSON.stringify(selector)});
    if (field === null || field.disabled) return false;
    field.focus();
    field.value = ${JSON.stringify(text)};
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return true;`,
  );

const OPACITY_FIELD = `input[aria-label="Opacity"]`;

/** Selects the layer in the tree and types its opacity in the panel, as a person does. */
async function editInWindow(running: RunningApp, { file, nodeId, opacity }: PersonEdit) {
  const page = await until(`the tab of ${file}`, () => {
    const tab = running.tabs.list().find(({ path }) => path === file);
    if (tab !== undefined) running.tabs.activate(tab.id);
    return tab?.page.contents;
  });
  await inPage(
    page,
    `the layer ${nodeId}`,
    `const row = document.querySelector('[data-layer-id="${nodeId}"]');
    if (row === null) {
      // Inside a layer that is folded.
      document.querySelector('[aria-label="Layers"] [aria-label="Expand"]')?.click();
      return false;
    }
    for (const [kind, buttons] of [["pointerdown", 1], ["pointerup", 0]]) {
      row.dispatchEvent(new PointerEvent(kind, { bubbles: true, pointerId: 1, button: 0, buttons }));
    }
    return true;`,
  );
  await inPage(
    page,
    "the Appearance section",
    `const toggle = document.querySelector('[data-section="appearance"] .od-section-toggle');
    if (toggle?.ariaExpanded === "false") toggle.click();
    return toggle?.ariaExpanded === "true";`,
  );
  await fill(page, OPACITY_FIELD, opacity);
  await inPage(
    page,
    "the opacity to be sent",
    `const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
    document.querySelector('${OPACITY_FIELD}').dispatchEvent(enter);
    return true;`,
  );
}

type Scene = {
  options: Partial<Parameters<typeof startApp>[0]>;
  /** What the window needs before its designs may be opened. */
  enter(running: RunningApp): Promise<void>;
  /** Where agents reach it, and what each of their requests carries. */
  agents(running: RunningApp): Promise<Pick<ReplayHost, "url" | "headers">>;
  /** What the window and the agents call the design at `path`. */
  nameOf(path: string): Promise<string>;
  /** What to say besides the addresses. */
  notes: readonly string[];
  access?: ReplayHost["access"];
};

/** The app on the server it starts. */
const ownServer: Scene = {
  options: {},
  enter: async () => {},
  agents: (running) =>
    until("the app's server", () => {
      const agents = running.link.now?.agents;
      if (agents?.on === false) throw new Error(agents.message);
      return agents;
    }),
  nameOf: async (path) => path,
  notes: [],
};

/**
 * The app on a project of a remote server, on `port`. Synchronous but for its server, which `enter` starts:
 * `startApp` must come before the app is ready.
 */
function remoteServer(port: number): Scene {
  const origin = `http://127.0.0.1:${port}`;
  const place = { distDir, folder: join(folder, "remote"), port, origin };
  const person = "Fixture person";
  const project = "Synthetic";
  mkdirSync(place.folder);
  const said = access(place, "project", "add", project, designs);
  const id = /\(([0-9a-f]{16})\)/.exec(said)?.[1] ?? "";
  access(place, "agent", "add", REPLAY_AGENT);
  access(place, "person", "add", person);
  access(place, "grant", person, project, "write");
  const grant = (role: "read" | "write") => {
    if (!pause) return void access(place, "grant", REPLAY_AGENT, project, role);
    const command = ["node", join(distDir, "access.mjs"), join(place.folder, "data")];
    say(
      `\n  Your turn: ${role === "read" ? "take" : "give back"} the agent's right to write, with`,
    );
    say(`    ${[...command, "grant", REPLAY_AGENT, project, role].join(" ")}`);
  };
  access(place, "grant", REPLAY_AGENT, project, "write");
  const tokens = {
    person: tokenOf(place, person).token,
    agent: tokenOf(place, REPLAY_AGENT).token,
  };
  const address = `${origin}/projects/${id}`;
  const endpoint = {
    url: `${address}/mcp`,
    headers: { authorization: `Bearer ${tokens.agent}` },
  };
  return {
    options: { join: address },
    async enter({ window }) {
      await startRemote(place);
      const page = window.webContents;
      await fill(page, `.od-gate-field`, tokens.person);
      await inPage(
        page,
        "its button",
        `const button = document.querySelector(".od-gate-form button");
        if (button.disabled) return false;
        button.click();
        return true;`,
      );
      await inPage(page, "the sign-in", `return document.querySelector(".od-gate") === null;`);
    },
    agents: async () => endpoint,
    // No path goes in or out of that server: an agent asks it for the reference.
    async nameOf(path) {
      const agent = await connectAgent(endpoint.url, "fixture", endpoint.headers);
      try {
        const query = basename(path, ".opendesign");
        const { structuredContent } = await agent.call("list_files", { query });
        const { files } = structuredContent as { files: { path: string }[] };
        if (files[0] === undefined) throw new Error(`The server does not list ${query}.`);
        return files[0].path;
      } finally {
        await agent.close();
      }
    },
    notes: [
      `Browser  ${address}`,
      `         sign in with ${tokens.person}`,
      `Agents   send “authorization: Bearer ${tokens.agent}”`,
    ],
    access: {
      take: async () => grant("read"),
      give: async () => grant("write"),
    },
  };
}

async function replay(running: RunningApp, scene: Scene): Promise<boolean> {
  const results = await replayRequests(
    {
      ...(await scene.agents(running)),
      renders: true,
      async open(name, text) {
        const path = join(designs, `${name}.opendesign`);
        await writeFile(path, text);
        const file = await scene.nameOf(path);
        if (!(await running.places.home.tabs.open(file)))
          throw new Error(`The window did not open ${file}.`);
        return { file, path };
      },
      async edit(edit) {
        if (!pause) return editInWindow(running, edit);
        const name = basename(edit.file, ".opendesign");
        say(`\n  Your turn, in the tab “${name}”: select “${edit.layer}” and set its opacity`);
        say(
          `    to ${edit.opacity} on the right, under Appearance. The replay goes on once you did.`,
        );
      },
      ...(pause ? { patienceMs: PERSON_MS } : {}),
      ...(scene.access === undefined ? {} : { access: scene.access }),
    },
    ({ about, kind, proves, caught, problem }) => {
      say(`\n${problem === undefined ? "✓" : "✗"} ${about}, ${kind}: ${proves}`);
      if (caught !== undefined) say(`    caught by: ${caught}`);
      if (problem !== undefined) say(`    ${problem}`);
    },
  );
  writeFileSync(join(folder, "replay.json"), `${JSON.stringify(results, null, 2)}\n`);
  const failed = results.filter(({ problem }) => problem !== undefined);
  say(`\n${results.length - failed.length} of ${results.length} went as they should.`);
  for (const { path } of failed) if (path !== undefined) say(`  See ${path}`);
  return failed.length === 0;
}

/** The design the window opens when nothing is replayed. */
function sceneDesign(): string {
  const given = argument("file");
  if (given === undefined) {
    const path = join(designs, "synthetic request.opendesign");
    writeFileSync(path, syntheticDesign().text);
    return path;
  }
  const path = join(designs, basename(given));
  copyFileSync(given, path);
  // A design names its images and does not have them; a bundle does, in its zip.
  if (!/\.zip$/i.test(path) && readFileSync(path, "utf8").includes("asset://")) {
    say(
      "Images   not there: only the design was copied. Give a bundle to have them (Export Bundle).",
    );
  }
  return path;
}

/** Starts the app and what it is on, and says where they are. */
async function start(): Promise<{ app: RunningApp; scene: Scene }> {
  const port = argument("port");
  const scene = port === undefined ? ownServer : remoteServer(Number(port));
  const running = await startApp({
    distDir,
    file: null,
    dataDir: join(folder, "data"),
    projectsDir: designs,
    mcpPort: 0,
    vault: TEST_VAULT,
    askToJoin: async () => false,
    trashItem: trashOf(folder),
    ...scene.options,
  });
  await scene.enter(running);
  const { url } = await scene.agents(running);
  const server = await until("the server", () => running.link.now?.client.address);
  say(`Synthetic: no design, setting or credential of yours is in this window.`);
  say(`Folder   ${folder}`);
  say(`Editor   this window (process ${process.pid}), its documents on ${server}`);
  say(`MCP      ${url}`);
  for (const note of scene.notes) say(note);
  return { app: running, scene };
}

/** A replay: whether every case went as it should. Else, whether the window was left as a person leaves it. */
async function main(): Promise<boolean> {
  // Before anything of Electron's writes in the person's own.
  app.setPath("userData", join(folder, "data"));
  mkdirSync(designs);
  mkdirSync(join(folder, "trash"));
  const replaying = process.argv.includes("--replay");
  // The app leaves once it has saved. In a replay that is one cut short, which `runEntry` fails.
  const left = new Promise<boolean>((done) => {
    if (replaying) return;
    app.on("will-quit", (event) => {
      event.preventDefault();
      done(true);
    });
  });
  /** The window someone works in, once its design is there. */
  let window: BrowserWindow | undefined;
  // What started it ended, or asks it to: `scripts/fixture.ts` never writes.
  // A replay cut short says nothing more, where a window someone works in saves first.
  const asked = new Promise<void>((done) => {
    process.stdin.on("end", done).resume();
  }).then(() => {
    window?.close();
    return window === undefined ? false : left;
  });
  const play = async (): Promise<boolean> => {
    const running = await start();
    if (replaying) return replay(running.app, running.scene);
    const path = sceneDesign();
    const name = await running.scene.nameOf(path);
    if (!(await running.app.places.home.tabs.open(name))) {
      throw new Error(`${path} did not open.`);
    }
    window = running.app.window;
    say(`Design   ${path}`);
    say("Close the window, or press Ctrl+C here, to end it.");
    return left;
  };
  return Promise.race([play(), left, asked]);
}

void runEntry(app, main);
