import { hostListPath, imagePath } from "@opendesign/core";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONTENT_SECURITY_POLICY,
  documentUrl,
  placeOrigin,
  RENDERER_ORIGIN,
  rendererHandler,
} from "../src/renderer-protocol.ts";

let folder: string;
let given: { status: number; type: string; bytes: Uint8Array };
let asked: string[];
let reached: boolean;
let handle: (request: Request) => Promise<Response>;

beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-renderer-"));
  await fs.mkdir(join(folder, "renderer"));
  await fs.writeFile(join(folder, "renderer/index.html"), "<p>page</p>");
  await fs.writeFile(join(folder, "renderer/renderer.woff2"), "font");
  await fs.writeFile(join(folder, "renderer/notes.txt"), "notes");
  await fs.writeFile(join(folder, "secret.html"), "secret");
  given = { status: 200, type: "image/png", bytes: new Uint8Array([1, 2]) };
  [asked, reached] = [[], true];
  const server = {
    async get(target: string) {
      asked.push(target);
      return given;
    },
  };
  handle = rendererHandler(join(folder, "renderer"), () => (reached ? server : null));
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

const get = (target: string, init?: RequestInit) =>
  handle(new Request(`${RENDERER_ORIGIN}${target}`, init));
const IMAGE = imagePath(
  { environment: "e", document: "a5b7bbf4-8a17-49f1-ae1e-b2f3c10321e7", generation: 1, view: "v" },
  "ab".repeat(32),
);

test("the renderer's files are served with its policy, and nothing beside them", async () => {
  const page = await get("/index.html?document");
  expect(await page.text()).toBe("<p>page</p>");
  expect(page.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
  expect(page.headers.get("x-content-type-options")).toBe("nosniff");
  const font = await get("/renderer.woff2");
  expect([font.status, font.headers.get("content-type")]).toEqual([200, "font/woff2"]);
  for (const target of ["/", "/notes.txt", "/none.html", "/..%2Fsecret.html", "/%E0%A4%A"]) {
    // oxlint-disable-next-line no-await-in-loop -- a few requests
    expect((await get(target)).status).toBe(404);
  }
  expect((await handle(new Request("app://other/index.html"))).status).toBe(404);
  expect(asked).toEqual([]);
});

test("what a view shows and the lists come from the server, read only", async () => {
  const image = await get(IMAGE);
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
  expect(image.headers.get("content-type")).toBe("image/png");
  given = { ...given, type: "application/json" };
  expect((await get(hostListPath("files"))).status).toBe(200);
  expect(asked).toEqual([IMAGE, hostListPath("files")]);
  expect((await get(IMAGE, { method: "POST" })).status).toBe(405);
  // The actions, the MCP and the identity are no page's.
  for (const target of ["/sync/actions/trash", "/sync/host", "/mcp"]) {
    // oxlint-disable-next-line no-await-in-loop -- a few requests
    expect((await get(target)).status).toBe(404);
  }
  expect(asked).toHaveLength(2);
});

test("a server gives no script, style or page, whatever it says", async () => {
  for (const type of ["text/html", "text/javascript", "text/css", "image/svg+xml", ""]) {
    given = { ...given, type };
    // oxlint-disable-next-line no-await-in-loop -- a few requests
    expect((await get(IMAGE)).status).toBe(502);
  }
  // Its words of a failure are text, under the page's own policy.
  given = { status: 404, type: "text/html", bytes: Buffer.from("<script>1</script>") };
  const refused = await get(IMAGE);
  expect(refused.status).toBe(404);
  expect(refused.headers.get("content-type")).toBe("text/plain");
  expect(refused.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
});

test("with no server, or one that fails, the page is told so", async () => {
  reached = false;
  expect((await get(IMAGE)).status).toBe(503);
  handle = rendererHandler(folder, () => ({ get: () => Promise.reject(new Error("cut")) }));
  expect((await get(IMAGE)).status).toBe(503);
});

// A page names its server by nothing it could get wrong: its own address says it (#108).
test("what a page asks for goes to the server of its place, the window's own to that of Home", async () => {
  const from = (name: string) => ({
    get: async (target: string) => {
      asked.push(`${name} ${target}`);
      return given;
    },
  });
  const places = new Map([
    [1, from("local")],
    [2, from("shop")],
  ]);
  handle = rendererHandler(join(folder, "renderer"), (place) =>
    place === null ? from("home") : (places.get(place) ?? null),
  );
  const of = (origin: string) => handle(new Request(origin + IMAGE)).then(({ status }) => status);
  expect(await of(placeOrigin(1))).toBe(200);
  expect(await of(placeOrigin(2))).toBe(200);
  expect(await of(RENDERER_ORIGIN)).toBe(200);
  expect(asked).toEqual([`local ${IMAGE}`, `shop ${IMAGE}`, `home ${IMAGE}`]);
  // One that was left has no server any more, and no page comes from another host.
  expect(await of(placeOrigin(3))).toBe(503);
  for (const host of ["place-0", "place-", "place-01", "place-1.example", "renderer.place-1"]) {
    // oxlint-disable-next-line no-await-in-loop -- a few requests
    expect(await of(`app://${host}`)).toBe(404);
  }
  expect(asked).toHaveLength(3);
  expect((await handle(new Request(documentUrl(2)))).status).toBe(200);
  // The policy names no other origin than the page's own.
  expect(CONTENT_SECURITY_POLICY).not.toContain("app:");
});
