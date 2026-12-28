// The browser view's checks of the smoke test (#266): the page `agentdesign serve` hands out, loaded
// in Electron, beside the app's own window on the same design. Both are the same renderer, one with
// the app's schemes and the other with the addresses of a server: they must draw the same.

import { connectAgent } from "@opendesign/mcp/testing";
import { BrowserWindow, type Rectangle, type WebContents } from "electron";
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { compareImages } from "../parity/compare.ts";
import { FAMILY } from "./fonts.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  drawn,
  openedDocument,
  openFile,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { NEXT_FRAMES, SNAPSHOT } from "./scripts.ts";

const MISSING_FONT = "Nowhere Sans";
type Snapshot = { nodes: { text: string | null }[] };
const words = (family: string) =>
  `<p style="margin: 0; width: max-content; font: 20px ${family}">Words</p>`;
const BOARD = { width: 400, height: 300 };

/** Where the first artboard is on the page, its images come and its fonts ready; else `null`. */
const BOARD_BOX = `(async () => {
  const board = document.querySelector("[data-od-id]");
  if (board === null) return null;
  await document.fonts.ready;
  const images = [...board.querySelectorAll("img")];
  if (images.some((image) => !image.complete || image.naturalWidth === 0)) return null;
  const { x, y, width, height } = board.getBoundingClientRect();
  return { x: Math.round(x), y: Math.round(y), width, height };
})()`;

/** The box of each element of the scene, from the first artboard's corner. */
const BOXES = `(() => {
  const all = [...document.querySelectorAll("[data-od-id]")];
  const corner = all[0].getBoundingClientRect();
  return all.map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x - corner.x, y - corner.y, width, height].map((side) => Math.round(side * 100) / 100);
  });
})()`;

/** Closes the message over the canvas, and gives its lines: `null` while there is none. */
const EXPLAINED = `(() => {
  const box = document.querySelector(".od-message-box");
  if (box === null) return null;
  const lines = [...box.querySelectorAll("li")].map((line) => line.textContent);
  box.querySelector('[aria-label="Close"]').click();
  return lines;
})()`;

/** Starts `dist/serve.mjs` on `folder`, with the app's images and fonts. */
export async function startServer(
  distDir: string,
  folder: string,
  { assetsDir, fontsDir }: { assetsDir: string; fontsDir: string },
) {
  const args = [join(distDir, "serve.mjs"), folder, "--port", "0"];
  const child = spawn("node", [...args, "--assets", assetsDir, "--fonts", fontsDir], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  let line = "";
  for await (const chunk of child.stdout) {
    line += String(chunk);
    if (line.includes("\n")) break;
  }
  const url = /(http:\S+)\n/.exec(line)?.[1];
  assert(url !== undefined, "agentdesign serve did not start", line);
  return {
    url: new URL(url),
    async stop() {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

async function captured(contents: WebContents): Promise<Uint8Array> {
  const box = await waitFor(
    "the artboard, its images and its fonts",
    async () => ((await contents.executeJavaScript(BOARD_BOX)) as Rectangle | null) ?? undefined,
  );
  assertEqual({ width: box.width, height: box.height }, BOARD, "the artboard is not at 100%");
  await contents.executeJavaScript(NEXT_FRAMES);
  return new Uint8Array((await contents.capturePage(box)).toPNG());
}

/** The scene, each image by its reference: its address is the page's. */
async function sceneOf(contents: WebContents): Promise<unknown> {
  const { nodes } = (await contents.executeJavaScript(SNAPSHOT)) as Snapshot;
  const text = JSON.stringify(nodes);
  return JSON.parse(
    text.replaceAll(
      /\/sync\/documents\/[^"\\]+\/images\/([0-9a-f]{64})\?view=[\w-]+/g,
      "asset://$1",
    ),
  );
}

export async function browserChecks(
  running: RunningApp,
  folder: string,
  dirs: { distDir: string; assetsDir: string; fontsDir: string },
  photoPath: string,
): Promise<void> {
  await check(
    "the page of agentdesign serve draws a design as the app does, says what is missing, and follows an agent (#266)",
    async () => {
      const added = await running.inside.addImage(new Uint8Array(await readFile(photoPath)));
      assert(added.ok, "the photo was not added", added);
      await running.inside.settled();
      const served = join(folder, "served");
      await mkdir(served);
      const path = join(served, "card.opendesign");
      let board = "";
      await writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Page" });
        board = exec("createArtboard", { pageId, name: "Board", ...BOARD }).nodeId as string;
        exec("insertHtml", {
          parent: board,
          html:
            words(`${FAMILY}, monospace`) +
            words(`'${MISSING_FONT}', monospace`) +
            `<img src="${added.src}" style="width: 120px; height: 80px">` +
            `<div style="width: 120px; height: 60px; background-image: url(${added.src}); ` +
            `background-size: cover"></div>`,
        });
      });
      assert(await openFile(running, path), "the design did not open in the app");
      await openedDocument(running);
      await drawn(running);
      const [width, height] = running.window.getContentSize() as [number, number];
      const server = await startServer(dirs.distDir, served, dirs);
      // Drawn with no window: the app's stays in front.
      const other = new BrowserWindow({
        show: false,
        width,
        height,
        webPreferences: { offscreen: true, sandbox: true, partition: "browser-view" },
      });
      try {
        const page = other.webContents;
        const problems: string[] = [];
        page.on("console-message", ({ level, message }) => {
          if (level === "error" || level === "warning") problems.push(message);
        });
        await page.loadURL(`${server.url.origin}/#${encodeURIComponent(path)}`);
        const lines = await waitFor(
          "what is missing to be said",
          async () => ((await page.executeJavaScript(EXPLAINED)) as string[] | null) ?? undefined,
        );
        assert(
          lines.length === 1 &&
            lines[0]?.includes(`“${MISSING_FONT}”`) &&
            lines[0].includes("“monospace”"),
          "what is missing",
          lines,
        );
        const [here, there] = [await captured(running.page), await captured(page)];
        assertEqual(await sceneOf(page), await sceneOf(running.page), "the elements");
        assertEqual(
          await page.executeJavaScript(BOXES),
          await running.page.executeJavaScript(BOXES),
          "the boxes",
        );
        assertEqual(compareImages(here, there, 1), undefined, "the pixels");
        assertEqual(problems, [], "the page's console");

        // The app leaves the file: from here an agent of the server changes it.
        assert(await closeAll(running), "the app did not close the design");
        const agent = await connectAgent(server.url.href, "smoke");
        try {
          await agent.call("open_file", { path });
          const html = `<p style="margin: 0; font: 20px monospace">Live</p>`;
          const written = await agent.call("insert_html", { parent: board, html });
          assert(written.isError !== true, "the agent could not write", written);
        } finally {
          await agent.close();
        }
        await waitFor("the agent's text", async () => {
          const { nodes } = (await page.executeJavaScript(SNAPSHOT)) as Snapshot;
          return nodes.some(({ text }) => text === "Live") ? true : undefined;
        });
      } finally {
        other.destroy();
        assertEqual(await server.stop(), 0, "agentdesign serve's exit code");
      }
    },
  );
}
