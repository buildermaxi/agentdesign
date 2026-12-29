// The page of a server where one signs in (#270), on a server and a clock of the test's. The real
// ones, through a proxy and in a real browser, are in `packages/server/tests/smoke/remote.ts`.

import type { Account, SharedClientOptions, SyncClient, SyncStatus } from "@opendesign/core";
import { expect, spyOn, test } from "bun:test";
import { QUIET_LINK_MS } from "../src/following.ts";
import { AGAIN_MS, type Ask, startRemotePage } from "../src/remote-page.ts";
import { manualTimers, page, settle } from "./helpers.ts";

const ORIGIN = "https://design.example.com";
const TOKEN = "od_person_abc";
const SHOP = { id: "5a0b", name: "Shop", writes: true };
const BANK = { id: "ba4c", name: "Bank", writes: false };
const ANN: Account = {
  id: "a1",
  name: "Ann",
  expiresAt: "2027-01-27T12:00:00.000Z",
  projects: [SHOP, BANK],
};
const DESIGN = `opendesign://${SHOP.id}/d1/card.opendesign`;

function visit(path: string, start: { signedIn?: Account; up?: boolean } = {}) {
  const { window, container } = page();
  window.happyDOM.setURL(ORIGIN + path);
  const clock = manualTimers();
  /** The session, and whether the server answers. */
  const server = {
    session: start.signedIn ?? null,
    tokens: { [TOKEN]: ANN } as Record<string, Account>,
    up: start.up ?? true,
    /** What a proxy in front does with who it does not know. */
    elsewhere: false,
    /** Until when a look at the session waits for its answer. */
    held: null as Promise<void> | null,
  };
  const asks: string[] = [];
  const ask: Ask = async (method, body) => {
    asks.push(method);
    const session = server.session;
    if (method === "GET" && server.held !== null) {
      await server.held;
      return session === null ? { status: 401, text: "" } : null;
    }
    if (!server.up) return null;
    if (server.elsewhere) return { status: 302, text: "" };
    if (method === "DELETE") {
      server.session = null;
      return { status: 204, text: "" };
    }
    if (method === "POST") {
      const { token } = JSON.parse(body ?? "") as { token: string };
      if (token.startsWith("od_agent")) return { status: 403, text: "" };
      server.session = server.tokens[token] ?? null;
    }
    return server.session === null
      ? { status: 401, text: "" }
      : { status: 200, text: JSON.stringify(server.session) };
  };
  const reads: string[] = [];
  const get = async (target: string) => {
    reads.push(target);
    if (server.elsewhere) return { status: 302, text: "" };
    if (server.session === null) return { status: 401, text: "" };
    return {
      status: 200,
      text: JSON.stringify(
        target.endsWith("/files") ? { folder: "Shop", home: "/", projects: [] } : [],
      ),
    };
  };
  const links: { become(status: SyncStatus): void; closed: boolean }[] = [];
  const connect = (asked: SharedClientOptions): SyncClient => {
    let status: SyncStatus = { state: "connecting" };
    const link = {
      closed: false,
      become(next: SyncStatus) {
        status = next;
        asked.onStatus?.(next);
      },
    };
    links.push(link);
    return {
      get status() {
        return status;
      },
      document: null,
      scope: null,
      state: null,
      revision: 0,
      features: [],
      pending: 0,
      drafts: [],
      editor: "nobody",
      focus: () => undefined,
      select: () => undefined,
      close: () => void (link.closed = true),
    } as never as SyncClient;
  };
  const went: string[] = [];
  const remote = startRemotePage({
    origin: ORIGIN,
    container,
    ask,
    get,
    connect,
    go: (to) => went.push(to),
    reload: () => went.push("reload"),
    timers: clock.timers,
    installed: () => true,
    fonts: { set: { add: () => undefined }, make: () => ({}) as FontFace },
  });
  const gate = () => container.querySelector(".od-gate");
  const press = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find(
      (one) => one.textContent === label,
    );
    if (button === undefined) throw new Error(`No button says ${label}.`);
    button.click();
    await settle();
  };
  return {
    window,
    container,
    clock,
    server,
    asks,
    reads,
    links,
    went,
    remote,
    gate,
    press,
    title: () => gate()?.querySelector(".od-gate-title")?.textContent ?? null,
    problem: () => gate()?.querySelector('[role="alert"]')?.textContent ?? null,
    async signIn(token: string) {
      const field = gate()!.querySelector("input")!;
      field.value = token;
      field.dispatchEvent(new window.Event("input", { bubbles: true }) as never);
      await settle();
      await press("Sign in");
    },
  };
}

const PAGE = `/projects/${SHOP.id}`;

test("who opens a project signs in, then has its designs at its own addresses", async () => {
  const v = visit(PAGE);
  await settle();
  expect(v.title()).toBe("Sign in to design.example.com");
  expect(v.container.querySelector("input")!.type).toBe("password");
  expect(v.remote.view).toBeNull();
  expect(v.reads).toEqual([]);

  await v.signIn("od_person_wrong");
  expect(v.problem()).toContain("not valid");
  await v.signIn("od_agent_x");
  expect(v.problem()).toContain("an agent's");
  // Spaces come with a copy.
  await v.signIn(` ${TOKEN}\n`);
  expect(v.gate()).toBeNull();
  expect(v.container.querySelector(".od-home-title")?.textContent).toBe("Shop");
  expect(v.container.querySelector(".od-home-account")?.textContent).toBe("Signed in as Ann");
  expect(v.reads.length).toBeGreaterThan(0);
  await v.press("All projects");
  expect(v.went).toEqual(["/"]);
});

