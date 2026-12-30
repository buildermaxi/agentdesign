// Signing in a device with a code that works once (`invitation.ts`), as people of other machines do:
// through a reverse proxy, from a page and from a program.

import {
  DEVICE_PATH,
  formatCode,
  INVITATION_PATH,
  SESSION_PATH,
  type SyncClient,
} from "@opendesign/core";
import type { Agent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInvitationClient } from "../src/invitation-client.ts";
import { createRemoteClient, lookAtServer, readRemoteAddress } from "../src/remote-client.ts";
import { output, type Remote, sameDesign, startRemote } from "./remote-fixtures.ts";
import { until } from "./sync-sockets.ts";

const FIXTURES = join(import.meta.dir, "../../core/tests/fixtures/images");
const PNG = new Uint8Array(await fs.readFile(join(FIXTURES, "image.png")));

const MINUTE = 60_000;
const ATTEMPT = "a".repeat(43);
let remote: Remote;
let logged: ReturnType<typeof spyOn<Console, "error">>;
/** The codes given in the test, with the ID of each invitation: none may be said anywhere. */
let codes: Map<string, string>;
beforeEach(async () => {
  codes = new Map();
  logged = spyOn(console, "error").mockImplementation(() => undefined);
  remote = await startRemote();
});
afterEach(async () => {
  await remote.close();
  const said = logged.mock.calls
    .flat()
    .map((one) => (one instanceof Error ? `${one.message} ${one.stack}` : JSON.stringify(one)))
    .join();
  logged.mockRestore();
  for (const code of codes.keys()) {
    expect(said).not.toContain(code);
    expect(said).not.toContain(formatCode(code));
  }
});

function invite(principal: string, project = remote.projects.shop, days = 30): string {
  const { id, code } = remote.store.invite(principal, project, { lifeMs: 5 * MINUTE, days });
  codes.set(code, id);
  return code;
}
const idOf = (code: string) => codes.get(code) ?? "";
async function accepted(client: ReturnType<typeof app>) {
  const result = await client.accept();
  if (!result.ok) throw new Error(result.message);
  return result;
}

const live = (view: SyncClient) => until(() => view.status.state === "live");
const call = async (agent: Agent, tool: string, args?: Record<string, unknown>) =>
  output(await agent.call(tool, args));
/** `path` as list_files gives it, of the only design. */
async function onlyFile(agent: Agent): Promise<string> {
  const { files } = (await call(agent, "list_files")) as { files: { path: string }[] };
  expect(files).toHaveLength(1);
  return files[0]?.path ?? "";
}
const statusOf = async (path: string, init?: RequestInit) =>
  (await fetch(remote.url + path, init)).status;
const post = (headers: Record<string, string>, body: Uint8Array | string = "{}"): RequestInit => ({
  method: "POST",
  headers,
  body: body as never,
});

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function ann() {
  const { id } = remote.store.addPrincipal("person", "Ann");
  remote.store.grant(id, remote.projects.shop, "write");
  return id;
}
async function send(path: string, body: object, headers: Record<string, string> = {}) {
  const answer = await fetch(remote.url + path, post(headers, JSON.stringify(body)));
  const text = await answer.text();
  const json = JSON.parse(text) as {
    token?: string;
    error?: { message: string; data?: { reason: string } };
  };
  const [set = ""] = answer.headers.getSetCookie();
  return { status: answer.status, json, text, set, reason: json.error?.data?.reason };
}

const page = () => ({ origin: remote.url });
const app = (code: string, origin = remote.url) => createInvitationClient({ origin, code });
const devices = () => remote.store.credentials().filter(({ device }) => device !== null);

