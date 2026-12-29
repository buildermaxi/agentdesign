// File › Export… and `export_file` in the app (#5): what is selected, or the artboards of the page,
// written by the render window where the person says, then the same by an agent. The files are read
// back: the size of an image is in its header, that of a page in the PDF.

import { readImageHeader } from "@opendesign/core";
import { connectAgent } from "@opendesign/mcp/testing";
import { pdfPages } from "@opendesign/server";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  assert,
  assertEqual,
  check,
  live,
  menuAction,
  openFile,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { click } from "./input.ts";

/** What the dialogs of the system answer, which no test can press. */
export type PickedExports = { path(suggested: string): string | null; folder: string | null };

/** What the export dialog shows, or `null` while it is not shown. */
const DIALOG = `(() => {
  const dialog = document.querySelector(".od-dialog");
  if (dialog === null) return null;
  return {
    title: dialog.querySelector(".od-dialog-title").textContent,
    pressed: [...dialog.querySelectorAll('[aria-pressed="true"]')].map((one) => one.ariaLabel),
    problem: dialog.querySelector(".od-dialog-problem").textContent,
    go: dialog.querySelector(".od-dialog-buttons button:last-child").textContent,
  };
})()`;
type Shown = { title: string; pressed: string[]; problem: string; go: string };

const PRESS = (selector: string) => `document.querySelector(${JSON.stringify(selector)}).click()`;
const GO = ".od-dialog-buttons button:last-child";

const SIZES = { Phone: [390, 844], Card: [101, 57], Wide: [1440, 900] } as const;

const imageSize = async (file: string) => {
  const header = readImageHeader(new Uint8Array(await readFile(file)));
  assert(header.ok, `${file} is no image`);
  return [header.type, header.width, header.height];
};
const pagesOf = async (file: string) =>
  pdfPages(await readFile(file))?.map(({ width, height }) => [width, height]);

export async function exportChecks(
  running: RunningApp,
  folder: string,
  picked: PickedExports,
): Promise<void> {
  const contents = live(() => running.page);
  const inside = join(folder, "export");
  await mkdir(inside);
  const path = join(inside, "screens.opendesign");
  const ids: Record<string, string> = {};
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Screens" });
    for (const [name, [width, height]] of Object.entries(SIZES)) {
      ids[name] = exec("createArtboard", { pageId, name, width, height }).nodeId as string;
    }
    ids.Gone = exec("createArtboard", { pageId, name: "Gone", width: 50, height: 50 })
      .nodeId as string;
    exec("setNodeProps", { nodeIds: [ids.Gone], hidden: true });
  });
  assert(await openFile(running, path), "open failed");

  const shown = async () => (await contents.executeJavaScript(DIALOG)) as Shown | null;
  const ask = async () => {
    menuAction("export");
    return waitFor("the export dialog", async () => (await shown()) ?? undefined);
  };
  const press = (label: string) => contents.executeJavaScript(PRESS(`[aria-label="${label}"]`));
  const go = () => contents.executeJavaScript(PRESS(GO));
  const closed = () =>
    waitFor("the dialog closed", async () => ((await shown()) === null ? true : undefined));
  await check(
    "File › Export… writes the artboards of the page: a PDF with a page of each one's size, but for the hidden one",
    async () => {
      const dialog = await ask();
      assertEqual(dialog.title, "Export 3 artboards", "what it is about");
      await press("Format: PDF");
      let suggested = "";
      picked.path = (given) => (suggested = given);
      await go();
      await closed();
      assertEqual(suggested, join(inside, "screens.pdf"), "the name suggested");
      assertEqual(await pagesOf(suggested), Object.values(SIZES), "the pages");
    },
  );

  await check(
    "several images go in the folder picked, at the scale asked, and take the place of none",
    async () => {
      const out = join(inside, "images");
      await mkdir(out);
      await writeFile(join(out, "Card.png"), "theirs");
      picked.folder = out;
      await ask();
      await press("Format: PNG");
      await press("Scale: 2×");
      await go();
      await closed();
      assertEqual(
        (await readdir(out)).toSorted(),
        ["Card 2.png", "Card.png", "Phone.png", "Wide.png"],
        "the files",
      );
      assertEqual(await readFile(join(out, "Card.png"), "utf8"), "theirs", "the file there");
      assertEqual(await imageSize(join(out, "Card 2.png")), ["image/png", 202, 114], "Card");
      assertEqual(await imageSize(join(out, "Phone.png")), ["image/png", 780, 1688], "Phone");
    },
  );

  await check(
    "what is selected is exported alone; canceled or refused, the dialog stays",
    async () => {
      const row = (await contents.executeJavaScript(`(() => {
      const { x, y, width, height } =
        document.querySelector('[data-layer-id="${ids.Card}"]').getBoundingClientRect();
      return [x + width / 2, y + height / 2];
    })()`)) as number[];
      await click(contents, row);
      const dialog = await ask();
      assertEqual(dialog.title, "Export “Card”", "what it is about");
      await press("Format: WebP");
      picked.path = () => null;
      await go();
      const back = await waitFor("the dialog ready again", async () => {
        const now = await shown();
        return now?.go === "Export…" ? now : undefined;
      });
      assertEqual(back.problem, "", "nothing is wrong when it is canceled");
      await writeFile(join(inside, "file"), "");
      picked.path = () => join(inside, "file", "card.webp");
      await go();
      await waitFor("the reason", async () =>
        (await shown())?.problem.includes("Could not write") === true ? true : undefined,
      );
      const to = join(inside, "card.webp");
      picked.path = () => to;
      await go();
      await closed();
      assertEqual(await imageSize(to), ["image/webp", 202, 114], "the image");
    },
  );

  await check("an agent exports the same with export_file, and no file goes unasked", async () => {
    assert(running.server.running, "the MCP server is off");
    const agent = await connectAgent(running.server.url, "exporter");
    try {
      const nodeIds = [ids.Wide, ids.Card, ids.Phone];
      const to = join(inside, "deep", "agent.pdf");
      const args = { nodeIds, path: to, format: "pdf" };
      const done = await agent.call("export_file", args);
      assert(done.isError !== true, "export_file failed", done.structuredContent);
      assertEqual(await pagesOf(to), [SIZES.Wide, SIZES.Card, SIZES.Phone], "the pages");
      const before = await readFile(to);
      const kept = await agent.call("export_file", args);
      const { error } = kept.structuredContent as { error?: { reason: string } };
      assertEqual(error?.reason, "already-exists", "the refusal");
      assert(before.equals(await readFile(to)), "the file changed");
      for (const [format, extension, type] of [
        ["png", "png", "image/png"],
        ["jpeg", "jpg", "image/jpeg"],
        ["webp", "webp", "image/webp"],
      ] as const) {
        const file = join(inside, `agent.${extension}`);
        // oxlint-disable-next-line no-await-in-loop -- one render after the other
        const image = await agent.call("export_file", {
          nodeIds: [ids.Card],
          path: file,
          format,
          scale: 3,
        });
        assert(image.isError !== true, "export_file failed", image.structuredContent);
        // oxlint-disable-next-line no-await-in-loop -- the same
        assertEqual(await imageSize(file), [type, 303, 171], format);
      }
      const hidden = join(inside, "gone.png");
      const gone = await agent.call("export_file", {
        nodeIds: [ids.Gone],
        path: hidden,
        format: "png",
      });
      assert(gone.isError === true, "a hidden node was exported");
      const written = await access(hidden).then(
        () => true,
        () => false,
      );
      assert(!written, "a file was made of it");
    } finally {
      await agent.close();
    }
  });
}
