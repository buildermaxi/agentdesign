// What the headless Chromium of the server may reach, how much it may take, and what is left when
// it dies (#264), with the real browser. Part of `bun run smoke:serve`.

import type { CaptureRequest } from "@opendesign/mcp";
import { decodePng, sha256 } from "@opendesign/mcp";
import { connectAgent, encodePng } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ChromiumOptions,
  type ChromiumRenderer,
  createChromiumRenderer,
} from "../../src/chromium.ts";
import { NO_RESOURCES, type RenderResources } from "../../src/library.ts";
import { serve } from "../../src/serve.ts";

/** 1 by 1, red. */
const RED = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const HASH = sha256(RED);
const OTHER = "0c".repeat(32);

let renderer: ChromiumRenderer;
const use = (options: ChromiumOptions) => (renderer = createChromiumRenderer(options));
afterEach(() => renderer.close());

/** A page whose node is 20 by 10 and green, with `inside` in it and `head` before it. */
const request = (inside = "", { head = "", assets = [] as string[] } = {}): CaptureRequest => ({
  html:
    `<!doctype html><html><head><link rel="stylesheet" href="/fonts.css">${head}</head>` +
    `<body style="margin: 0"><div data-od-id="box" style="width: 20px; height: 10px; ` +
    `overflow: hidden; background-color: #00ff00">${inside}</div></body></html>`,
  assets,
  nodeId: "box",
  scale: 1,
  background: "white",
});
const picture = (hash: string) =>
  `<img src="asset://${hash}" style="display: block; width: 20px; height: 10px">`;

/** The color of the node's middle in its capture. */
async function colorOf(asked: CaptureRequest): Promise<number[]> {
  const shot = await renderer.capture(asked);
  if (!shot.ok) throw new Error(shot.message);
  const bitmap = decodePng(shot.bytes);
  if (bitmap === undefined) throw new Error("Not a PNG.");
  expect([bitmap.width, bitmap.height]).toEqual([20, 10]);
  const at = (5 * 20 + 10) * 4;
  return [...bitmap.data.subarray(at, at + 3)];
}
const GREEN = [0, 255, 0];

/** Resources whose image never comes; `asked` once a page waits for it. */
function stalled(): { resources: RenderResources; asked: Promise<void> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  const image = (hash: string) => {
    if (hash === HASH) return Promise.resolve({ type: "image/png" as const, bytes: RED });
    resolve();
    return new Promise<never>(() => undefined);
  };
  return { resources: { ...NO_RESOURCES, image }, asked: promise };
}

type Process = { pid: number; args: string };

/** The processes this one started, and those they started. */
async function descendants(): Promise<Process[]> {
  const listed = await new Response(
    Bun.spawn(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="]).stdout,
  ).text();
  const all = listed.split("\n").flatMap((line) => {
    const [, pid, parent, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line) ?? [];
    return args === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), args }];
  });
  const found: Process[] = [];
  let parents = new Set([process.pid]);
  while (parents.size > 0) {
    const children = all.filter(({ parent }) => parents.has(parent));
    found.push(...children);
    parents = new Set(children.map(({ pid }) => pid));
  }
  return found;
}
const renderers = async () =>
  (await descendants()).filter(({ args }) => args.includes("--type=renderer"));
const browsers = async () =>
  (await descendants()).filter(
    ({ args }) => args.includes("--remote-debugging-pipe") && !args.includes("--type="),
  );

