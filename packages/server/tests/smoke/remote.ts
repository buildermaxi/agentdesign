// The remote server as its owner runs it (#269): the built `dist/access.mjs` and `dist/serve.mjs` on
// Node, with its real `ws`, SQLite and Chromium, behind a reverse proxy. `bun run smoke:serve`. Who
// may reach what is in `remote.test.ts`.

import { createSyncClient, isBeingRead, readCopiedLayers, readImageHeader } from "@opendesign/core";
import { MAX_WAIT_MS } from "@opendesign/mcp";
import { connectAgent, type ToolResult, workingIn } from "@opendesign/mcp/testing";
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { buildServe, DIST } from "../../../../scripts/build.ts";
import { startProxy } from "../../../../scripts/proxy.ts";
import { output } from "../remote-fixtures.ts";
import { socketTransport, until } from "../sync-sockets.ts";

const PHOTO = join(import.meta.dir, "../../../core/tests/fixtures/images/photo.png");

let base: string;
let data: string;
let proxy: Awaited<ReturnType<typeof startProxy>>;
let child: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;

const access = (...args: string[]) => accessTo(data, ...args);
/** `agentdesign access`, in a process of its own: what it says. */
async function accessTo(stored: string, ...args: string[]): Promise<string> {
  const command = Bun.spawn(["node", join(DIST, "access.mjs"), stored, ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const said = await new Response(command.stdout).text();
  expect(await command.exited).toBe(0);
  return said;
}

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-remote-")));
  data = join(base, "data");
  await fs.mkdir(join(base, "shop"));
  proxy = await startProxy("tailscale");
});
afterAll(async () => {
  child?.kill("SIGKILL");
  await proxy.close();
  await fs.rm(base, { recursive: true, force: true });
});

test("an owner gives an access, an agent and a person work with it, and it is taken back", async () => {
  const project = /\(([0-9a-f]{16})\)/.exec(
    await access("project", "add", "Shop", join(base, "shop")),
  )?.[1];
  await access("agent", "add", "claude");
  await access("person", "add", "Ann");
  await access("grant", "claude", "Shop", "write");
  await access("grant", "Ann", "Shop", "write");
  const token = (await access("token", "claude")).split("\n")[0] ?? "";
  const [personal = "", said = ""] = (await access("token", "Ann")).split("\n");
  const personalId = /The token ([0-9a-f]{16})/.exec(said)?.[1] ?? "";

  child = await startServer(data, proxy);

  const origin = `${proxy.url}/projects/${project}`;
  const bearer = { authorization: `Bearer ${token}` };
  const agent = await agentIn(origin, "claude", bearer);
  const call = async (tool: string, given: Record<string, unknown> = {}) =>
    output(await agent.call(tool, given)) as Record<string, string>;
  // Too long: said each time, though the server answers before the whole of it came.
  const long = { method: "POST", headers: bearer, body: "x".repeat(6 * 1024 * 1024) };
  const refusals = await Promise.all(
    Array.from({ length: 10 }, async () => (await fetch(`${proxy.url}/mcp`, long)).status),
  );
  expect(refusals).toEqual(Array.from({ length: 10 }, () => 413));
  const { path = "", pageId } = await call("create_file", { name: "card" });
  expect(path).toStartWith(`opendesign://${project}/`);
  const size = { width: 90, height: 90 };
  const { nodeId } = await call("create_artboard", { pageId, name: "B", ...size });
  const photo = new Uint8Array(await fs.readFile(PHOTO));
  const uploaded = await fetch(`${origin}/images`, {
    method: "POST",
    headers: bearer,
    body: photo,
  });
  const { src } = (await uploaded.json()) as { src: string };
  const html = `<img src="${src}" style="width: 80px; height: 80px">`;
  expect((await call("insert_html", { parent: nodeId, html })).diagnostics).toEqual([] as never);
  const shot = await agent.call("screenshot", { nodeId });
  const image = shot.content.find(({ type }) => type === "image") as unknown as { data: string };
  const header = readImageHeader(new Uint8Array(Buffer.from(image.data, "base64")));
  expect(header).toMatchObject({ ok: true, type: "image/png" });

  // Ann signs in, and opens the design in a browser.
  const signed = await fetch(`${proxy.url}/auth/session`, {
    method: "POST",
    headers: { origin: proxy.url },
    body: JSON.stringify({ token: personal }),
  });
  const cookie = signed.headers.getSetCookie()[0]?.split(";")[0] ?? "";
  const view = createSyncClient({
    transport: socketTransport(origin, { cookie, origin: proxy.url }),
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
    document: { path },
    features: ["write", "presence"],
  });
  await until(() => view.status.state === "live");
  const named = (name: string) => view.execute("renamePage", { pageId: pageId as string, name });
  expect(await named("Ann's")).toMatchObject({ ok: true });
  // Many at once: they wait their turn, and all are made.
  const many = await Promise.all(Array.from({ length: 400 }, (_, i) => named(`N${i}`)));
  expect(many.every(({ ok }) => ok)).toBe(true);
  expect(await fs.readFile(join(base, "shop/card.opendesign"), "utf8")).toContain("N399");

  await access("revoke", personalId);
  await until(() => view.status.state === "failed");
  expect(view.status).toMatchObject({ reason: "access-ended" });
  const { cursor } = await call("wait_for_changes", { timeoutMs: 0 });
  const waiting = agent.call("wait_for_changes", { since: cursor, timeoutMs: 40_000 }).then(
    () => "answered",
    () => "ended",
  );
  await access("deny", "claude", "Shop");
  expect(await waiting).toBe("ended");
  await agent.close();
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
}, 60_000);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const words = (text: string, font = "monospace") =>
  `<p style="margin: 0; font: 20px ${font}">${text}</p>`;

