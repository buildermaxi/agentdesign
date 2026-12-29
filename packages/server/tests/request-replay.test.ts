// The request that `bun run dev:fixture --replay` plays in the app (`@opendesign/mcp/testing`), here with
// no window, on each server that has documents: the app's, which saves after it answers, `serve`, which
// saves before, and a remote one, whose access may end.

import type { SyncClient } from "@opendesign/core";
import {
  type PersonEdit,
  REPLAY_AGENT,
  type ReplayHost,
  type ReplayResult,
  replayRequests,
} from "@opendesign/mcp/testing";
import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAppHost } from "../src/app-host.ts";
import { writeDesignFile } from "../src/asset-usage.ts";
import { serve } from "../src/serve.ts";
import { NO_RENDERS, output, startRemote } from "./remote-fixtures.ts";
import { until } from "./sync-sockets.ts";

const styles = ({ nodeId, opacity }: PersonEdit) => ({
  nodeIds: [nodeId],
  declarations: [{ property: "opacity", value: opacity }],
});

const problems = (results: readonly ReplayResult[]) =>
  results.filter(({ problem }) => problem !== undefined);
const caught = (results: readonly ReplayResult[]) =>
  Object.fromEntries(
    results.flatMap(({ about, kind, caught: said }) =>
      kind === "failing case" ? [[about, said]] : [],
    ),
  );
const CAUGHT = {
  "stale state": expect.stringContaining("changed-since-begin"),
  "saved content": expect.stringMatching(/changed (on disk|the file)/),
  "unrelated edits": expect.stringContaining("“Pay” is gone"),
  "narrow undo": expect.stringContaining("styles.color of “Note”"),
};

const nothing = async () => null;

async function inFolder(body: (base: string) => Promise<void>): Promise<void> {
  const base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-replay-")));
  try {
    await fs.mkdir(join(base, "designs"));
    await body(base);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

/** Writes the design in `folder`, for a server that agents name its files to by their paths. */
const writeIn =
  (folder: string): ReplayHost["open"] =>
  async (name, text) => {
    const path = join(folder, `${name}.opendesign`);
    await fs.writeFile(path, text);
    return { file: path, path };
  };

test("the app's server: each failing case is caught, each control passes", async () => {
  await inFolder(async (base) => {
    const designs = join(base, "designs");
    const host = await startAppHost(
      {
        version: "0.1.0",
        port: 0,
        assets: join(base, "assets"),
        fonts: join(base, "fonts"),
        thumbnails: join(base, "thumbnails"),
        record: join(base, "projects.json"),
        folder: designs,
      },
      {
        renderer: NO_RENDERS,
        shrink: nothing,
        trash: async () => {},
        show: async () => {},
        settle: nothing,
        resume() {},
        closed() {},
        report() {},
      },
      {
        // A slow disk: what is read right after an answer is not there yet.
        writeFile: async (...write) => {
          await Bun.sleep(150);
          return writeDesignFile(...write);
        },
      },
    );
    try {
      const url = `${host.origin}/mcp`;
      const results = await replayRequests({
        url,
        renders: false,
        open: async (name, text) => {
          const design = await writeIn(designs)(name, text);
          await host.workspace.app.open(design.path);
          return design;
        },
        async edit(edit) {
          const document = host.workspace.service.at(edit.file);
          expect(await document?.human.execute("setStyles", styles(edit))).toMatchObject({
            ok: true,
          });
        },
      });
      expect(problems(results)).toEqual([]);
      expect(caught(results)).toEqual(CAUGHT);
      expect(results).toHaveLength(8);
    } finally {
      const ended = await host.quit([]);
      if (!ended.ok) await host.quit(ended.unsaved);
    }
  });
}, 60_000);

test("the server of another machine: the same, and what the agent does once its access ended", async () => {
  const remote = await startRemote();
  try {
    const { shop } = remote.projects;
    const { token, principal } = remote.token("agent", REPLAY_AGENT, { shop: "write" });
    const person = remote.token("person", "Person", { shop: "write" });
    const looking = await remote.agent(
      remote.token("agent", "l", { shop: "read" }).token,
      shop,
      "l",
    );
    const views = new Map<string, SyncClient>();
    const results = await replayRequests({
      url: remote.mcp(shop),
      headers: { authorization: `Bearer ${token}` },
      renders: false,
      async open(name, text) {
        const { path } = await writeIn(remote.folder("shop"))(name, text);
        const { files } = output(await looking.call("list_files", { query: name })) as {
          files: { path: string }[];
        };
        const file = files[0]!.path;
        const view = remote.view(person.token, shop, file);
        await until(() => view.status.state === "live");
        views.set(file, view);
        return { file, path };
      },
      async edit(edit) {
        const view = views.get(edit.file);
        expect(await view?.execute("setStyles", styles(edit))).toMatchObject({ ok: true });
      },
      access: {
        take: async () => void remote.store.grant(principal, shop, "read"),
        give: async () => void remote.store.grant(principal, shop, "write"),
      },
    });
    expect(problems(results)).toEqual([]);
    expect(caught(results)).toEqual({
      ...CAUGHT,
      permission: expect.stringMatching(/^read-only: /),
    });
    expect(results).toHaveLength(10);
  } finally {
    await remote.close();
  }
}, 60_000);

test("a host that loses what it should keep fails the replay", async () => {
  await inFolder(async (base) => {
    const designs = join(base, "designs");
    const service = await serve({
      folder: designs,
      port: 0,
      assets: join(base, "assets"),
      fonts: join(base, "fonts"),
      renderer: NO_RENDERS,
      // Says that it saved, and did not.
      files: { writeFile: async () => ({ ok: true }) },
    });
    if (!service.ok) throw new Error(service.message);
    try {
      const results = await replayRequests({
        url: service.url,
        renders: false,
        open: writeIn(designs),
        // Nobody to edit: the cases that need them end at once.
        edit: () => Promise.reject(new Error("No one is there.")),
      });
      const passed = results.filter(({ problem }) => problem === undefined);
      expect(passed).toEqual([]);
      expect(problems(results)[0]?.problem).toContain("could not be saved");
    } finally {
      await service.close();
    }
  });
}, 60_000);