test("a page shows the images its request names and the cached fonts, and nothing else of the library", async () => {
  const asked: string[] = [];
  const font = new Uint8Array(
    await Bun.file(join(import.meta.dir, "../fixtures/fonts/Redacted-Regular.ttf")).arrayBuffer(),
  );
  const face = { weight: 400, style: "normal", hash: sha256(font), type: "font/ttf" } as const;
  use({
    resources: {
      image: async (hash) => {
        asked.push(hash);
        return { type: "image/png", bytes: RED };
      },
      families: async () => [{ family: "Redacted", faces: [face] }],
      font: async (hash) => (hash === face.hash ? font : null),
    },
  });
  expect(await colorOf(request(picture(HASH), { assets: [HASH] }))).toEqual([255, 0, 0]);
  expect(asked).toEqual([HASH]);
  // Another image of the library, of another project for instance: refused before it is looked up.
  expect(await colorOf(request(picture(OTHER), { assets: [HASH] }))).toEqual(GREEN);
  const css = `<div style="height: 10px; background-image: url(asset://${OTHER})"></div>`;
  expect(await colorOf(request(css, { assets: [HASH] }))).toEqual(GREEN);
  expect(asked).toEqual([HASH]);

  const width = async (family: string) => {
    const { html, assets } = request(
      `<span data-od-id="text" style="font: 20px ${family}">Words</span>`,
    );
    const read = await renderer.measure({ html, assets, nodeIds: ["text"], properties: [] });
    if (!read.ok) throw new Error(read.message);
    return read.elements[0]?.box?.width;
  };
  expect(await width("Redacted, monospace")).not.toBe(await width("monospace"));
  expect(await width("Absent, monospace")).toBe(await width("monospace"));
});

/** A red PNG of `side` by `side` pixels, 3 bytes each: not compressed, so the file is that large. */
function largeRed(side: number): Uint8Array {
  const data = new Uint8Array(side * side * 4);
  for (let at = 0; at < data.length; at += 4) data.set([255, 0, 0, 255], at);
  return encodePng({ width: side, height: side, data }, { rgb: true, level: 0 });
}

test.each([
  ["slow to come", RED, 600],
  ["of 12 MB", largeRed(2000), 0],
])(
  "a background %s is in the capture, as an image is",
  async (_what, bytes, delay) => {
    const image = async () => {
      await Bun.sleep(delay);
      return { type: "image/png" as const, bytes };
    };
    use({ resources: { ...NO_RESOURCES, image } });
    const sized = "width: 20px; height: 10px; background-size: 100% 100%";
    const layers = `background-image: linear-gradient(transparent, transparent), url(asset://${HASH})`;
    const shown = [
      request(`<div style="${sized}; ${layers}"></div>`, { assets: [HASH] }),
      request(picture(HASH), { assets: [HASH] }),
    ];
    const colors: number[][] = [];
    for (const asked of [...shown, ...shown, ...shown]) {
      // oxlint-disable-next-line no-await-in-loop -- one render at a time
      colors.push(await colorOf(asked));
    }
    expect(colors).toEqual(colors.map(() => [255, 0, 0]));
  },
  60_000,
);

test("a page opens no connection, goes to no other page and runs no script", async () => {
  use({});
  let connections = 0;
  const network: Server = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => network.listen(0, "127.0.0.1", resolve));
  try {
    const address = network.address();
    if (address === null || typeof address === "string") throw new Error("No port.");
    const origin = `http://127.0.0.1:${address.port}`;
    const attempts: Record<string, CaptureRequest> = {
      image: request(`<img src="${origin}/a.png">`),
      "svg image": request(`<svg><image href="${origin}/a.png" width="9" height="9"/></svg>`),
      background: request(`<p style="background: url(${origin}/a.png)">a</p>`),
      frame: request(`<iframe src="${origin}/"></iframe><iframe src="/page.html"></iframe>`),
      object: request(`<object data="${origin}/"></object><embed src="${origin}/">`),
      stylesheet: request("", { head: `<link rel="stylesheet" href="${origin}/a.css">` }),
      import: request("", { head: `<style>@import "${origin}/a.css";</style>` }),
      font: request(`<p style="font-family: F">a</p>`, {
        head: `<style>@font-face { font-family: F; src: url(${origin}/f.woff2) }</style>`,
      }),
      hints: request("", {
        head: ["preconnect", "dns-prefetch", "prefetch", "preload", "prerender", "manifest"]
          .map((rel) => `<link rel="${rel}" as="image" href="${origin}/${rel}">`)
          .join(""),
      }),
      "a page elsewhere": request("", {
        head: `<meta http-equiv="refresh" content="0; url=${origin}/">`,
      }),
      "a file": request("", {
        head: `<meta http-equiv="refresh" content="0; url=file:///etc/passwd">`,
      }),
      "the page again": request("", {
        head: `<meta http-equiv="refresh" content="0; url=/page.html?again">`,
      }),
      script: request(
        `<script>document.querySelector("div").style.background = "red"</script>` +
          `<img src="x" onerror="this.parentNode.style.background = 'red'" hidden>`,
      ),
    };
    for (const [what, attempt] of Object.entries(attempts)) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, to know which one it was
      const shot = await renderer.capture(attempt);
      expect({ what, ok: shot.ok, connections }).toEqual({ what, ok: true, connections: 0 });
    }
    expect(await colorOf(attempts.script as CaptureRequest)).toEqual(GREEN);
    expect(await colorOf(attempts["a page elsewhere"] as CaptureRequest)).toEqual(GREEN);
  } finally {
    network.close();
  }
}, 60_000);

