// The shared trace of the MCP's hosts (#259) in the real app: the same calls, human steps and
// outside edits as on the memory host, and the same record (`packages/mcp/tests/host-trace.test.ts`
// writes it). The app is driven by its MCP server and its own functions, never by a stand-in.

import { serializeDocument } from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import {
  type BundleContents,
  type HistoryStep,
  type HostTrace,
  runHostTrace,
  traceDifferences,
  type TraceHost,
} from "@opendesign/mcp/testing";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  BUNDLE_DESIGN,
  BUNDLE_LIMITS,
  bundlePathFor,
  designPathFor,
  openZip,
} from "@opendesign/server";
import { assert, assertEqual, check, closeAll, goTo, waitFor } from "./harness.ts";

/** The record has the reason of a refusal, not its words. */
const stepped = (result: { ok: true } | { ok: false; reason: string }): HistoryStep =>
  result.ok ? { ok: true } : { ok: false, reason: result.reason };

/** The app as the trace's host. `folder` exists and is empty. */
async function appHost(running: RunningApp, url: string, folder: string): Promise<TraceHost> {
  const { tabs, window, inside } = running;
  const opened = (file: string) => {
    const tab = tabs.at(file);
    assert(tab !== undefined, `${file} is open in no tab`);
    return tab;
  };
  return {
    url,
    folder,
    projectsFolder: await inside.projectsFolder(),
    // The server stamps the commands.
    setTime: (ms) => inside.setTime(ms),
    async text(file) {
      const read = await opened(file).controller.host.read();
      assert(read.ok, `${file} cannot be read`, read);
      return serializeDocument(read.document);
    },
    save: async (file) => (await opened(file).controller.flush()).ok,
    requestReached: (file, request) => opened(file).controller.host.requestReached(request),
    human: {
      goTo: (file) => goTo(running, file),
      run: inside.human,
      undo: async (file) => stepped(await inside.undo(file)),
      redo: async (file) => stepped(await inside.redo(file)),
      async rename(file, name) {
        const { id } = opened(file);
        // As the tab bar's field sends it: main answers nothing, the tab moves.
        const message = JSON.stringify({ type: "tab-rename", id, name });
        await window.webContents.executeJavaScript(`window.opendesign.send(${message})`);
        const to = join(dirname(file), `${name}.opendesign`);
        await waitFor(`the tab at ${to}`, async () => tabs.at(to) && true);
      },
      close: (file) => tabs.close(opened(file).id),
      async exportBundle(file) {
        // Export Bundle is about the file shown.
        await goTo(running, file);
        await running.exportBundle();
        return bundlePathFor(file);
      },
      async openBundle(bundle) {
        assert(await running.openPath(bundle), `${bundle} did not open`);
        const design = designPathFor(bundle);
        assertEqual(tabs.active?.path, design, "the design shown");
        return design;
      },
    },
    readBundle,
    disk: {
      read: (path) => readFile(path, "utf8").catch(() => null),
      write: (path, text) => writeFile(path, text),
      async copy(from, to) {
        await mkdir(dirname(to), { recursive: true });
        await copyFile(from, to);
      },
    },
  };
}

/** What the zip at `path` holds, each image under the hash of its actual bytes. */
async function readBundle(path: string): Promise<BundleContents> {
  const opened = await openZip(path, BUNDLE_LIMITS);
  assert(opened.ok, `${path} is no bundle`, opened);
  const { zip } = opened;
  try {
    const files = await Promise.all(
      zip.entries.map(async (entry) => {
        const read = await zip.read(entry, BUNDLE_LIMITS.maxDesignBytes);
        assert(read.ok, `${entry.name} cannot be read`, read);
        return { name: entry.name, bytes: read.bytes };
      }),
    );
    const design = files.find(({ name }) => name === BUNDLE_DESIGN);
    assert(design !== undefined, `${path} holds no design`);
    const images = files.filter((file) => file !== design);
    for (const { name, bytes } of images) assertEqual(name, `images/${sha256(bytes)}`, "an image");
    return {
      design: new TextDecoder().decode(design.bytes),
      images: images.map(({ bytes }) => sha256(bytes)).toSorted(),
    };
  } finally {
    await zip.close();
  }
}

/** `recordPath`: the record of the memory host. */
export async function hostTraceChecks(
  running: RunningApp,
  parent: string,
  recordPath: string,
): Promise<void> {
  await check(
    "the shared trace gives the memory host's replies, refusals, authors, undo steps and documents",
    async () => {
      const { server } = running;
      assert(server.running, "the MCP server is off");
      assert(await closeAll(running), "close was refused");
      const folder = join(parent, "host-trace");
      await mkdir(folder);
      const recorded = JSON.parse(await readFile(recordPath, "utf8")) as HostTrace;
      try {
        const trace = await runHostTrace(await appHost(running, server.url, folder));
        const differences = traceDifferences(recorded, trace);
        assert(differences.length === 0, "the app does not do as the memory host", differences);
      } finally {
        await running.inside.setTime(null);
        assert(await closeAll(running), "close was refused");
      }
    },
  );
}
