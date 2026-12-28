// The image library's checks of the smoke test (#71): the Library screen in the real window, its
// thumbnails through `asset://` under the CSP, "Delete unused" and "Empty all" from the menu, and a
// bundle exported, the library emptied and the image server long gone, opened again.

import { readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { sha256 } from "@opendesign/mcp";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  live,
  menuAction,
  openedDocument,
  waitFor,
} from "./harness.ts";
import { key } from "./input.ts";
import { SCENE_IMAGES } from "./scripts.ts";

type Shown = { rows: number; loaded: number; text: string; confirm: string | null };

/** What the Library screen shows, or `null` while it is not shown. */
const LIBRARY_VIEW = `(() => {
  const root = document.querySelector(".od-library");
  if (root === null) return null;
  const thumbs = [...root.querySelectorAll(".od-library-thumb")];
  return {
    rows: root.querySelectorAll(".od-library-row").length,
    loaded: thumbs.filter((thumb) => thumb.complete && thumb.naturalWidth > 0).length,
    text: root.textContent,
    confirm: root.querySelector(".od-library-confirm")?.textContent ?? null,
  };
})()`;

/** Clicks the Library screen's button labelled `label`; false when there is none. */
const CLICK = (label: string) => `(() => {
  const button = [...document.querySelectorAll(".od-library button")]
    .find((candidate) => candidate.textContent === ${JSON.stringify(label)});
  button?.click();
  return button !== undefined;
})()`;

/**
 * `photosPath` is the design of the image checks, open, using `photoPath`'s image; `extraPath` an
 * image no design uses.
 */
export async function libraryChecks(
  running: RunningApp,
  photosPath: string,
  photoPath: string,
  extraPath: string,
  assetsDir: string,
): Promise<void> {
  const { inside } = running;
  const contents = live(() => running.page);
  const photo = sha256(new Uint8Array(await readFile(photoPath)));
  const extraBytes = new Uint8Array(await readFile(extraPath));
  const extra = sha256(extraBytes);
  const shown = async () => (await contents.executeJavaScript(LIBRARY_VIEW)) as Shown | null;
  const click = async (label: string) => {
    assert(await contents.executeJavaScript(CLICK(label)), `no button ${label}`, await shown());
  };

  await check(
    "the Library screen lists the images with their thumbnails and users; Delete unused deletes only the unused one",
    async () => {
      assert(running.controller.path === photosPath, "the photos are not open");
      assert((await inside.addImage(extraBytes)).ok, "the extra image was not added");
      menuAction("image-library");
      const view = await waitFor("the Library screen and its thumbnails", async () => {
        const now = await shown();
        return now !== null && now.rows === 2 && now.loaded === 2 ? now : undefined;
      });
      assert(view.text.includes("Used by the open document, photos.opendesign"), "users", view);
      assert(view.text.includes("Used by no known file"), "the unused image", view);

      // The status and the palette stay in sight over the screen: what is drawn at their center is
      // theirs.
      running.controller.report("A status over the library.");
      const STATUS_ON_TOP = `(() => {
        const status = document.querySelector(".od-status");
        if (status === null || status.hidden) return undefined;
        const box = status.getBoundingClientRect();
        return status.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })()`;
      await waitFor("the status drawn over the screen", async () =>
        (await contents.executeJavaScript(STATUS_ON_TOP)) === true ? true : undefined,
      );
      menuAction("command-palette");
      const PALETTE_ON_TOP = `(() => {
        const input = document.querySelector(".od-palette-input");
        if (input === null) return undefined;
        const box = input.getBoundingClientRect();
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === input;
      })()`;
      await waitFor("the palette drawn over the screen", async () =>
        (await contents.executeJavaScript(PALETTE_ON_TOP)) === true ? true : undefined,
      );
      await key(contents, "Escape");
      await waitFor("the palette closed, the screen still shown", async () =>
        (await contents.executeJavaScript(
          `document.querySelector(".od-palette-input") === null`,
        )) && (await shown()) !== null
          ? true
          : undefined,
      );

      menuAction("delete-unused-images");
      const confirm = await waitFor(
        "the confirmation",
        async () => (await shown())?.confirm ?? undefined,
      );
      assert(
        confirm.includes(extra.slice(0, 12)) && !confirm.includes(photo.slice(0, 12)),
        "the list",
        confirm,
      );
      await click("Delete 1 image");
      await waitFor("the unused image deleted", async () =>
        !(await inside.images()).includes(extra) &&
        (await shown())?.text.includes("Deleted 1 image.") === true
          ? true
          : undefined,
      );
      assert((await inside.images()).includes(photo), "the used image was deleted");
      assert((await stat(join(assetsDir, photo))).isFile(), "the used image's file is gone");

      await key(contents, "Escape");
      await waitFor("the screen closed", async () => ((await shown()) === null ? true : undefined));
    },
  );

  await check(
    "a bundle exported, the library emptied, opens again with its images, no network",
    async () => {
      const bundle = photosPath.replace(/\.opendesign$/, ".opendesign.zip");
      menuAction("export-bundle");
      await waitFor("the bundle written", async () =>
        (await stat(bundle).catch(() => null)) === null ? undefined : true,
      );
      const design = await readFile(photosPath, "utf8");

      menuAction("empty-image-library");
      await waitFor("the confirmation", async () => (await shown())?.confirm ?? undefined);
      await click("Delete all 1 image");
      await waitFor("the library emptied", async () =>
        (await inside.images()).length === 0 ? true : undefined,
      );
      await key(contents, "Escape");
      assert(await closeAll(running), "close was refused");

      // `photos.opendesign` is there: the smoke test's `chooseDesignPath` picks another name.
      assert(await running.openPath(bundle), "the bundle did not open");
      const opened = running.controller.path;
      assert(opened !== null && opened !== photosPath, "the design was not extracted", opened);
      await openedDocument(running);
      assertEqual(await readFile(opened, "utf8"), design, "the extracted design");
      assert((await inside.images()).includes(photo), "the image was not imported again");
      const images = await waitFor("the scene's images", async () => {
        const found = (await contents.executeJavaScript(SCENE_IMAGES)) as {
          loaded: boolean;
          missing: boolean;
        }[];
        return found.length === 2 ? found : undefined;
      });
      for (const image of images) assert(image.loaded && !image.missing, "not loaded", image);

      // Open in a tab but moved away: the name is free on the disk, and still the tab's.
      assert(await closeAll(running), "close was refused");
      await rm(opened);
      assert(await running.tabs.open(photosPath), "the design did not open");
      const away = `${photosPath}.away`;
      await rename(photosPath, away);
      assert(await running.openPath(bundle), "the bundle did not open again");
      assertEqual(running.controller.path, opened, "where the design was extracted");
      assert((await stat(photosPath).catch(() => null)) === null, "extracted over the open design");
      await rename(away, photosPath);
    },
  );
}