test("the tabs of a project are remembered apart from another's", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  expect(v.window.sessionStorage.getItem(`opendesign.tabs${PAGE}`)).toBe(JSON.stringify([DESIGN]));
  expect(v.window.sessionStorage.getItem("opendesign.tabs")).toBeNull();
  expect(v.container.querySelector(".od-tab-name")?.textContent).toBe("card");
});

test("with no project in the address, or one not given, the person's own are listed", async () => {
  for (const [path, problem] of [
    ["/", null],
    ["/projects/0dd0", "This project is not here, or you have no access to it."],
  ] as const) {
    const v = visit(path, { signedIn: ANN });
    // oxlint-disable-next-line no-await-in-loop -- one page after the other
    await settle();
    expect(v.problem()).toBe(problem);
    const links = [...v.gate()!.querySelectorAll("a")];
    expect(links.map((link) => [link.getAttribute("href"), link.textContent])).toEqual([
      [`/projects/${SHOP.id}`, "Shop"],
      [`/projects/${BANK.id}`, "BankView only"],
    ]);
    // oxlint-disable-next-line no-await-in-loop -- one page after the other
    await v.press("Sign out");
    expect(v.asks.at(-1)).toBe("DELETE");
    expect(v.went).toEqual(["/"]);
  }
});

test("a session that ends is asked for again over the page, which goes on after", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  const { view } = v.remote;
  v.links[0]!.become({ state: "live" });
  v.server.session = null;
  v.links[0]!.become({ state: "failed", reason: "access-ended", message: "It ended." });
  await settle();
  expect(v.problem()).toBe("Your session ended. Sign in again to go on.");
  // The page behind takes nothing, and is still there.
  expect(v.container.querySelector(".od-stage")?.hasAttribute("inert")).toBe(true);
  expect(v.links).toHaveLength(1);
  await v.signIn(TOKEN);
  expect(v.gate()).toBeNull();
  expect(v.container.querySelector(".od-stage")?.hasAttribute("inert")).toBe(false);
  expect(v.remote.view).toBe(view);
  expect(v.links).toHaveLength(2);
});

test("a link refused while it is made again, which a browser does not tell, is asked about", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.links[0]!.become({ state: "live" });
  v.links[0]!.become({ state: "connecting" });
  // The server is away: nothing to do but wait.
  v.server.up = false;
  v.clock.advance(QUIET_LINK_MS);
  await settle();
  expect(v.gate()).toBeNull();
  // It is back, without the session.
  Object.assign(v.server, { up: true, session: null });
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.problem()).toContain("Your session ended");
  // Another person: what is on the page is not theirs.
  v.server.tokens.od_person_eve = { ...ANN, id: "e1", name: "Eve" };
  await v.signIn("od_person_eve");
  // Its address stays, with its fragment: to go there again would load nothing.
  expect(v.went).toEqual(["reload"]);
});

test("a project taken back leaves what is on the page to be read", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.server.session = { ...ANN, projects: [BANK] };
  v.links[0]!.become({ state: "failed", reason: "access-ended", message: "It ended." });
  await settle();
  expect(v.gate()).toBeNull();
  expect(v.container.querySelector(".od-status")?.textContent).toContain("access-ended");
  // Given again, it goes on by itself.
  v.server.session = ANN;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.links).toHaveLength(2);
});

test("a server that does not answer is waited for, and a proxy's own sign-in is said", async () => {
  const v = visit(PAGE, { signedIn: ANN, up: false });
  await settle();
  expect(v.title()).toBe("The server does not answer");
  v.server.up = true;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.gate()).toBeNull();
  expect(v.remote.view).not.toBeNull();

  // Its session there ended while the page was open.
  v.server.elsewhere = true;
  v.server.session = null;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.title()).toBe("Sign in again");
  // Done in another tab, the page goes on by itself, with all that was on it.
  const open = spyOn(v.window, "open").mockImplementation(() => null as never);
  await v.press("Sign in in another tab");
  expect(open.mock.calls[0]?.[0] as never).toBe(`${ORIGIN}/` as never);
  // One look that finds nobody is not the last.
  v.server.up = false;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.title()).toBe("Sign in again");
  Object.assign(v.server, { up: true, elsewhere: false, session: ANN });
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.gate()).toBeNull();
  expect(v.went).toEqual([]);
});

test("an older look at the session says nothing over the sign-in that came after it", async () => {
  const v = visit(PAGE, { signedIn: ANN });
  await settle();
  v.server.session = null;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.problem()).toContain("Your session ended");
  const look = Promise.withResolvers<void>();
  v.server.held = look.promise;
  v.clock.advance(AGAIN_MS);
  await settle();
  await v.signIn(TOKEN);
  expect(v.gate()).toBeNull();
  look.resolve();
  await settle();
  expect(v.gate()).toBeNull();
});
