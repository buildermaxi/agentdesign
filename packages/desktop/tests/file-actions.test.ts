import type { ExportRequest } from "@opendesign/core";
import type { ActionFailure, HostAction } from "@opendesign/server";
import { describe, expect, test } from "bun:test";
import { createFileActions, type RunAction } from "../src/file-actions.ts";
import type { Tab } from "../src/tabs.ts";

const failed = (message: string): ActionFailure => ({ ok: false, reason: "failed", message });

/** One tab, on `/d/a.opendesign`; each answer of `answers` is given once, else the action works. */
function harness(answers: Partial<Record<HostAction, unknown[]>> = {}) {
  const tab: Tab = {
    id: 1,
    document: "doc",
    path: "/d/a.opendesign",
    unsaved: false,
    agents: [],
    page: null,
  };
  const asked: [string, unknown][] = [];
  const opened: string[] = [];
  const suggestions: string[] = [];
  let status: string | null = null;
  /** What the page would lose, and what the dialogs give. */
  const person = { lost: null as string | null, picked: null as string | null };
  return Object.assign(person, {
    asked,
    opened,
    suggestions,
    status: () => status,
    actions: createFileActions({
      tabs: {
        active: tab,
        list: () => [tab],
        settled: async () => person.lost,
        open: async (path) => {
          opened.push(path);
          return true;
        },
      },
      act: (async (action, input) => {
        asked.push([action, input]);
        return answers[action]?.shift() ?? { ok: true, path: "/d/a.opendesign", missing: [] };
      }) as RunAction,
      choosePath: async (suggested, title) => {
        suggestions.push(`${title}: ${suggested}`);
        return person.picked;
      },
      chooseBundlePath: async (suggested) => {
        suggestions.push(suggested);
        return person.picked;
      },
      chooseExportPath: async (suggested, format) => {
        suggestions.push(`${format}: ${suggested}`);
        return person.picked;
      },
      chooseExportFolder: async (current) => {
        suggestions.push(`folder: ${current}`);
        return person.picked;
      },
      chooseDesignPath: async (suggested) => {
        suggestions.push(suggested);
        return person.picked;
      },
      isBundle: (path) => path.endsWith(".zip"),
      report(message) {
        status = message;
        return () => {
          if (status === message) status = null;
        };
      },
    }),
  });
}

describe("Rename", () => {
  test("asks for the name; a refusal shows until the next outcome", async () => {
    const h = harness({ rename: [failed("b.opendesign exists already.")] });
    await h.actions.rename(1, "b");
    expect(h.asked).toEqual([["rename", { document: "doc", name: "b" }]]);
    expect(h.status()).toBe("Could not rename a.opendesign: b.opendesign exists already.");
    await h.actions.rename(1, "c");
    expect(h.status()).toBeNull();
    await h.actions.rename(2, "c");
    expect(h.asked).toHaveLength(2);
  });
});

describe("Move to…", () => {
  test("goes where the dialog says, over a file it asked about", async () => {
    const h = harness({ move: [failed("The disk is full.")] });
    h.picked = "/e/b.opendesign";
    await h.actions.moveTo();
    expect(h.suggestions).toEqual(["Move to: /d/a.opendesign"]);
    expect(h.asked).toEqual([["move", { document: "doc", to: "/e/b.opendesign", replace: true }]]);
    expect(h.status()).toBe("Could not move a.opendesign: The disk is full.");
  });

  test("a name typed without the extension gets it, and never replaces that file", async () => {
    const h = harness();
    for (const [picked, to] of [
      ["/e/b", "/e/b.opendesign"],
      ["/e/.opendesign", "/e/.opendesign.opendesign"],
    ] as const) {
      h.picked = picked;
      // oxlint-disable-next-line no-await-in-loop -- one dialog, then the next
      await h.actions.moveTo();
      expect(h.asked.at(-1)).toEqual(["move", { document: "doc", to, replace: false }]);
    }
  });

  test("canceled, nothing is asked", async () => {
    const h = harness();
    await h.actions.moveTo();
    await h.actions.saveCopy();
    expect(h.asked).toEqual([]);
  });
});