// The other route: what Cloudflare Tunnel adds to a request. The test above has what Tailscale Serve does.
test("through a public tunnel, agents, a browser and a restart: each goes on where it was", async () => {
  const tunnel = await startProxy("cloudflare");
  const home = join(base, "tunnel");
  const [folder, stored] = [join(home, "designs"), join(home, "data")];
  await fs.mkdir(folder, { recursive: true });
  const owner = (...args: string[]) => accessTo(stored, ...args);
  const project =
    /\(([0-9a-f]{16})\)/.exec(await owner("project", "add", "Tunnel", folder))?.[1] ?? "";
  await owner("agent", "add", "codex");
  await owner("person", "add", "Ann");
  await owner("grant", "codex", "Tunnel", "write");
  await owner("grant", "Ann", "Tunnel", "write");
  const tokenOf = async (name: string) => {
    const [token = "", said = ""] = (await owner("token", name)).split("\n");
    return { token, id: /The token ([0-9a-f]{16})/.exec(said)?.[1] ?? "" };
  };
  const origin = `${tunnel.url}/projects/${project}`;
  let server = await startServer(stored, tunnel);
  const browser = await chromium.launch({ chromiumSandbox: true, timeout: 20_000 });
  const closing: (() => Promise<unknown>)[] = [];
  try {
    const first = await tokenOf("codex");
    // The address is public: who has no credential reads the page, the same for all, and nothing else.
    const outside = await Promise.all(
      [`${tunnel.url}/mcp`, `${origin}/sync/files`, `${tunnel.url}/auth/session`].map(
        async (url) => {
          const { status, headers } = await fetch(url);
          return [status, headers.get("set-cookie")];
        },
      ),
    );
    expect(outside).toEqual([401, 401, 401].map((status) => [status, null]));

    // An agent through the bridge, its secrets in a file.
    const headers = join(home, "headers");
    const lines = Object.entries(bearer(first.token)).map(([name, value]) => `${name}: ${value}`);
    await fs.writeFile(headers, lines.join("\n"), { mode: 0o600 });
    const stdio = startBridge(["--url", `${tunnel.url}/mcp`, "--headers", headers]);
    closing.push(() => stdio.close());
    const bridged = async (name: string, given: Record<string, unknown> = {}) =>
      output(await stdio.call(name, given)) as Record<string, string>;
    const { path = "", pageId } = await bridged("create_file", { project, name: "card" });
    const board = await bridged("create_artboard", {
      file: path,
      pageId,
      name: "B",
      width: 300,
      height: 200,
    });
    const html = words("Before", "'Nowhere Sans', monospace");
    await bridged("insert_html", { file: path, parent: board.nodeId, html });

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    context.setDefaultTimeout(15_000);
    const ann = await tokenOf("Ann");
    const page = await context.newPage();
    const layer = (text: string) => page.locator(".od-canvas [data-od-id]", { hasText: text });
    const signIn = async (token: string) => {
      await page.getByLabel("Token").fill(token);
      await page.keyboard.press("Enter");
      await page.locator(".od-gate").waitFor({ state: "detached" });
    };
    await page.goto(`${origin}#${encodeURIComponent(path)}`);
    await signIn(ann.token);
    await layer("Before").last().waitFor();
    // A font the server does not have is said, with what shows in its place.
    const missing = page.locator(".od-message-box");
    await missing.waitFor();
    expect(await missing.textContent()).toContain("Nowhere Sans");
    await missing.getByLabel("Close").click();

    // A call as long as one may be, while the rest goes on.
    const { cursor } = await bridged("wait_for_changes", { file: path, timeoutMs: 0 });
    const direct = await agentIn(origin, "codex", bearer(first.token));
    closing.push(() => direct.close());
    const other = output(await direct.call("create_file", { name: "other" }));
    const began = Date.now();
    const long = direct.call("wait_for_changes", {
      file: other.path,
      timeoutMs: MAX_WAIT_MS,
    });

    // The network cuts the view: it links again, and has what happened meanwhile.
    expect(tunnel.cut()).toBeGreaterThan(0);
    await bridged("insert_html", { file: path, parent: board.nodeId, html: words("Cut off") });
    await layer("Cut off").last().waitFor();
    expect(typeof cursor).toBe("string");

    // Someone puts another sign-in page in front: each says so, and the bridge gives it no token. The
    // browser may pass it, and the page then goes on without being loaded again.
    const seen = tunnel.guardSaw.length;
    tunnel.guard("gate=let-in");
    tunnel.cut();
    const late = startBridge(["--url", `${tunnel.url}/mcp`, "--headers", headers]);
    closing.push(() => late.close());
    const refused = await late.call("list_files", {});
    expect(JSON.stringify(refused)).toContain("asks for a sign-in or a check of its own");
    const again = page.getByRole("button", { name: "Open it in another tab" });
    const [tab] = await Promise.all([context.waitForEvent("page"), again.click()]);
    await context.addCookies([{ name: "gate", value: "let-in", url: tunnel.url }]);
    await tab.close();
    await again.waitFor({ state: "detached" });
    await layer("Cut off").last().waitFor();
    tunnel.guard(null);
    expect(tunnel.guardSaw.length).toBeGreaterThan(seen);
    expect(tunnel.guardSaw.filter(({ authorization }) => authorization !== undefined)).toEqual([]);

    // A token is renewed with both valid for a while: nothing is refused between the two.
    const second = await tokenOf("codex");
    const renewed = await agentIn(origin, "codex", bearer(second.token));
    closing.push(() => renewed.close());
    output(await renewed.call("list_files"));

    // The whole of the long wait, before what ends it.
    const waited = output(await long);
    expect(waited.changes).toEqual([]);
    expect(Date.now() - began).toBeGreaterThan(MAX_WAIT_MS - 1000);

    await owner("revoke", first.id);
    await until(async () => renewed.call("list_files").then(({ isError }) => isError !== true));
    await direct.call("list_files").then(
      () => expect.unreachable("a token taken back was served"),
      () => undefined,
    );

    // Killed, not stopped: what was answered is on the disk, and everyone goes on.
    const write = async (text: string) =>
      output(
        await renewed.call("insert_html", { file: path, parent: board.nodeId, html: words(text) }),
      );
    await write("Just before");
    server.kill("SIGKILL");
    await server.exited;
    expect(await fs.readFile(join(folder, "card.opendesign"), "utf8")).toContain("Just before");
    server = await startServer(stored, tunnel);
    // As after any start, a file is opened first: the agent is told so.
    output(await renewed.call("open_file", { path }));
    await write("Back again");
    await layer("Back again").last().waitFor();
    await layer("Just before").last().waitFor();

    // Her token taken back, the page keeps what it shows and asks for what signs her in: a code.
    const linkFor = async (name: string) =>
      /Link {2}(\S+)/.exec(await owner("invite", name, "Tunnel", "--url", tunnel.url))?.[1] ?? "";
    await owner("revoke", ann.id);
    await page.locator(".od-gate").getByText("Your session ended").waitFor();
    await signIn((await linkFor("Ann")).split("#code=")[1] ?? "");
    await write("With a code");
    await layer("With a code").last().waitFor();

    // Her other browser opens a link: what is after the `#` is gone before anything is asked, and used
    // once she says so.
    const phone = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    phone.setDefaultTimeout(15_000);
    const tablet = await phone.newPage();
    await tablet.goto(await linkFor("Ann"));
    const field = tablet.getByLabel("Token");
    await field.waitFor();
    expect(tablet.url()).toBe(origin);
    await tablet.getByText("signs this browser in as Ann, to edit Tunnel.").waitFor();
    expect(await owner("list")).toContain("not used yet");
    await tablet.getByRole("button", { name: "Sign in" }).click();
    await tablet.locator(".od-gate").waitFor({ state: "detached" });
    const kept = await tablet.evaluate("JSON.stringify([location.href, { ...sessionStorage }])");
    expect(kept).not.toContain("code=");
    const listed = await owner("list");
    expect(listed).not.toContain("not used yet");
    // The last to sign in ends alone: the first browser goes on.
    const last = [...listed.matchAll(/device ([0-9a-f]{16}), a browser/g)].at(-1)?.[1] ?? "";
    await owner("revoke", last);
    await tablet.reload();
    await tablet.getByLabel("Token").waitFor();
    await write("Still here");
    await layer("Still here").last().waitFor();
  } finally {
    await Promise.all(closing.map((close) => close().catch(() => undefined)));
    await browser.close();
    server.kill("SIGTERM");
    await server.exited;
    await tunnel.close();
  }
}, 120_000);

