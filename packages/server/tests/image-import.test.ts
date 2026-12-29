import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type AssetStore, sha256 } from "@opendesign/mcp";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { refusedAddress, refusedRemoteAddress } from "../src/address-rule.ts";
import {
  createImageImport,
  DOWNLOAD_TIMEOUT_MS,
  type ImageImportOptions,
} from "../src/image-import.ts";
import { type ImageLibrary, openImageLibrary } from "../src/image-library.ts";

const VERSION = "1.2.3";

const IMAGES = join(import.meta.dir, "../../core/tests/fixtures/images");
const PNG = new Uint8Array(await fs.readFile(join(IMAGES, "image.png")));
const PNG_REF = `asset://${sha256(PNG)}`;

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

/** `metadata.test` resolves to the cloud metadata address, any other name to loopback. */
async function resolveTestHost(hostname: string) {
  return hostname === "metadata.test"
    ? [{ address: "169.254.169.254", family: 4 }]
    : [{ address: "127.0.0.1", family: 4 }];
}

let folder: string;
let library: ImageLibrary;
let server: Server;
let base: string;
/** Every path the endpoint was asked for, in order. */
let hits: string[];
let routes: Record<string, Handler>;

beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-import-"));
  library = await openImageLibrary(join(folder, "assets"));
  hits = [];
  routes = {};
  server = createServer((request, response) => {
    hits.push(request.url ?? "");
    const route = routes[request.url ?? ""];
    if (route === undefined) {
      response.writeHead(404).end();
      return;
    }
    route(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await library.settled();
  await fs.rm(folder, { recursive: true, force: true });
});

function store(options: Partial<ImageImportOptions> = {}): AssetStore {
  return createImageImport({ library, version: VERSION, ...options });
}

const serve =
  (body: Uint8Array | string, type = "image/png"): Handler =>
  (_, response) => {
    response.writeHead(200, { "content-type": type });
    response.end(body);
  };

const redirect =
  (location: string, status = 302): Handler =>
  (_, response) => {
    response.writeHead(status, { location });
    response.end();
  };

describe("sources from the network", () => {
  test("downloads an image into the library, the type read from its content", async () => {
    // A lying `Content-Type` does not matter: the bytes say PNG.
    routes["/photo.jpg"] = serve(PNG, "text/html");
    const added = await store().add(`${base}/photo.jpg`, { origin: "html" });
    expect(added).toEqual({
      ok: true,
      src: PNG_REF,
      type: "image/png",
      width: 5,
      height: 3,
      bytes: PNG.byteLength,
    });
    expect(library.get(sha256(PNG))).toBeDefined();
    expect(hits).toEqual(["/photo.jpg"]);
  });

  test("follows redirects up to the limit, and cuts the chain past it", async () => {
    routes["/photo.png"] = serve(PNG);
    for (let i = 1; i <= 3; i++) routes[`/r${i}`] = redirect(i === 3 ? "/photo.png" : `/r${i + 1}`);
    expect(await store({ maxRedirects: 3 }).add(`${base}/r1`, { origin: "html" })).toMatchObject({
      ok: true,
      src: PNG_REF,
    });
    hits = [];
    expect(await store({ maxRedirects: 2 }).add(`${base}/r1`, { origin: "html" })).toMatchObject({
      ok: false,
      reason: "too-many-redirects",
    });
    // The third hop is never requested.
    expect(hits).toEqual(["/r1", "/r2", "/r3"]);
  });

  test("every request names the app and its version, as servers like Wikimedia require", async () => {
    // Wikimedia answers 403 to a request without a `User-Agent`.
    const agents: (string | undefined)[] = [];
    const demandAgent =
      (handler: Handler): Handler =>
      (request, response) => {
        agents.push(request.headers["user-agent"]);
        if (request.headers["user-agent"] === undefined) response.writeHead(403).end();
        else handler(request, response);
      };
    routes["/photo.png"] = demandAgent(serve(PNG));
    routes["/moved"] = demandAgent(redirect("/photo.png"));
    expect(await store().add(`${base}/moved`, { origin: "request" })).toMatchObject({
      ok: true,
      src: PNG_REF,
    });
    // The redirect too, and nothing about the user: the app's name and version only.
    expect(agents).toEqual([`agentdesign/${VERSION}`, `agentdesign/${VERSION}`]);
  });

  test("a redirect to a refused address is not followed", async () => {
    routes["/metadata"] = redirect("http://169.254.169.254/latest/meta-data/");
    routes["/mapped"] = redirect("http://[::ffff:169.254.169.254]/");
    routes["/scheme"] = redirect("file:///etc/passwd");
    for (const path of ["/metadata", "/mapped"]) {
      // oxlint-disable-next-line no-await-in-loop -- one redirect at a time, each checked
      expect(await store().add(`${base}${path}`, { origin: "html" })).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
    }
    expect(await store().add(`${base}/scheme`, { origin: "request" })).toMatchObject({
      ok: false,
      reason: "not-allowed",
    });
  });

  test("a host name that resolves to a refused address is refused, on every redirect", async () => {
    routes["/photo.png"] = serve(PNG);
    routes["/away"] = redirect("http://metadata.test/latest/");
    const port = (server.address() as AddressInfo).port;
    const resolving = store({ resolveHost: resolveTestHost });
    expect(
      await resolving.add(`http://images.test:${port}/photo.png`, { origin: "html" }),
    ).toMatchObject({ ok: true, src: PNG_REF });
    expect(
      await resolving.add(`http://metadata.test:${port}/photo.png`, { origin: "html" }),
    ).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(
      await resolving.add(`http://images.test:${port}/away`, { origin: "html" }),
    ).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(hits).toEqual(["/photo.png", "/away"]);
  });

  test("a body larger than the limit is cut while streaming", async () => {
    let written = 0;
    let closed = false;
    routes["/endless"] = (_, response) => {
      response.writeHead(200, { "content-type": "image/png" });
      response.write(PNG);
      const timer = setInterval(() => {
        written += 64 * 1024;
        response.write(new Uint8Array(64 * 1024));
      }, 1);
      response.on("close", () => {
        closed = true;
        clearInterval(timer);
      });
    };
    expect(
      await store().add(`${base}/endless`, { origin: "html", maxBytes: 1024 * 1024 }),
    ).toMatchObject({ ok: false, reason: "too-large" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(closed).toBe(true);
    expect(written).toBeLessThan(8 * 1024 * 1024);
  });

  test("a declared length over the limit is refused before the body is read", async () => {
    routes["/big"] = (_, response) => {
      response.writeHead(200, { "content-length": String(2 * 1024 * 1024) });
      response.write(PNG);
    };
    expect(
      await store().add(`${base}/big`, { origin: "html", maxBytes: 1024 * 1024 }),
    ).toMatchObject({ ok: false, reason: "too-large" });
  });

  test("an image over the pixel limit is refused", async () => {
    const huge = PNG.slice();
    const view = new DataView(huge.buffer);
    view.setUint32(16, 30_000);
    view.setUint32(20, 30_000);
    routes["/huge.png"] = serve(huge);
    expect(await store().add(`${base}/huge.png`, { origin: "html" })).toMatchObject({
      ok: false,
      reason: "too-many-pixels",
    });
  });

  test("a server that does not answer in time is a timeout", async () => {
    routes["/slow"] = () => {};
    // Ended by its own limit, not by the app's.
    const ended = await Promise.race([
      store({ timeoutMs: 200 }).add(`${base}/slow`, { origin: "html" }),
      Bun.sleep(DOWNLOAD_TIMEOUT_MS / 2).then(() => "still waiting"),
    ]);
    expect(ended).toMatchObject({ ok: false, reason: "timeout" });
  });

  test("a body that stops coming is a timeout", async () => {
    routes["/stalled"] = (_, response) => {
      response.writeHead(200, { "content-length": "100000" });
      response.write(PNG);
    };
    expect(
      await store({ timeoutMs: 200 }).add(`${base}/stalled`, { origin: "html" }),
    ).toMatchObject({ ok: false, reason: "timeout", bytes: PNG.byteLength });
  });

  test("a wrong type is refused, an error status and a closed port are unreachable", async () => {
    routes["/page.png"] = serve("<!doctype html><title>Not an image</title>", "image/png");
    expect(await store().add(`${base}/page.png`, { origin: "html" })).toMatchObject({
      ok: false,
      reason: "unsupported-type",
    });
    expect(await store().add(`${base}/missing.png`, { origin: "html" })).toMatchObject({
      ok: false,
      reason: "unreachable",
      message: expect.stringContaining("404"),
    });
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(
      await store().add(`http://127.0.0.1:${port}/photo.png`, { origin: "html" }),
    ).toMatchObject({ ok: false, reason: "unreachable" });
  });

  test("the same bytes give the same reference; the same URL may not", async () => {
    const gif = new Uint8Array(await fs.readFile(join(IMAGES, "image.gif")));
    let body = PNG;
    routes["/changing"] = (_, response) => {
      response.writeHead(200);
      response.end(body);
    };
    routes["/same"] = serve(PNG);
    const first = await store().add(`${base}/changing`, { origin: "html" });
    const same = await store().add(`${base}/same`, { origin: "html" });
    body = gif;
    const changed = await store().add(`${base}/changing`, { origin: "html" });
    expect(first).toMatchObject({ src: PNG_REF });
    expect(same).toMatchObject({ src: PNG_REF });
    expect(changed).toMatchObject({ src: `asset://${sha256(gif)}` });
  });
});

describe("has", () => {
  test("holds an image while its file is there: not once the file is gone or damaged", async () => {
    const added = await store().add(
      `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`,
      {
        origin: "request",
      },
    );
    expect(added).toMatchObject({ ok: true, src: PNG_REF });
    const hash = PNG_REF.slice("asset://".length);
    await library.settled();
    expect(await store().has("0".repeat(64))).toBe(false);
    const assets = store();
    const file = join(library.folder, hash);
    /** Writes the image's file, dated `second`: a change a file system's coarse clock still tells. */
    const write = async (bytes: Uint8Array, second: number) => {
      await fs.writeFile(file, bytes);
      await fs.utimes(file, second, second);
    };
    expect(await assets.has(hash)).toBe(true);
    // Damaged, its size unchanged: the asset handler would refuse it.
    const flipped = PNG.slice();
    flipped[50] = (flipped[50] as number) ^ 0xff;
    await write(flipped, 1000);
    expect(await assets.has(hash)).toBe(false);
    await write(PNG, 2000);
    expect(await assets.has(hash)).toBe(true);
    await write(PNG.subarray(1), 3000);
    expect(await assets.has(hash)).toBe(false);
    await fs.rm(file);
    expect(await assets.has(hash)).toBe(false);
  });
});

describe("other sources", () => {
  test("a data: URL is decoded, base64 or percent-encoded", async () => {
    const base64 = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
    const percent = `data:,${[...PNG].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("")}`;
    for (const source of [base64, percent]) {
      // oxlint-disable-next-line no-await-in-loop -- sources checked one by one
      expect(await store().add(source, { origin: "html" })).toMatchObject({
        ok: true,
        src: PNG_REF,
      });
    }
    expect(await store().add("data:image/png;base64,@@@", { origin: "html" })).toMatchObject({
      ok: false,
      reason: "invalid-source",
    });
    expect(
      await store().add(`data:image/png;base64,${"A".repeat(4000)}`, {
        origin: "html",
        maxBytes: 1000,
      }),
    ).toMatchObject({ ok: false, reason: "too-large" });
  });

  test("a data: URL is limited by its decoded size, whatever its encoding", async () => {
    // A PNG header padded to 3000 bytes: its size is read from the header alone.
    const padded = new Uint8Array(3000);
    padded.set(PNG);
    const percent = `data:,${[...padded].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("")}`;
    const base64 = Buffer.from(padded).toString("base64");
    const wrapped = `data:image/png;base64,${base64.replaceAll(/(.{4})/g, "$1\r\n")}`;
    // Two or more characters per byte, yet the image fits.
    for (const source of [percent, wrapped]) {
      expect(source.length).toBeGreaterThan(padded.byteLength * 2);
    }
    const fits = await Promise.all(
      [percent, wrapped].map((source) =>
        store().add(source, { origin: "html", maxBytes: padded.byteLength }),
      ),
    );
    const over = await Promise.all(
      [percent, wrapped].map((source) =>
        store().add(source, { origin: "html", maxBytes: padded.byteLength - 1 }),
      ),
    );
    for (const result of fits) {
      expect(result).toMatchObject({ ok: true, src: `asset://${sha256(padded)}` });
    }
    for (const result of over) expect(result).toMatchObject({ ok: false, reason: "too-large" });
  });

  test("a local file is read for add_image only, never from HTML", async () => {
    const path = join(folder, "photo.png");
    await fs.writeFile(path, PNG);
    for (const source of [path, pathToFileURL(path).href]) {
      // oxlint-disable-next-line no-await-in-loop -- sources checked one by one
      expect(await store().add(source, { origin: "html" })).toMatchObject({
        ok: false,
        reason: "not-allowed",
      });
      // oxlint-disable-next-line no-await-in-loop -- sources checked one by one
      expect(await store().add(source, { origin: "request" })).toMatchObject({
        ok: true,
        src: PNG_REF,
      });
    }
  });

  test("a local file must be an image, a regular file, and within the limit", async () => {
    const text = join(folder, "notes.png");
    await fs.writeFile(text, "just words");
    expect(await store().add(text, { origin: "request" })).toMatchObject({
      reason: "unsupported-type",
    });
    expect(await store().add(folder, { origin: "request" })).toMatchObject({
      reason: "unreachable",
    });
    expect(await store().add(join(folder, "nope.png"), { origin: "request" })).toMatchObject({
      reason: "unreachable",
    });
    const path = join(folder, "photo.png");
    await fs.writeFile(path, PNG);
    expect(await store().add(path, { origin: "request", maxBytes: 10 })).toMatchObject({
      reason: "too-large",
    });
  });

  test.skipIf(process.platform === "win32")(
    "a named pipe is refused at once, never waited on",
    async () => {
      const pipe = join(folder, "photo.png");
      execFileSync("mkfifo", [pipe]);
      const added = await Promise.race([
        store().add(pipe, { origin: "request" }),
        Bun.sleep(2000).then(() => "still waiting"),
      ]);
      expect(added).toMatchObject({ ok: false, reason: "unreachable" });
    },
  );

  test("a failure says how many bytes it read, for a call's budget", async () => {
    const text = new Uint8Array(5000).fill(0x41);
    routes["/text.png"] = serve(text);
    expect(await store().add(`${base}/text.png`, { origin: "html" })).toMatchObject({
      ok: false,
      reason: "unsupported-type",
      bytes: 5000,
    });
  });

  test("once its access ended, a caller downloads nothing more, and what it did counts", async () => {
    let asked = 0;
    let access = true;
    routes["/late"] = (_, response) => {
      asked++;
      access = false;
      response.end(PNG);
    };
    const add = () => store().add(`${base}/late`, { origin: "html", allowed: () => access });
    expect(await add()).toMatchObject({ reason: "not-allowed", bytes: PNG.byteLength });
    expect(await add()).toMatchObject({ reason: "not-allowed" });
    expect(asked).toBe(1);
  });

  test("a relative path and other schemes are refused", async () => {
    expect(await store().add("images/photo.png", { origin: "request" })).toMatchObject({
      reason: "invalid-source",
    });
    expect(await store().add("", { origin: "html" })).toMatchObject({ reason: "invalid-source" });
    expect(await store().add("javascript:alert(1)", { origin: "html" })).toMatchObject({
      reason: "not-allowed",
    });
  });
});

describe("refusedAddress", () => {
  test.each([
    ["169.254.169.254", true],
    ["169.254.0.1", true],
    ["100.100.100.200", true],
    ["fe80::1", true],
    ["FE80::1%eth0", true],
    ["febf::1", true],
    ["fd00:ec2::254", true],
    ["::ffff:169.254.169.254", true],
    ["::ffff:a9fe:a9fe", true],
    ["64:ff9b::a9fe:a9fe", true],
    ["[fe80::1]", true],
    ["127.0.0.1", false],
    ["::1", false],
    ["10.0.0.1", false],
    ["192.168.1.10", false],
    ["8.8.8.8", false],
    ["fec0::1", false],
    ["2001:db8::1", false],
    ["example.com", false],
  ])("%s refused: %p", (address, refused) => {
    expect(refusedAddress(address) !== null).toBe(refused);
  });
});

describe("refusedRemoteAddress", () => {
  test.each([
    ["0.0.0.0", true],
    ["10.0.0.1", true],
    ["100.64.0.1", true],
    ["100.100.100.200", true],
    ["100.128.0.1", false],
    ["127.0.0.1", true],
    ["127.255.255.254", true],
    ["169.254.169.254", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["172.32.0.1", false],
    ["192.0.0.170", true],
    ["192.168.1.10", true],
    ["198.18.0.1", true],
    ["224.0.0.1", true],
    ["255.255.255.255", true],
    ["8.8.8.8", false],
    ["::", true],
    ["::1", true],
    ["[::1]", true],
    ["::127.0.0.1", true],
    ["fe80::1%eth0", true],
    ["fd00:ec2::254", true],
    ["fec0::1", true],
    ["ff02::1", true],
    ["2001:db8::1", true],
    ["2001::1", true],
    ["2606:4700:4700::1111", false],
    ["[2606:4700:4700::1111]", false],
    // An IPv4 address in an IPv6 one, however it is written.
    ["::ffff:127.0.0.1", true],
    ["::ffff:7f00:1", true],
    ["::ffff:8.8.8.8", false],
    ["64:ff9b::169.254.169.254", true],
    ["64:ff9b::808:808", false],
    ["64:ff9b:1::808:808", true],
    ["2002:7f00:1::1", true],
    ["2002:a9fe:a9fe::", true],
    ["2002:808:808::1", false],
    // Not an address: what it resolves to is.
    ["localhost", false],
  ])("%s refused: %p", (address, refused) => {
    expect(refusedRemoteAddress(address) !== null).toBe(refused);
  });
});

/** The endpoint of the tests alone passes for a public one. */
const remote = (options: Partial<ImageImportOptions> = {}) =>
  store({
    files: false,
    refuses: (address) => (address === "127.0.0.1" ? null : refusedRemoteAddress(address)),
    ...options,
  });

const resolveHost = async (name: string) =>
  name === "inside.test"
    ? // One address of several is enough.
      [
        { address: "93.184.215.14", family: 4 },
        { address: "10.0.0.7", family: 4 },
      ]
    : [{ address: "127.0.0.1", family: 4 }];

const reasons = async (assets: AssetStore, urls: string[]) =>
  (await Promise.all(urls.map((url) => assets.add(url, { origin: "html" })))).map((answer) =>
    answer.ok ? "added" : answer.reason,
  );

describe("for others than this machine's programs", () => {
  test("no file is read, and nothing tells whether it is there", async () => {
    const there = join(folder, "there.png");
    await fs.writeFile(there, PNG);
    const sources = [
      there,
      join(folder, "none.png"),
      pathToFileURL(there).href,
      "file:///etc/passwd",
      `FILE://${there}`,
    ];
    const answers = await Promise.all([
      ...sources.map((source) => remote().add(source, { origin: "request" })),
      ...sources.map((source) => remote().add(source, { origin: "html" })),
    ]);
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]).toMatchObject({ ok: false, reason: "not-allowed" });
    expect(library.entries().size).toBe(0);
  });

  test("a private address is refused as written, as resolved and as redirected to", async () => {
    routes["/image.png"] = serve(PNG);
    routes["/away"] = redirect("http://[::1]:1/image.png");
    routes["/named"] = redirect("http://inside.test/image.png");
    routes["/file"] = redirect("file:///etc/passwd");
    const { port } = new URL(base);
    const strict = store({ files: false, refuses: refusedRemoteAddress, resolveHost });
    const direct = [
      `${base}/image.png`,
      `http://outside.test:${port}/image.png`,
      `http://2130706433:${port}/image.png`,
      `http://0x7f.1:${port}/image.png`,
      `http://[::ffff:127.0.0.1]:${port}/image.png`,
      "http://169.254.169.254/latest/meta-data/",
      "http://inside.test/image.png",
    ];
    expect(await reasons(strict, direct)).toEqual(direct.map(() => "not-allowed"));
    expect(hits).toEqual([]);
    expect(
      await reasons(remote({ resolveHost }), [
        `${base}/away`,
        `${base}/named`,
        `${base}/file`,
        `${base}/image.png`,
      ]),
    ).toEqual(["not-allowed", "not-allowed", "not-allowed", "added"]);
  });

  test("an image over its own limit is refused, however it comes", async () => {
    routes["/image.png"] = serve(PNG);
    const small = remote({ maxBytes: PNG.byteLength - 1 });
    const data = `data:image/png;base64,${Buffer.from(PNG).toString("base64")}`;
    const answers = await Promise.all(
      [`${base}/image.png`, data].map((source) =>
        small.add(source, { origin: "request", maxBytes: PNG.byteLength }),
      ),
    );
    expect(answers).toMatchObject([{ reason: "too-large" }, { reason: "too-large" }]);
  });
});
