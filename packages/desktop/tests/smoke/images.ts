// The image library checks of the smoke test: an agent's outside image is downloaded by the server,
// stored once, shown on the canvas from the page's own origin, and still shown once the network is
// gone; the `asset:` scheme serves images to the render window and nothing else.

import { getChildren, getPages } from "@opendesign/core";
import { session } from "electron";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { RENDER_PARTITION } from "../../src/render-window.ts";
import { DOCUMENT_URL, RENDERER_ORIGIN } from "../../src/renderer-protocol.ts";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  check,
  closeAll,
  execute,
  live,
  newFile,
  openedDocument,
  openFile,
  waitFor,
} from "./harness.ts";
import { connect, output } from "./mcp.ts";
import { ASSET_PROBES, SCENE_IMAGES } from "./scripts.ts";

type SceneImage = { id: string; loaded: boolean; missing: boolean; size: number[] };

export async function imageChecks(
  running: RunningApp,
  folder: string,
  assetsDir: string,
  photoPath: string,
): Promise<void> {
  const { server, inside } = running;
  const controller = live(() => running.controller);
  const contents = live(() => running.page);
  const photo = await readFile(photoPath);
  const hash = createHash("sha256").update(photo).digest("hex");
  const path = join(folder, "photos.opendesign");

  let hits = 0;
  const endpoint = createServer((request, response) => {
    hits++;
    if (request.url !== "/photo.png") {
      response.writeHead(404).end();
      return;
    }
    // A lying type: the library reads the bytes.
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(photo);
  });
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
  const photoUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/photo.png`;

  /** The scene's images, once each has loaded or failed. */
  const sceneImages = async () => (await contents.executeJavaScript(SCENE_IMAGES)) as SceneImage[];

  try {
    await check(
      "insert_html downloads an outside image on the server, and the canvas shows it",
      async () => {
        assert(server.running, "the MCP server is off");
        assert(await newFile(running, path), "create failed");
        await openedDocument(running);
        const rendererRequests: string[] = [];
        const { webRequest } = contents.session;
        webRequest.onBeforeRequest((details, callback) => {
          if (!details.url.startsWith(`${RENDERER_ORIGIN}/`)) rendererRequests.push(details.url);
          callback({});
        });
        const agent = await connect(server.url, "image-agent");
        try {
          const { pageId } = output<{ pageId: string }>(
            await agent.call("create_page", { name: "Photos" }),
          );
          const { nodeId: board } = output<{ nodeId: string }>(
            await agent.call("create_artboard", { pageId, name: "Board", width: 300, height: 200 }),
          );
          const inserted = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
            await agent.call("insert_html", {
              parent: board,
              // Not stretched to the width of the artboard, a flex column: its natural size shows.
              html: `<img data-od-name="Photo" src="${photoUrl}" style="align-self: flex-start">`,
            }),
          );
          assertEqual(inserted.diagnostics, [], "diagnostics");
          assertEqual(inserted.nodeIds.length, 1, "inserted nodes");
          const doc = await openedDocument(running);
          const node = doc.nodes[inserted.nodeIds[0] as string];
          assertEqual(
            node === undefined ? null : { type: node.type, src: "src" in node ? node.src : null },
            { type: "Image", src: `asset://${hash}` },
            "the Image node",
          );
          await actualSize(running);
          const images = await sceneImages();
          assertEqual(images.length, 1, "images in the scene");
          const [image] = images as [SceneImage];
          assert(image.loaded && !image.missing, "the image did not load", image);
          assertEqual(image.size, [64, 48], "the image's natural size");
          assertEqual(hits, 1, "requests to the endpoint");
          assertEqual(rendererRequests, [], "requests of the renderer outside the app");

          /**
           * The library folder once it is still: the folder also holds the image usage record,
           * written after each save of the file under `usage.json.lock` through a temporary file.
           * Listed while a save or that record is being written, it shows those files too.
           */
          const libraryFolder = async () => {
            const flushed = await controller.flush();
            assert(flushed.ok, "the save failed", flushed);
            // Once the saves are on disk, the record writes they start are all queued.
            await inside.settled();
            return (await readdir(assetsDir)).toSorted();
          };

          const files = await libraryFolder();
          assert(files.includes(hash), "the image is not in the library folder", files);
          const again = output<{ nodeIds: string[]; diagnostics: unknown[] }>(
            await agent.call("insert_html", { parent: board, html: `<img src="${photoUrl}">` }),
          );
          assertEqual(again.nodeIds.length, 1, "inserted again");
          assertEqual(await libraryFolder(), files, "the library folder, again");
          assertEqual((await inside.images()).length, 1, "images in the library");
          assertEqual(await inside.usedBy(path), [hash], "the usage record of the file");
        } finally {
          await agent.close();
          webRequest.onBeforeRequest(null);
        }
      },
    );

    await check("reopening the file with the endpoint closed still shows the image", async () => {
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
      const before = hits;
      assert(await closeAll(running), "close failed");
      assert(await openFile(running, path), "open failed");
      const doc = await openedDocument(running);
      const board = getChildren(doc, getPages(doc)[0] as string)[0] as string;
      assertEqual(getChildren(doc, board).length, 2, "images in the file");
      const images = await waitFor("the scene's images", async () => {
        const found = await sceneImages();
        return found.length === 2 ? found : undefined;
      });
      for (const image of images) assert(image.loaded && !image.missing, "not loaded", image);
      assertEqual(hits, before, "requests to the closed endpoint");
    });

    await check(
      "asset:// serves the render window GET of a known lowercase hash only, typed, nosniff, immutable",
      async () => {
        const renderSession = session.fromPartition(RENDER_PARTITION);
        const served = await renderSession.fetch(`asset://${hash}`);
        assertEqual(served.status, 200, "status of a known image");
        assertEqual(
          {
            type: served.headers.get("content-type"),
            sniff: served.headers.get("x-content-type-options"),
            cache: served.headers.get("cache-control"),
          },
          { type: "image/png", sniff: "nosniff", cache: "public, max-age=31536000, immutable" },
          "headers",
        );
        assert(Buffer.from(await served.arrayBuffer()).equals(photo), "the bytes served");
        for (const [url, method] of [
          [`asset://${hash}`, "POST"],
          [`asset://${hash}`, "HEAD"],
          [`asset://${hash.toUpperCase()}`, "GET"],
          [`asset://${"0".repeat(64)}`, "GET"],
          [`asset://${hash.slice(1)}`, "GET"],
          [`asset://${hash}/other`, "GET"],
          [`asset://${hash}?v=2`, "GET"],
          ["asset://index.json", "GET"],
          ["asset://..%2Findex.json", "GET"],
        ] as const) {
          // oxlint-disable-next-line no-await-in-loop -- one probe at a time keeps failures readable
          const response = await renderSession.fetch(url, { method });
          assertEqual(response.status, 404, `${method} ${url}`);
        }
      },
    );

    await check(
      "the page can neither fetch an asset nor navigate to one, and the window keeps working",
      async () => {
        const outcome = (await contents.executeJavaScript(ASSET_PROBES(hash))) as {
          fetched: string;
        };
        await new Promise((resolve) => setTimeout(resolve, 500));
        assertEqual(outcome.fetched, "refused", "fetch of an asset");
        assertEqual(contents.getURL(), DOCUMENT_URL, "the page's URL");
        // The refused navigation did not make the main process give up on the page.
        await execute(running, "createPage", { name: "After the probes" });
        // Nor does one to another page of the renderer's own origin, refused too.
        await contents.executeJavaScript(`location.href = "${RENDERER_ORIGIN}/other.html"; 0`);
        await new Promise((resolve) => setTimeout(resolve, 500));
        assertEqual(contents.getURL(), DOCUMENT_URL, "the page's URL, same origin");
        await execute(running, "createPage", { name: "After a same-origin navigation" });
      },
    );
  } finally {
    endpoint.closeAllConnections();
    endpoint.close();
  }
}