test("the browser runs in its sandbox", async () => {
  const { resources, asked } = stalled();
  use({ resources });
  const capture = renderer.capture(request(picture(OTHER), { assets: [OTHER] }));
  await asked;
  expect((await descendants()).filter(({ args }) => args.includes("--no-sandbox"))).toEqual([]);
  const pages = await renderers();
  expect(pages.length).toBeGreaterThan(0);
  if (platform() === "linux") {
    for (const { pid } of pages) {
      // oxlint-disable-next-line no-await-in-loop -- a file or two
      const status = await fs.readFile(`/proc/${pid}/status`, "utf8");
      // 2: system calls are filtered.
      expect(/^Seccomp:\s+(\d)/m.exec(status)?.[1]).toBe("2");
    }
  }
  await renderer.close();
  expect(await capture).toMatchObject({ ok: false, reason: "render-failed" });
});

test.each([
  ["the page's process", renderers],
  ["the browser", browsers],
])(
  "when %s is killed during a capture, it fails at once and the next one is made",
  async (_what, find) => {
    const { resources, asked } = stalled();
    use({ resources });
    const started = performance.now();
    const capture = renderer.capture(request(picture(OTHER), { assets: [OTHER] }));
    await asked;
    const killed = await find();
    expect(killed.length).toBeGreaterThan(0);
    for (const { pid } of killed) process.kill(pid, "SIGKILL");
    expect(await capture).toMatchObject({ ok: false, reason: "render-failed" });
    // Not at the end of its time, 20 s.
    expect(performance.now() - started).toBeLessThan(15_000);
    expect(await colorOf(request(picture(HASH), { assets: [HASH] }))).toEqual([255, 0, 0]);
  },
);

test("a browser that stops answering is killed at the end of the time, and replaced", async () => {
  use({ timeoutMs: 5_000 });
  expect(await colorOf(request())).toEqual(GREEN);
  const [stuck] = await browsers();
  if (stuck === undefined) throw new Error("No browser runs.");
  process.kill(stuck.pid, "SIGSTOP");
  expect(await renderer.capture(request())).toMatchObject({ ok: false, reason: "timeout" });
  expect(await colorOf(request())).toEqual(GREEN);
  expect((await browsers()).map(({ pid }) => pid)).not.toContain(stuck.pid);
});

test("past the renders that may wait, the next is refused, and there is room again after", async () => {
  const { resources, asked } = stalled();
  use({ resources, maxWaiting: 1 });
  const running = renderer.capture(request(picture(OTHER), { assets: [OTHER] }));
  await asked;
  const waiting = renderer.capture(request());
  expect(await renderer.capture(request())).toMatchObject({ ok: false, reason: "busy" });
  for (const { pid } of await renderers()) process.kill(pid, "SIGKILL");
  expect(await running).toMatchObject({ ok: false });
  expect(await waiting).toMatchObject({ ok: true });
  expect(await colorOf(request())).toEqual(GREEN);
});

test("a page that would load too much is not rendered", async () => {
  use({
    resources: { ...NO_RESOURCES, image: async () => ({ type: "image/png", bytes: RED }) },
    maxBytes: 1_000,
  });
  expect(await renderer.capture(request("", { assets: [] }))).toMatchObject({ ok: true });
  const many = Array.from({ length: 12 }, (_, i) => i.toString(16).padStart(64, "0"));
  const heavy = request(many.map(picture).join(""), { assets: many });
  expect(await renderer.capture(heavy)).toMatchObject({ ok: false, reason: "too-large" });
  expect(await colorOf(request())).toEqual(GREEN);
});