test("a code is shown for what it is, and used by nothing but the exchange", async () => {
  const person = ann();
  const code = invite(person);
  const { shop } = remote.projects;
  const bearer = { authorization: `Bearer ${formatCode(code)}` };
  await Promise.all([
    fetch(`${remote.url}/projects/${shop}?code=${code}`),
    fetch(`${remote.url}${SESSION_PATH}?code=${code}`),
    ...[INVITATION_PATH, DEVICE_PATH].flatMap((path) => [
      fetch(`${remote.url}${path}?code=${code}`),
      fetch(remote.url + path, { method: "HEAD" }),
    ]),
  ]);
  expect(
    await Promise.all([
      statusOf(INVITATION_PATH),
      statusOf(DEVICE_PATH, { method: "PUT", body: JSON.stringify({ code }) }),
      statusOf(SESSION_PATH, { headers: bearer }),
      statusOf(`/projects/${shop}/sync/host`, { headers: bearer }),
    ]),
  ).toEqual([405, 405, 401, 401]);
  expect(await app(code).look()).toEqual({
    ok: true,
    invitation: {
      name: "Ann",
      project: { id: shop, name: "Shop", writes: true },
      expiresAt: new Date(remote.store.invitations()[0]?.expiresAt ?? 0).toISOString(),
    },
  });
  expect(devices()).toEqual([]);

  const { token, account } = await accepted(app(code));
  expect(account).toMatchObject({ id: person, name: "Ann", projects: [{ id: shop }] });
  expect(await statusOf(SESSION_PATH, { headers: { authorization: `Bearer ${token}` } })).toBe(200);
  expect(await app(code).look()).toMatchObject({ ok: false, reason: "used" });
});

test("of many who send it at once, one gets a device", async () => {
  const code = invite(ann());
  const answers = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      i % 2 === 0
        ? send(DEVICE_PATH, { code, attempt: `${i}`.padStart(43, "x") })
        : send(SESSION_PATH, { code, attempt: `${i}`.padStart(43, "x") }, page()),
    ),
  );
  expect(answers.filter(({ status }) => status === 200)).toHaveLength(1);
  expect(answers.filter(({ reason }) => reason === "used")).toHaveLength(11);
  expect(devices()).toHaveLength(1);
});

test("an answer that is lost costs no other code: the same client asks again", async () => {
  // What is in between passes each request on, and loses the first answer.
  let lost = false;
  const between = createServer((req, res) => {
    const { url, method, headers } = req;
    const onward = request(remote.service.local, { path: url, method, headers }, (answer) => {
      if (lost || url !== DEVICE_PATH || method === "GET")
        return void answer.pipe(res.writeHead(answer.statusCode ?? 500, answer.headers));
      lost = true;
      answer.resume().on("end", () => res.destroy());
    });
    req.pipe(onward);
  });
  const origin = await listen(between);
  try {
    await remote.restart({ urls: [remote.url, origin] });
    const client = app(invite(ann()), origin);
    expect(await client.accept()).toMatchObject({ ok: false, reason: "nothing" });
    expect(devices()).toHaveLength(1);
    // Even by a server started since.
    await remote.restart({ urls: [remote.url, origin] });
    const { token } = await accepted(client);
    expect(remote.store.authenticate(token)?.credentialId).toBe(devices()[0]?.id ?? "");
    expect(devices()).toHaveLength(1);
  } finally {
    between.close();
    between.closeAllConnections();
  }
});

test("a browser gets a cookie for as long as its device, and the same device again", async () => {
  const code = invite(ann());
  const body = { code: formatCode(code).toLowerCase(), attempt: ATTEMPT };
  const first = await send(SESSION_PATH, body, page());
  expect(first.status).toBe(200);
  expect(first.text).not.toContain("od_person_");
  expect(first.set).toMatch(
    /^__Host-agentdesign=[\w-]{43}; Path=\/; Max-Age=(?:2592000|259199\d); Secure; HttpOnly; SameSite=Strict$/,
  );
  // Its attempt gives a page's access to no program.
  const asProgram = await send(DEVICE_PATH, body);
  expect([asProgram.status, asProgram.reason, asProgram.json.token]).toEqual([
    401,
    "used",
    undefined,
  ]);
  const again = await send(SESSION_PATH, body, page());
  expect(again.status).toBe(200);
  expect(devices()).toMatchObject([{ device: "browser", revokedAt: null }]);

  // The same browser with another code: what it had is had by no one any more.
  const cookie = again.set.split(";")[0] ?? "";
  const other = { code: invite(devices()[0]?.principalId ?? ""), attempt: ATTEMPT };
  const next = await send(SESSION_PATH, other, { ...page(), cookie });
  expect(next.status).toBe(200);
  expect(await statusOf(SESSION_PATH, { headers: { cookie } })).toBe(401);
  expect(devices().filter(({ revokedAt }) => revokedAt === null)).toHaveLength(1);

  // Signed out, the device ends, and its code brings nothing back.
  const headers = { ...page(), cookie: next.set.split(";")[0] ?? "" };
  expect(await statusOf(SESSION_PATH, { method: "DELETE", headers })).toBe(204);
  expect(devices().filter(({ revokedAt }) => revokedAt === null)).toEqual([]);
  expect((await send(SESSION_PATH, other, page())).reason).toBe("revoked");
});