describe("Save a Copy…", () => {
  test("suggests a name beside it, and copies what is typed in the page too", async () => {
    const h = harness();
    h.picked = "/e/b.opendesign";
    await h.actions.saveCopy();
    expect(h.suggestions).toEqual(["Save a Copy: /d/a copy.opendesign"]);
    expect(h.asked).toEqual([["copy", { document: "doc", to: "/e/b.opendesign", replace: true }]]);
    h.lost = "the server did not take a change of yours";
    await h.actions.saveCopy();
    expect(h.asked).toHaveLength(1);
    expect(h.status()).toBe(
      "Could not copy a.opendesign: the server did not take a change of yours.",
    );
  });
});

describe("Export Bundle…", () => {
  test("what is not on the disk is said before the dialog", async () => {
    const h = harness({ save: [failed("the last changes are not on disk (full).")] });
    await h.actions.exportBundle();
    expect(h.suggestions).toEqual([]);
    expect(h.status()).toBe("Could not export a bundle: the last changes are not on disk (full).");
  });

  test("goes where the dialog says; the images it lacks are named", async () => {
    const missing = ["ab".repeat(32), "cd".repeat(32)];
    const h = harness({ export: [{ ok: true, path: "/e/b.opendesign.zip", missing }] });
    h.picked = "/e/b.opendesign.zip";
    await h.actions.exportBundle();
    expect(h.suggestions).toEqual(["/d/a.opendesign.zip"]);
    expect(h.asked.map(([action]) => action)).toEqual(["save", "export"]);
    expect(h.status()).toContain("without 2 images");
    expect(h.status()).toContain("abababababab, cdcdcdcdcdcd");
    await h.actions.exportBundle();
    expect(h.status()).toBeNull();
  });
});

describe("opening", () => {
  test("a design opens; a bundle is extracted first, where nothing is", async () => {
    const taken = {
      ok: false,
      reason: "taken",
      suggested: "/d/b.opendesign",
      problem: "b.opendesign exists already.",
      message: "Not opened.",
    };
    const h = harness({ extract: [taken, taken, { ok: true, path: "/e/c.opendesign" }] });
    expect(await h.actions.open("/d/a.opendesign")).toBe(true);
    h.picked = "/e/c.opendesign";
    expect(await h.actions.open("/d/b.opendesign.zip")).toBe(true);
    expect(h.opened).toEqual(["/d/a.opendesign", "/e/c.opendesign"]);
    expect(h.asked.map(([, input]) => input)).toEqual(
      [null, "/e/c.opendesign", "/e/c.opendesign"].map((to) => ({
        bundle: "/d/b.opendesign.zip",
        to,
      })),
    );
    expect(h.status()).toBeNull();
  });

  test("canceled, or not a bundle: why, and nothing opens", async () => {
    const taken = {
      ok: false,
      reason: "taken",
      suggested: "/d/b.opendesign",
      problem: "b.opendesign exists already.",
      message: "Not opened.",
    };
    const h = harness({ extract: [taken, failed("It is no zip.")] });
    expect(await h.actions.open("/d/b.opendesign.zip")).toBe(false);
    expect(h.status()).toBe("Not opened.");
    expect(await h.actions.open("/d/b.opendesign.zip")).toBe(false);
    expect(h.status()).toBe("Could not open the bundle b.opendesign.zip: It is no zip.");
    expect(h.opened).toEqual([]);
  });
});

const sent = (h: ReturnType<typeof harness>) =>
  h.asked.map(([, input]) => {
    const { nodes: ids, to, replace } = input as { nodes: string[]; to: string; replace: boolean };
    return [ids.join(), to, replace];
  });

