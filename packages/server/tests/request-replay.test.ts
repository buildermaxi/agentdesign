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
import { type AppHostTests, startAppHost } from "../src/app-host.ts";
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
  "unrelated edits": expect.stringContaining("opacity"),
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

/** The request replayed on the app's server. `tests`: how it reads, writes and waits. */
async function playOnApp(
  tests: AppHostTests,
  person: {
    styles?: typeof styles;
    /** How long they take, the agent listening meanwhile. */
    after?: (edit: PersonEdit) => number;
    patienceMs?: number;
    /** How long a save is waited for. */
    saveMs?: number;
  } = {},
): Promise<ReplayResult[]> {
  let results: ReplayResult[] = [];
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
        agentOpened: async () => {},
        settle: nothing,
        resume() {},
        closed() {},
        report() {},
      },
      tests,
    );
    try {
      results = await replayRequests({
        url: `${host.origin}/mcp`,
        renders: false,
        ...(person.patienceMs === undefined ? {} : { patienceMs: person.patienceMs }),
        ...(person.saveMs === undefined ? {} : { saveMs: person.saveMs }),
        open: async (name, text) => {
          const design = await writeIn(designs)(name, text);
          await host.workspace.app.open(design.path);
          return design;
        },
        async edit(edit) {
          const input = (person.styles ?? styles)(edit);
          const document = host.workspace.service.at(edit.file);
          const made = Bun.sleep(person.after?.(edit) ?? 0).then(() =>
            document?.human.execute("setStyles", input),
          );
          if (person.after === undefined) expect(await made).toMatchObject({ ok: true });
        },
      });
    } finally {
      const ended = await host.quit([]);
      if (!ended.ok) await host.quit(ended.unsaved);
    }
  });
  return results;
}

/** A disk that takes `ms` more for each file. */
const slowly =
  (ms: number): typeof writeDesignFile =>
  async (...write) => {
    await Bun.sleep(ms);
    return writeDesignFile(...write);
  };

test("the app's server: each failing case is caught, each control passes", async () => {
  const results = await playOnApp({
    // What is read right after an answer is not there yet.
    writeFile: slowly(150),
  });
  expect(problems(results)).toEqual([]);
  expect(caught(results)).toEqual(CAUGHT);
  expect(results).toHaveLength(8);
}, 60_000);

const failed = (results: readonly ReplayResult[]) =>
  problems(results).map(({ about, kind }) => `${about}, ${kind}`);

/** What the agent writes too: lost, and nothing would say so. */
const other: typeof styles = ({ nodeId }) => ({
  nodeIds: [nodeId],
  declarations: [{ property: "padding-left", value: "12px" }],
});

test("a person who edits something else is waited for, and no case passes on it", async () => {
  const results = await playOnApp(
    // Slower than the person's patience, as a busy machine may be: no save is cut short by it (#131).
    { writeFile: slowly(500) },
    { styles: other, patienceMs: 250 },
  );
  expect(failed(results)).toEqual([
    "stale state, failing case",
    "unrelated edits, control",
    "unrelated edits, failing case",
    "narrow undo, control",
    "narrow undo, failing case",
  ]);
}, 60_000);

test("a reply saved with other words is seen", async () => {
  const results = await playOnApp(
    {
      writeFile: (path, text, how) =>
        writeDesignFile(path, text.replace("Done: 24px", "WRONG: 9px"), how),
    },
    { saveMs: 1000 },
  );
  expect(failed(results)).toContain("saved content, control");
}, 60_000);

test("a person may take longer than a transaction lasts unused", async () => {
  const results = await playOnApp(
    { transactions: { idleMs: 2000 } },
    { after: ({ layer }) => (layer === "Note" ? 3500 : 0) },
  );
  expect(problems(results)).toEqual([]);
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
      url: remote.mcp,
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
