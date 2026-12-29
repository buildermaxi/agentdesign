// `export_file` (#5) over the MCP, with a fake renderer and a disk that is a map: what is asked of
// the two, and what is refused before anything renders. The files themselves, of real renderers:
// `packages/server/tests/smoke/serve.ts` and `packages/desktop/tests/smoke/export.ts`.

import { afterEach, describe, expect, test } from "bun:test";
import { type ExportFiles, fileFailure } from "../src/index.ts";
import {
  type Connection,
  connect,
  FAKE_PDF,
  FAKE_PNG,
  fakeFiles,
  fakeRenderer,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

/** Artboards "Phone" and "Tablet", and "Title", a text of the first. */
async function fixture({
  taken = [],
  files,
  renderer = fakeRenderer(),
}: {
  taken?: readonly string[];
  files?: ExportFiles;
  renderer?: ReturnType<typeof fakeRenderer>;
} = {}) {
  const disk = fakeFiles(taken);
  const { host, session } = memoryFixture();
  const connection = await connect(host, {
    renderer: renderer.renderer,
    files: files ?? disk.files,
  });
  open.push(connection);
  const { call } = connection;
  const { pageId } = output<{ pageId: string }>(await call("create_page", { name: "Home" }));
  const board = async (name: string) =>
    output<{ nodeId: string }>(
      await call("create_artboard", { pageId, name, width: 390, height: 844 }),
    ).nodeId;
  const phone = await board("Phone");
  const tablet = await board("Tablet");
  await call("insert_html", { parent: phone, html: "<h1>Title</h1>" });
  const title = Object.keys(session.document.nodes).find(
    (id) => session.document.nodes[id]?.type === "Text",
  ) as string;
  const exported = (args: Record<string, unknown>) => call("export_file", args);
  return { ...renderer, written: disk.written, call, exported, phone, tablet, title, session };
}

describe("an image", () => {
  test("is the node at the scale asked, and the answer says its size in pixels", async () => {
    const f = await fixture();
    const done = await f.exported({
      nodeIds: [f.phone],
      path: "/work/a.png",
      format: "png",
      scale: 2,
    });
    expect(output<Record<string, unknown>>(done)).toEqual({
      path: "/work/a.png",
      bytes: FAKE_PNG.byteLength,
      width: 780,
      height: 1688,
    });
    expect(f.written.get("/work/a.png")).toEqual(FAKE_PNG);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]).toMatchObject({ nodeId: f.phone, scale: 2, format: "png" });
    // Never fitted: the file has the size asked, or there is none.
    expect(f.requests[0]).not.toHaveProperty("maxSize");
  });

  test.each([
    ["png", "/work/a.png", "transparent"],
    ["webp", "/work/a.WEBP", "transparent"],
    ["jpeg", "/work/a.jpg", "white"],
    ["jpeg", "/work/a.jpeg", "white"],
  ])("a %s at %s is on a %s background", async (format, path, background) => {
    const f = await fixture();
    output(await f.exported({ nodeIds: [f.title], path, format }));
    expect(f.requests[0]).toMatchObject({ format, background, scale: 1 });
    expect([...f.written.keys()]).toEqual([path]);
  });

  test("holds one node", async () => {
    const f = await fixture();
    const nodeIds = [f.phone, f.tablet];
    const error = toolError(await f.exported({ nodeIds, path: "/work/a.png", format: "png" }));
    expect(error).toMatchObject({ kind: "read", reason: "one-node" });
    expect(error.message).toContain("`pdf`");
    expect([f.requests, [...f.written.keys()]]).toEqual([[], []]);
  });
});

describe("a PDF", () => {
  test("has a page for each node, in the order asked, named as its file", async () => {
    const f = await fixture();
    const nodeIds = [f.tablet, f.title, f.phone];
    const path = "/work/A & B.pdf";
    const done = output<{ pages: unknown[] }>(await f.exported({ nodeIds, path, format: "pdf" }));
    expect(done.pages).toHaveLength(3);
    expect(done).not.toHaveProperty("width");
    expect(f.written.get(path)).toEqual(FAKE_PDF);
    expect(f.prints).toHaveLength(1);
    expect(f.prints[0]?.sheets.map(({ nodeId }) => nodeId)).toEqual(nodeIds);
    expect(f.prints[0]?.html).toContain("<title>A &amp; B</title>");
    expect(f.requests).toEqual([]);
  });
});