test("no other site uses a code, and no page gets a token", async () => {
  const code = invite(ann());
  const body = { code, attempt: ATTEMPT };
  const evil = { origin: "https://evil.example" };
  const answers = await Promise.all([
    send(SESSION_PATH, body),
    send(SESSION_PATH, body, evil),
    send(SESSION_PATH, body, { ...page(), "sec-fetch-site": "same-site" }),
    send(DEVICE_PATH, body, page()),
    send(DEVICE_PATH, body, { "sec-fetch-site": "none" }),
    send(INVITATION_PATH, body, evil),
    send(INVITATION_PATH, body, { ...page(), "sec-fetch-site": "cross-site" }),
    send(DEVICE_PATH, { code }),
    send(DEVICE_PATH, { code, attempt: "short" }),
    send(DEVICE_PATH, { code, attempt: 1 }),
    send(DEVICE_PATH, { ...body, more: "x".repeat(5000) }),
    send(DEVICE_PATH, { ...body, code: 1 }),
    send(DEVICE_PATH, { ...body, code: code.slice(1) }),
    // What JSON can hold and no text can be made of.
    send(DEVICE_PATH, { ...body, code: { toString: 1, valueOf: 1 } }),
    send(INVITATION_PATH, { code: { toString: 1, valueOf: 1 } }),
    send(DEVICE_PATH, { code, attempt: { toString: 1, valueOf: 1 } }),
    send(DEVICE_PATH, { code: [code], attempt: ATTEMPT }),
  ]);
  expect(logged).not.toHaveBeenCalled();
  expect(answers.map(({ status }) => status)).toEqual([
    403, 403, 403, 403, 403, 403, 403, 400, 400, 400, 413, 401, 401, 401, 401, 400, 401,
  ]);
  expect(devices()).toEqual([]);
  expect((await app(code).look()).ok).toBe(true);
});

test("one that expired or was revoked says so, whoever uses it", async () => {
  const person = ann();
  const [late, revoked] = [invite(person), invite(person)];
  remote.store.revoke(idOf(revoked));
  await remote.restart();
  expect((await app(late).look()).ok).toBe(true);
  expect(await app(revoked).accept()).toMatchObject({ reason: "revoked" });
  remote.pass(5 * MINUTE);
  expect(await app(late).accept()).toMatchObject({ reason: "expired" });
  expect(await app("0".repeat(12)).accept()).toMatchObject({ reason: "unknown" });
  expect(devices()).toEqual([]);
});

test("a project removed while a person signs in gives no device", async () => {
  const person = ann();
  remote.store.grant(person, remote.projects.bank, "write");
  const code = invite(person);
  const client = app(code);
  expect((await client.look()).ok).toBe(true);
  remote.store.removeProject(remote.projects.shop);
  expect(await client.look()).toMatchObject({ ok: false, reason: "no-access" });
  expect(await client.accept()).toMatchObject({ ok: false, reason: "no-access" });
  expect((await send(SESSION_PATH, { code }, page())).reason).toBe("no-access");
  expect(devices()).toEqual([]);
});