test("a background counts once in what a page may load, though it is read again to be waited for", async () => {
  const asked = request(
    `<div style="height: 10px; background-image: url(asset://${HASH})"></div>`,
    { assets: [HASH] },
  );
  const bytes = largeRed(100);
  const image = async () => ({ type: "image/png" as const, bytes });
  use({ resources: { ...NO_RESOURCES, image }, maxBytes: 1.5 * bytes.byteLength });
  expect(await colorOf(asked)).toEqual([255, 0, 0]);
});

test("a background that is not shown is not loaded, however large", async () => {
  let reads = 0;
  const bytes = largeRed(100);
  const image = async () => {
    reads++;
    return { type: "image/png" as const, bytes };
  };
  use({ resources: { ...NO_RESOURCES, image }, maxBytes: 20_000 });
  const background = `<p style="height: 10px; background-image: url(asset://${HASH})"></p>`;
  const hidden = request(`<div style="display: none">${background}</div>`, { assets: [HASH] });
  expect(await colorOf(hidden)).toEqual(GREEN);
  expect(reads).toBe(0);
  const shown = request(background, { assets: [HASH] });
  expect(await renderer.capture(shown)).toMatchObject({ ok: false, reason: "too-large" });
});

test("images are read one at a time, and no more once the render is over", async () => {
  let reading = 0;
  let most = 0;
  let reads = 0;
  const image = async () => {
    reads++;
    most = Math.max(most, ++reading);
    await Bun.sleep(5);
    reading--;
    return { type: "image/png" as const, bytes: RED };
  };
  const many = Array.from({ length: 200 }, (_, i) => i.toString(16).padStart(64, "0"));
  // The page alone is under the limit; it is past it after some of its images.
  const heavy = request(many.map((hash) => `<img src="asset://${hash}">`).join(""), {
    assets: many,
  });
  use({
    resources: { ...NO_RESOURCES, image },
    maxBytes: heavy.html.length + 10 * RED.byteLength + 1_000,
  });
  expect(await renderer.capture(heavy)).toMatchObject({ ok: false, reason: "too-large" });
  const before = reads;
  await Bun.sleep(100);
  expect({ most, reads }).toEqual({ most: 1, reads: before });
  expect(reads).toBeLessThan(many.length);
});

let folder: string;
beforeEach(async () => {
  folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-render-")));
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

test("a document is edited while its render runs, and after the renderer was killed", async () => {
  const { resources, asked } = stalled();
  const service = await serve({ folder, port: 0, renderer: use({ resources }) });
  if (!service.ok) throw new Error(service.message);
  const agent = await connectAgent(service.url, "smoke-agent");
  try {
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await agent.call(tool, args);
      if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
      return result.structuredContent as Record<string, string>;
    };
    const { pageId, path } = await call("create_file", { name: "card" });
    const size = { width: 100, height: 50 };
    const { nodeId } = await call("create_artboard", { pageId, name: "Board", ...size });
    await call("insert_html", { parent: nodeId, html: `<img src="asset://${OTHER}">` });

    const shot = agent.call("screenshot", { nodeId });
    await asked;
    // The render holds no write: this one ends first, and is on disk.
    await call("rename_page", { pageId, name: "During" });
    expect(await fs.readFile(path as string, "utf8")).toContain("During");
    for (const { pid } of await renderers()) process.kill(pid, "SIGKILL");
    expect((await shot).structuredContent).toMatchObject({ error: { reason: "render-failed" } });

    await call("rename_page", { pageId, name: "After" });
    expect(await fs.readFile(path as string, "utf8")).toContain("After");
    const { nodeId: plain } = await call("create_artboard", { pageId, name: "Plain", ...size });
    expect(await call("screenshot", { nodeId: plain })).toEqual({ ...size, scale: 1 } as never);
  } finally {
    await agent.close();
    await service.close();
  }
});