test("layers copied in a project are pasted in another, in a browser, with their images", async () => {
  const front = await startProxy("tailscale");
  const home = join(base, "copies");
  const stored = join(home, "data");
  const owner = (...args: string[]) => accessTo(stored, ...args);
  await Promise.all(["from", "to"].map((name) => fs.mkdir(join(home, name), { recursive: true })));
  const add = async (name: string) =>
    /\(([0-9a-f]{16})\)/.exec(await owner("project", "add", name, join(home, name)))?.[1] ?? "";
  const [from, to] = [await add("from"), await add("to")];
  await owner("agent", "add", "codex");
  await owner("person", "add", "Ann");
  // She may only look at what she copies from.
  await owner("grant", "Ann", "from", "read");
  await owner("grant", "Ann", "to", "write");
  await owner("grant", "codex", "from", "write");
  await owner("grant", "codex", "to", "write");
  const tokenOf = async (name: string) => (await owner("token", name)).split("\n")[0] ?? "";
  const server = await startServer(stored, front);
  const browser = await chromium.launch({ chromiumSandbox: true, timeout: 20_000 });
  const at = (project: string) => `${front.url}/projects/${project}`;
  const headers = bearer(await tokenOf("codex"));
  const agents = await Promise.all([from, to].map((one) => agentIn(at(one), "codex", headers)));
  try {
    const [source, target] = agents as [(typeof agents)[0], (typeof agents)[0]];
    const made = output(await source.call("create_file", { name: "card" })) as Made;
    const there = output(await target.call("create_file", { name: "page" })) as Made;
    const size = { width: 90, height: 90 };
    const board = output(
      await source.call("create_artboard", { pageId: made.pageId, name: "Board", ...size }),
    ) as Made;
    const body = new Uint8Array(await fs.readFile(PHOTO));
    const uploaded = await fetch(`${at(from)}/images`, { method: "POST", headers, body });
    const { src } = (await uploaded.json()) as { src: string };
    const html = `<img alt="" src="${src}" style="width: 80px; height: 80px">`;
    output(await source.call("insert_html", { parent: board.nodeId, html }));

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    context.setDefaultTimeout(15_000);
    // A Chrome with a window lets the page in front write. This one is asked for it.
    const clipboard = ["clipboard-read", "clipboard-write"];
    await context.grantPermissions(clipboard, { origin: front.url });
    const page = await context.newPage();
    const problems: string[] = [];
    page.on("console", (said) => {
      if (said.type() === "error") problems.push(`${said.text()} ${said.location().url}`);
    });
    const picture = page.locator(".od-canvas img[data-od-id]");
    const loaded = () =>
      until(() =>
        picture.evaluateAll((all) =>
          all.some((one) => (one as unknown as { naturalWidth: number }).naturalWidth > 0),
        ),
      );
    await page.goto(`${at(from)}#${encodeURIComponent(made.path)}`);
    await page.getByLabel("Token").fill(await tokenOf("Ann"));
    await page.keyboard.press("Enter");
    await page.locator(".od-gate").waitFor({ state: "detached" });
    await loaded();
    // Until she signed in, the server refused what it was asked: the browser said so.
    problems.length = 0;
    await page.locator(".od-viewport").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    const held = () =>
      page.evaluate(`navigator.clipboard.read().then(async ([item]) =>
        (await item.getType("text/html")).text())`) as Promise<string>;
    await until(async () => {
      const copied = readCopiedLayers(await held());
      return typeof copied === "object" && !isBeingRead(copied);
    });
    const copied = readCopiedLayers(await held());
    expect(typeof copied === "object" && [...copied.images.values()]).toEqual([
      { data: Buffer.from(body).toString("base64") },
    ]);

    // Another page, which knows nothing of the first.
    await page.goto("about:blank");
    await page.goto(`${at(to)}#${encodeURIComponent(there.path)}`);
    await page.locator(".od-viewport").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("ControlOrMeta+v");
    await loaded();
    const saved = () => fs.readFile(join(home, "to/page.opendesign"), "utf8");
    await until(async () => (await saved()).includes(src));
    expect(await page.locator(".od-message-box").count()).toBe(0);
    await page.keyboard.press("ControlOrMeta+z");
    await until(async () => !(await saved()).includes(src));
    expect(problems).toEqual([]);
  } finally {
    await Promise.all(agents.map((agent) => agent.close().catch(() => undefined)));
    await browser.close();
    server.kill("SIGTERM");
    await server.exited;
    await front.close();
  }
}, 120_000);