test("a device revoked reads and edits no more, and nothing else ends", async () => {
  const { shop } = remote.projects;
  const { pageId } = await sameDesign(remote);
  const agent = await remote.agent(remote.token("agent", "claude", { shop: "write" }).token, shop);
  const path = await onlyFile(agent);
  const person = ann();
  const [one, other] = await Promise.all(
    [invite(person), invite(person)].map((code) => accepted(app(code))),
  );
  const [lost, kept] = [one, other].map((device) => remote.view(device!.token, shop, path));
  await Promise.all([live(lost!), live(kept!)]);
  const id = remote.store.authenticate(one!.token)?.credentialId ?? "";
  expect(remote.store.revoke(id)).toBe(true);
  const bearer = { authorization: `Bearer ${one!.token}` };
  expect(
    await Promise.all([
      statusOf(SESSION_PATH, { headers: bearer }),
      statusOf(`/projects/${shop}/sync/host`, { headers: bearer }),
      statusOf(`/projects/${shop}/images`, post(bearer, PNG)),
    ]),
  ).toEqual([401, 401, 401]);
  await until(() => lost!.status.state === "failed");
  expect(await lost!.execute("renamePage", { pageId, name: "Lost" })).toMatchObject({
    ok: false,
  });
  kept!.takeOver();
  await until(() => kept!.editor === "self");
  expect(await kept!.execute("renamePage", { pageId, name: "Kept" })).toMatchObject({ ok: true });
  await call(agent, "list_files");
  // A person's device calls no tool, as before.
  const theirs = { authorization: `Bearer ${other!.token}` };
  expect(await statusOf(`/projects/${shop}/mcp`, post(theirs))).toBe(403);
});

test("a client of before the codes signs in as it did, and spends none", async () => {
  const { token, principal } = remote.token("person", "Bob", { shop: "read" });
  expect((await send(SESSION_PATH, { token }, page())).status).toBe(200);
  expect(devices()).toEqual([]);
  // A page loaded before the update sends a code as a token, and the app as that of each request: it
  // is refused, and still good.
  const code = invite(principal);
  expect((await send(SESSION_PATH, { token: formatCode(code) }, page())).status).toBe(401);
  const address = readRemoteAddress(
    `${remote.url}/projects/${remote.projects.shop}#code=${formatCode(code)}`,
  );
  if (typeof address === "string") throw new Error(address);
  expect(await createRemoteClient(address, () => formatCode(code)).account()).toBeNull();
  expect((await app(code).look()).ok).toBe(true);
});

/** A refusal in the words of an agentdesign server. */
const words = (message: string) =>
  JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