describe("Export…", () => {
  const taken: ActionFailure = { ok: false, reason: "already-exists", message: "`x` exists." };
  const nodes = [
    { id: "n1", name: "Home" },
    { id: "n2", name: "a/b: c" },
    { id: "n3", name: "Home" },
  ];
  const [home, odd] = nodes as [(typeof nodes)[0], (typeof nodes)[0]];
  const png: ExportRequest = { nodes: [home], format: "png", scale: 2, mode: "dark" };

  test("one node goes where the dialog says, over a file it asked about", async () => {
    const h = harness();
    h.picked = "/e/x.PNG";
    expect(await h.actions.exportNodes(1, png)).toEqual({ ok: true });
    expect(h.suggestions).toEqual(["png: /d/Home.png"]);
    const input = { document: "doc", nodes: ["n1"], to: "/e/x.PNG", format: "png", scale: 2 };
    expect(h.asked).toEqual([["export-nodes", { ...input, mode: "dark", replace: true }]]);
  });

  test("the name suggested is one a file may have, and several pages take the design's", async () => {
    const h = harness();
    await h.actions.exportNodes(1, { ...png, nodes: [odd], format: "jpeg" });
    await h.actions.exportNodes(1, { ...png, nodes: [odd], format: "pdf" });
    await h.actions.exportNodes(1, { ...png, nodes, format: "pdf" });
    expect(h.suggestions).toEqual(["jpeg: /d/a-b- c.jpg", "pdf: /d/a-b- c.pdf", "pdf: /d/a.pdf"]);
  });

  test("a name typed without the extension gets it, and never replaces that file", async () => {
    const h = harness({ "export-nodes": [taken] });
    h.picked = "/e/v1.0";
    expect(await h.actions.exportNodes(1, { ...png, nodes, format: "pdf" })).toEqual({
      ok: false,
      reason: "failed",
      message: "v1.0.pdf already exists.",
    });
    expect(sent(h)).toEqual([["n1,n2,n3", "/e/v1.0.pdf", false]]);
  });

  test("several images go in a folder, each to a name that is free", async () => {
    const h = harness({ "export-nodes": [taken, { ok: true }, { ok: true }, taken, taken] });
    h.picked = "/e";
    expect(await h.actions.exportNodes(1, { ...png, nodes })).toEqual({ ok: true });
    expect(h.suggestions).toEqual(["folder: /d"]);
    expect(sent(h)).toEqual([
      ["n1", "/e/Home.png", false],
      ["n1", "/e/Home 2.png", false],
      ["n2", "/e/a-b- c.png", false],
      ["n3", "/e/Home.png", false],
      ["n3", "/e/Home 2.png", false],
      ["n3", "/e/Home 3.png", false],
    ]);
  });

  test("one of several that fails ends it, and says how many were written", async () => {
    const h = harness({ "export-nodes": [{ ok: true }, failed("The disk is full.")] });
    h.picked = "/e";
    expect(await h.actions.exportNodes(1, { ...png, nodes })).toEqual({
      ok: false,
      reason: "failed",
      message: "“a/b: c” was not exported: The disk is full. 1 of 3 were exported before it.",
    });
    expect(h.asked).toHaveLength(2);
  });

  test("nothing is written when it is canceled, or when a change of the person is not there", async () => {
    const h = harness();
    for (const asked of [png, { ...png, nodes }]) {
      h.picked = null;
      h.lost = null;
      // oxlint-disable-next-line no-await-in-loop -- one dialog, then the next
      expect(await h.actions.exportNodes(1, asked)).toMatchObject({ reason: "canceled" });
      h.picked = "/e/x.png";
      h.lost = "the server did not take a change of yours";
      // oxlint-disable-next-line no-await-in-loop -- the same
      expect(await h.actions.exportNodes(1, asked)).toMatchObject({
        reason: "failed",
        message: "the server did not take a change of yours.",
      });
    }
    expect(await h.actions.exportNodes(9, png)).toMatchObject({ reason: "failed" });
    expect(h.asked).toEqual([]);
  });
});