type Made = Record<"path" | "pageId" | "nodeId", string>;

/** An agent of the server whose project is at `address`, which works in that one. */
const agentIn = async (address: string, name: string, headers: Record<string, string>) => {
  const { origin, pathname } = new URL(address);
  const agent = await connectAgent(`${origin}/mcp`, name, headers);
  return workingIn(agent, pathname.split("/").at(-1) ?? "");
};

/** The built server on `stored`, behind `front`. */
async function startServer(stored: string, front: { url: string; to(port: number): void }) {
  const args = ["--remote", stored, "--url", front.url, "--port", "0"];
  const started = Bun.spawn(["node", join(DIST, "serve.mjs"), ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let line = "";
  for await (const chunk of started.stdout) {
    line += new TextDecoder().decode(chunk);
    if (line.includes("\n")) break;
  }
  front.to(Number(/ at http:\/\/127\.0\.0\.1:(\d+)\n$/.exec(line)?.[1]));
  return started;
}

/** `agentdesign mcp` as an agent runs it: a line of JSON for each message. */
function startBridge(args: string[]) {
  const bridge = Bun.spawn(["node", join(DIST, "mcp.mjs"), ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const asked = new Map<number, (result: ToolResult) => void>();
  void (async () => {
    let said = "";
    for await (const chunk of bridge.stdout) {
      said += new TextDecoder().decode(chunk);
      const lines = said.split("\n");
      said = lines.pop() ?? "";
      for (const line of lines) {
        const { id, result } = JSON.parse(line) as { id?: number; result: ToolResult };
        if (id !== undefined) asked.get(id)?.(result);
      }
    }
  })();
  let last = 0;
  const send = (message: object) => {
    void bridge.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    void bridge.stdin.flush();
  };
  const ask = (method: string, params: object) =>
    new Promise<ToolResult>((resolve) => {
      asked.set(++last, resolve);
      send({ id: last, method, params });
    });
  const opened = ask("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stdio-agent", version: "1" },
  }).then(() => send({ method: "notifications/initialized" }));
  return {
    async call(name: string, given: Record<string, unknown>): Promise<ToolResult> {
      await opened;
      return ask("tools/call", { name, arguments: given });
    },
    async close() {
      bridge.kill();
      await bridge.exited;
    },
  };
}