test("an app is told of a server too old for codes, and of none", async () => {
  let answers: { status: number; body: string } = { status: 404, body: words("Nothing is here.") };
  const old = createServer((req, res) => {
    req.resume();
    const { status, body } =
      req.url === SESSION_PATH ? { status: 401, body: words("Not signed in.") } : answers;
    res.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  const origin = await listen(old);
  const client = app("0".repeat(12), origin);
  try {
    expect(await client.accept()).toMatchObject({
      reason: "other",
      message: expect.stringContaining("older agentdesign") as never,
    });
    answers = { status: 200, body: "{}" };
    expect(await client.accept()).toMatchObject({ ok: false, reason: "other" });
    answers = { status: 502, body: "" };
    expect(await client.accept()).toMatchObject({ reason: "nothing" });
  } finally {
    old.close();
    old.closeAllConnections();
  }
  expect(await client.accept()).toMatchObject({ reason: "nothing" });
  const why = readRemoteAddress("http://design.example.com/projects/0123#code=4HN8-0VC5-RJ2D");
  expect(why).toContain("in clear");
  expect(why).not.toContain("4HN8");
});

test.each([
  ["sends elsewhere", 302, ""],
  ["refuses in a page", 401, "<h1>Sign in</h1>"],
  ["refuses in JSON of its own", 401, JSON.stringify({ error: { message: "Sign in." } })],
  ["checks the browser", 403, "<h1>Just a moment...</h1>"],
  ["shows its page as the answer", 200, "<h1>Sign in</h1>"],
])("another sign-in page that %s is told, and given no code nor token", async (_, status, body) => {
  const seen: string[] = [];
  const hears = (req: IncomingMessage) => {
    seen.push(JSON.stringify([req.url, req.headers]));
    req.on("data", (chunk) => seen.push(String(chunk)));
  };
  let followed = 0;
  const login = createServer((req, res) => {
    followed++;
    hears(req);
    res.end("<h1>Sign in</h1>");
  });
  const at = await listen(login);
  const front = createServer((req, res) => {
    hears(req);
    res.writeHead(status, { location: `${at}/login`, "set-cookie": "gate=1" }).end(body);
  });
  const origin = await listen(front);
  const token = "od_person_s3cret";
  try {
    const client = app("4HN80VC5RJ2D", origin);
    const remoteAt = readRemoteAddress(`${origin}/projects/5a0b`);
    if (typeof remoteAt === "string") throw new Error(remoteAt);
    const found = [
      await client.look(),
      await client.accept(),
      await lookAtServer(origin, () => token),
      await createRemoteClient(remoteAt, () => token).identity(),
    ];
    const reason = status === 200 ? "other" : "elsewhere";
    expect(found).toMatchObject(found.map(() => ({ ok: false, reason })));
    if (status !== 200) {
      const said = found.map((one) => (one.ok ? "" : one.message));
      expect(new Set(said).size).toBe(1);
      expect(JSON.stringify(found[0])).toContain("Ask the server's owner to remove it");
    }
  } finally {
    for (const one of [front, login]) {
      one.close();
      one.closeAllConnections();
    }
  }
  expect([seen.length, followed]).toEqual([7, 0]);
  expect(seen.join()).not.toMatch(/s3cret|4HN8|authorization|cookie/i);
});

const secret = () => "od_person_s3cret";
test("a sign-in page in front of some addresses alone is told, and given no code nor token", async () => {
  // What the server says to who shows nothing, but where the page is.
  let guarded = /never/;
  const seen: string[] = [];
  const front = createServer((req, res) => {
    const { url = "" } = req;
    if (guarded.test(url)) {
      seen.push(JSON.stringify(req.headers));
      req.on("data", (chunk) => seen.push(String(chunk)));
      return res.writeHead(302, { location: "/login" }).end();
    }
    req.resume();
    if (req.headers.authorization !== undefined && url === SESSION_PATH) {
      const projects = [{ id: "5a0b", name: "Shop", writes: true }];
      return res.end(
        JSON.stringify({ id: "a", name: "Ann", expiresAt: "2027-01-01T00:00:00.000Z", projects }),
      );
    }
    const invites = url.startsWith("/auth/") && url !== SESSION_PATH;
    res.writeHead(invites ? 405 : 401).end(words("No."));
  });
  const origin = await listen(front);
  const at = readRemoteAddress(`${origin}/projects/5a0b`);
  if (typeof at === "string") throw new Error(at);
  const elsewhere = { ok: false, reason: "elsewhere" };
  try {
    guarded = /^\/projects\//;
    expect(await lookAtServer(origin, secret)).toMatchObject(elsewhere);
    expect(await createRemoteClient(at, secret).identity()).toMatchObject(elsewhere);
    guarded = /^\/auth\/(?:invitation|device)/;
    const client = app("4HN80VC5RJ2D", origin);
    expect(await client.look()).toMatchObject(elsewhere);
    expect(await client.accept()).toMatchObject(elsewhere);
  } finally {
    front.close();
    front.closeAllConnections();
  }
  expect(seen).not.toEqual([]);
  expect(seen.join()).not.toMatch(/s3cret|4HN8|authorization/i);
});

test("one told to wait still has the code", async () => {
  await remote.restart({ limits: { requests: { burst: 1, perSecond: 0.001 } } });
  const code = invite(ann());
  expect((await app(code).look()).ok).toBe(true);
  expect((await send(DEVICE_PATH, { code, attempt: ATTEMPT })).status).toBe(429);
  await remote.restart();
  expect((await app(code).accept()).ok).toBe(true);
});