test("what a PDF cannot hold is said, with its nodes, and an image holds it", async () => {
  const f = await fixture();
  const styled = await f.call("set_styles", {
    nodeIds: [f.title],
    declarations: [{ property: "backdrop-filter", value: "blur(8px)" }],
  });
  expect(styled.isError).not.toBe(true);
  const nodeIds = [f.phone];
  const pdf = await f.exported({ nodeIds, path: "/work/a.pdf", format: "pdf" });
  expect(output<{ diagnostics: unknown }>(pdf).diagnostics).toMatchObject([
    { reason: "not-in-pdf", property: "backdrop-filter", nodeIds: [f.title] },
  ]);
  const png = await f.exported({ nodeIds, path: "/work/a.png", format: "png" });
  expect(output(png)).not.toHaveProperty("diagnostics");
});

describe("what is refused writes nothing, and renders nothing", () => {
  test.each([
    ["a relative path", { path: "a.png" }, "invalid-path"],
    ["the extension of another format", { path: "/work/a.pdf" }, "invalid-path"],
    ["a design", { path: "/work/a.opendesign", overwrite: true }, "invalid-path"],
    ["a name that is only an extension", { path: "/work/.png" }, "invalid-path"],
    ["a file that is there", { path: "/work/taken.png" }, "already-exists"],
  ])("%s", async (_, args, reason) => {
    const f = await fixture({ taken: ["/work/taken.png"] });
    const error = toolError(await f.exported({ nodeIds: [f.phone], format: "png", ...args }));
    expect(error).toMatchObject({ kind: "file", reason });
    expect(f.requests).toEqual([]);
    expect([...f.written]).toEqual([["/work/taken.png", new Uint8Array()]]);
  });

  test("a node that is not there, and a mode", async () => {
    const f = await fixture();
    for (const format of ["png", "pdf"]) {
      const path = `/work/a.${format}`;
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      const gone = toolError(await f.exported({ nodeIds: ["nope"], path, format }));
      expect(gone).toMatchObject({ kind: "read", reason: "unknown-node" });
      // oxlint-disable-next-line no-await-in-loop -- the same
      const mode = await f.exported({ nodeIds: [f.phone], path, format, mode: "nope" });
      expect(toolError(mode)).toMatchObject({ kind: "read", reason: "unknown-mode" });
    }
    expect([f.requests, f.prints, [...f.written]]).toEqual([[], [], []]);
  });

  test("a link whose file is of another kind", async () => {
    const f = await fixture({
      files: {
        place: async () => ({ ok: true, path: "/work/a.opendesign" }),
        write: async () => {
          throw new Error("It was written.");
        },
      },
    });
    const error = toolError(
      await f.exported({ nodeIds: [f.phone], path: "/a.png", format: "png", overwrite: true }),
    );
    expect(error).toMatchObject({ kind: "file", reason: "invalid-path" });
    expect(f.requests).toEqual([]);
  });
});

test("`overwrite` replaces the file that is there", async () => {
  const f = await fixture({ taken: ["/work/a.png"] });
  output(
    await f.exported({ nodeIds: [f.phone], path: "/work/a.png", format: "png", overwrite: true }),
  );
  expect(f.written.get("/work/a.png")).toEqual(FAKE_PNG);
});

test("a render or a write that fails says why, and the design is as it was", async () => {
  const late = fakeRenderer(() => ({ ok: false, reason: "too-large", message: "Too large." }));
  const f = await fixture({ renderer: late });
  const before = JSON.stringify(f.session.document);
  const asked = { path: "/work/a.png", format: "png" };
  expect(toolError(await f.exported({ nodeIds: [f.phone], ...asked }))).toMatchObject({
    kind: "render",
    reason: "too-large",
    message: "Too large.",
  });
  expect(f.written.size).toBe(0);
  expect(JSON.stringify(f.session.document)).toBe(before);

  const full = await fixture({
    files: {
      place: async (path) => ({ ok: true, path }),
      write: async () => fileFailure("write-failed", "The disk is full."),
    },
  });
  expect(toolError(await full.exported({ nodeIds: [full.phone], ...asked }))).toMatchObject({
    kind: "file",
    reason: "write-failed",
    message: "The disk is full.",
  });
});
