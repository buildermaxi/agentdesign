// The page of a server where one signs in (#270), on a server and a clock of the test's. The real
// ones, through a proxy and in a real browser, are in `packages/server/tests/smoke/remote.ts`.

import {
  type Account,
  INVITATION_PATH,
  type SharedClientOptions,
  type SyncClient,
  type SyncStatus,
} from "@opendesign/core";
import { expect, spyOn, test } from "bun:test";
import { FILES_EVERY_MS } from "../src/browser.ts";
import { QUIET_LINK_MS } from "../src/following.ts";
import { addedImage, AGAIN_MS, type Ask, inTurn, startRemotePage } from "../src/remote-page.ts";
import { manualTimers, page, settle } from "./helpers.ts";

const CODE = "4HN80VC5RJ2D";
const LINK = "#code=4HN8-0VC5-RJ2D";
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
/** How the server itself refuses. */
const refusal = (message: string, data?: object) => ({
  status: 401,
  text: JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message, data }, id: null }),
});
const NOBODY = refusal("No valid credential.");
const USED = refusal("This code was used already.", { reason: "used" });
const DESIGN = `opendesign://${SHOP.id}/d1/card.opendesign`;

function visit(path: string, start: { signedIn?: Account; up?: boolean } = {}) {
  const { window, container } = page();
  window.happyDOM.setURL(ORIGIN + path);
  const clock = manualTimers();
  /** The session, and whether the server answers. */
  const server = {
    session: start.signedIn ?? null,
    tokens: { [TOKEN]: ANN } as Record<string, Account>,
    /** Which attempt used each code. */
    codes: { [CODE]: null } as Record<string, string | null>,
    /** The project the codes are for. */
    invites: SHOP,
    /** The next answer is lost, once the request was made. */
    loses: false,
    up: start.up ?? true,
    /** What a proxy in front does with who it does not know. */
    elsewhere: false,
    /** What it answers then. */
    front: { status: 302, text: "" },
    /** Until when the next look at the session waits for its answer. */
    held: null as Promise<void> | null,
  };
  const asks: string[] = [];
  const bodies: string[] = [];
  /** What the page sent while another page was in front: what that one has. */
  const atFront: string[] = [];
  /** The codes the page asked about, without using them. */
  const looks: string[] = [];
  const ask: Ask = async (method, body, at) => {
    if (server.elsewhere && body !== undefined) atFront.push(body);
    if (at === INVITATION_PATH) {
      if (method === "GET") {
        if (!server.up) return null;
        return server.elsewhere ? server.front : { ...refusal("Only POST."), status: 405 };
      }
      const { code = "" } = JSON.parse(body ?? "") as Record<string, string>;
      looks.push(code);
      if (!server.up) return null;
      if (server.elsewhere) return server.front;
      if (server.codes[code] === null) {
        const { name, writes, id } = server.invites;
        const project = { id, name, writes };
        const expiresAt = "2026-12-29T14:05:00.000Z";
        return { status: 200, text: JSON.stringify({ name: "Ann", project, expiresAt }) };
      }
      return USED;
    }
    asks.push(method);
    const session = server.session;
    if (method === "GET" && server.held !== null) {
      const { held } = server;
      server.held = null;
      await held;
      return session === null ? NOBODY : null;
    }
    if (!server.up) return null;
    if (server.elsewhere) return server.front;
    if (method === "DELETE") {
      server.session = null;
      return { status: 204, text: "" };
    }
    if (method === "POST") {
      bodies.push(body ?? "");
      const { token = "", code, attempt } = JSON.parse(body ?? "") as Record<string, string>;
      if (token.startsWith("od_agent")) return { ...refusal("This is an agent's."), status: 403 };
      if (code === undefined) server.session = server.tokens[token] ?? null;
      else {
        const former = server.codes[code];
        if (former !== null && former !== attempt) {
          return USED;
        }
        server.codes[code] = attempt ?? "";
        server.session = ANN;
      }
      if (server.loses) {
        server.loses = false;
        return null;
      }
    }
    return server.session === null ? NOBODY : { status: 200, text: JSON.stringify(server.session) };
  };
  const reads: string[] = [];
  const get = async (target: string) => {
    reads.push(target);
    if (server.elsewhere) return server.front;
    if (server.session === null) return NOBODY;
    return {
      status: 200,
      text: JSON.stringify(
        target.endsWith("/files") ? { folder: "Shop", home: "/", projects: [] } : [],
      ),
    };
  };
  const links: { become(status: SyncStatus): void; closed: boolean; asked: string[] }[] = [];
  const connect = (asked: SharedClientOptions): SyncClient => {
    let status: SyncStatus = { state: "connecting" };
    const link = {
      closed: false,
      asked: [] as string[],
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
      current: false,
      features: [],
      pending: 0,
      drafts: [],
      editor: "nobody",
      focus: () => undefined,
      select: () => undefined,
      retry: () => void link.asked.push("retry"),
      pause: () => void link.asked.push("pause"),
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
    looks,
    bodies,
    atFront,
    reads,
    links,
    went,
    remote,
    gate,
    press,
    title: () => gate()?.querySelector(".od-gate-title")?.textContent ?? null,
    text: () => gate()?.querySelector(".od-gate-text")?.textContent ?? null,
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
const IN_FRONT = "Another sign-in page is in front of the server";

const failed = (message: string) => ({ ok: false, reason: "failed", message }) as const;
test("what the server says of an image it was sent is what the person reads", () => {
  const src = `asset://${"a".repeat(64)}`;
  const added = { src, type: "image/png", width: 20, height: 10 };
  expect(addedImage({ status: 201, text: JSON.stringify(added) })).toEqual({
    ok: true,
    src,
    width: 20,
    height: 10,
  });
  const large = { error: { reason: "too-large", message: "The image is too large." } };
  expect(addedImage({ status: 413, text: JSON.stringify(large) })).toEqual(
    failed("The image is too large."),
  );
  expect(addedImage(NOBODY)).toEqual(failed("No valid credential."));
  for (const none of [null, { status: 502, text: "<html>" }, { status: 201, text: "{}" }]) {
    expect(addedImage(none)).toEqual(failed("the server did not take the image. Try again."));
  }
});

test("images go to the server one after the other, which takes few at once", async () => {
  const answers: (() => void)[] = [];
  const send = inTurn(
    () =>
      new Promise((resolve, reject) => {
        const { length } = answers;
        answers.push(() =>
          length === 0 ? reject(new Error("away")) : resolve({ status: 201, text: `${length}` }),
        );
      }),
  );
  const all = Promise.all([1, 2, 3].map((byte) => send("", new Uint8Array([byte]))));
  for (let sent = 1; sent <= 3; sent++) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await settle();
    expect(answers).toHaveLength(sent);
    answers.at(-1)!();
  }
  // One that is lost does not hold the next ones.
  expect(await all).toEqual([null, { status: 201, text: "1" }, { status: 201, text: "2" }]);
});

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

test("the MCP URL it copies is the server's, whatever project it shows", async () => {
  const v = visit(PAGE, { signedIn: ANN });
  await settle();
  await v.press("Copy MCP URL");
  await settle();
  expect(v.container.textContent).toContain(`${ORIGIN}/mcp`);
  expect(v.container.textContent).not.toContain(`${PAGE}/mcp`);
});

test("the code of a link leaves the address at once, and is used when the person says so", async () => {
  const v = visit(PAGE + LINK);
  expect(v.window.location.href).toBe(ORIGIN + PAGE);
  await settle();
  // Filled in, and nothing more: the server was only asked who is signed in, and what it is for.
  expect(v.container.querySelector("input")!.value).toBe("4HN8-0VC5-RJ2D");
  expect(v.asks).toEqual(["GET"]);
  // The answer is lost: the same code goes again, as the same attempt.
  v.server.loses = true;
  await v.press("Sign in");
  expect(v.problem()).toContain("does not answer");
  await v.press("Sign in");
  expect(v.gate()).toBeNull();
  expect(v.bodies).toHaveLength(2);
  expect(v.bodies[1]).toBe(v.bodies[0]!);
  expect(JSON.parse(v.bodies[0]!)).toEqual({
    code: CODE,
    attempt: expect.stringMatching(/^[0-9a-f]{64}$/) as never,
  });
  // It is no design's name, as anything else there is.
  expect(v.container.querySelector(".od-tab-name")).toBeNull();
  expect(v.window.sessionStorage.getItem(`opendesign.tabs${PAGE}`)).toBe("[]");
});

test("a link says who it signs in, to what and until when, before it is used", async () => {
  const until = new Date("2026-12-29T14:05:00.000Z").toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const v = visit(PAGE + LINK);
  await settle();
  expect(v.looks).toEqual([CODE]);
  expect(v.text()).toBe(
    `The code of your link signs this browser in as Ann, to edit Shop. It works once, until ${until}.`,
  );
  expect(v.bodies).toEqual([]);

  // One that is only to be viewed.
  v.server.codes["0000000000AB"] = null;
  v.server.invites = BANK;
  v.window.location.hash = "#code=0000-0000-00AB";
  await settle();
  expect(v.looks).toEqual([CODE, "0000000000AB"]);
  expect(v.text()).toContain("as Ann, to view Bank.");
  // The same link again.
  v.window.location.hash = "#code=0000-0000-00AB";
  await settle();
  expect(v.text()).toContain("as Ann, to view Bank.");
});

test("a link that is good no more says so at once, and one not known is still there to use", async () => {
  const used = visit(PAGE + LINK);
  used.server.codes[CODE] = "someone else's";
  await settle();
  expect(used.problem()).toBe("This code was used already.");

  const away = visit(PAGE + LINK);
  away.server.held = Promise.resolve();
  Object.assign(away.server, { elsewhere: true, front: { status: 502, text: "Bad gateway" } });
  await settle();
  expect(away.text()).toBe("The code of your link is filled in. It signs in this browser, once.");
  expect(away.problem()).toBe("");
  away.server.elsewhere = false;
  await away.press("Sign in");
  expect(away.gate()).toBeNull();
});

test("what a link is for takes nothing off what the page said", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.window.location.hash = LINK;
  await settle();
  expect(v.looks).toEqual([]);
  v.links[0]!.become({ state: "live" });
  v.server.session = null;
  v.links[0]!.become({ state: "failed", reason: "access-ended", message: "It ended." });
  await settle();
  expect(v.gate()?.textContent).toContain("as Ann");
  expect(v.problem()).toBe("Your session ended.");
});

test("a page with no link asks for a code or a token", async () => {
  const v = visit(PAGE);
  await settle();
  expect(v.text()).toBe("Type the code or paste the token the owner of this server gave you.");
  expect(v.looks).toEqual([]);
  // What is typed is asked about only as it is used.
  await v.signIn(CODE);
  expect(v.looks).toEqual([]);
  expect(v.gate()).toBeNull();
});

test("a code typed is one too, and one refused says why", async () => {
  const v = visit(PAGE);
  await settle();
  v.server.codes[CODE] = "someone else's";
  await v.signIn(" 4hn8 0vc5 rj2d");
  expect(v.problem()).toBe("This code was used already.");
  await v.signIn(TOKEN);
  expect(v.gate()).toBeNull();
});

test("a link opened in a page that is there names no design, and signs no one else in", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.window.location.hash = LINK;
  await settle();
  expect(v.window.location.href).toBe(ORIGIN + PAGE);
  expect(v.bodies).toEqual([]);
  expect(v.links).toHaveLength(1);
  expect(v.window.sessionStorage.getItem(`opendesign.tabs${PAGE}`)).toBe(JSON.stringify([DESIGN]));
  // Once the session ends, it is there to sign in again.
  v.server.session = null;
  v.links[0]!.become({ state: "failed", reason: "access-ended", message: "It ended." });
  await settle();
  expect(v.container.querySelector<HTMLInputElement>(".od-gate input")!.value).toContain("4HN8");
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
  expect(v.title()).toBe("Sign in again to design.example.com");
  expect(v.problem()).toBe("Your session ended.");
  // Nothing is reconnecting: somebody has to sign in.
  expect(v.container.querySelector(".od-connection") === null).toBe(true);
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

test("a session that ended is asked about no more: what is said in the form stays", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.links[0]!.become({ state: "live" });
  v.links[0]!.become({ state: "connecting", stuck: "link" });
  v.server.session = null;
  v.clock.advance(QUIET_LINK_MS);
  await settle();
  expect(v.problem()).toContain("Your session ended");
  expect(v.links[0]!.asked).toEqual(["pause"]);
  v.server.codes[CODE] = "someone else's";
  await v.signIn(CODE);
  expect(v.problem()).toBe("This code was used already.");
  const { length } = v.asks;
  // Another network is no other session.
  v.window.dispatchEvent(new v.window.Event("online"));
  for (let i = 0; i < 10; i++) {
    v.clock.advance(AGAIN_MS);
    // oxlint-disable-next-line no-await-in-loop -- one look after the other
    await settle();
  }
  expect(v.links[0]!.asked).toEqual(["pause"]);
  expect(v.asks).toHaveLength(length);
  expect(v.problem()).toBe("This code was used already.");

  // Looked at again, it is still over; then someone signed in in another tab.
  v.window.dispatchEvent(new v.window.Event("focus"));
  await settle();
  expect(v.asks).toHaveLength(length + 1);
  expect(v.problem()).toBe("This code was used already.");
  v.server.session = ANN;
  v.window.dispatchEvent(new v.window.Event("focus"));
  await settle();
  expect(v.gate()).toBeNull();
  expect(v.links[0]!.asked).toEqual(["pause", "retry"]);
  expect(v.links).toHaveLength(1);
});

test("signed in again without the project, its designs ask once more: the server says why not", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.links[0]!.become({ state: "live" });
  v.links[0]!.become({ state: "connecting", stuck: "link" });
  v.server.session = null;
  v.clock.advance(QUIET_LINK_MS);
  await settle();
  v.server.tokens[TOKEN] = { ...ANN, projects: [BANK] };
  await v.signIn(TOKEN);
  expect(v.gate()).toBeNull();
  expect(v.links[0]!.asked).toEqual(["pause", "retry"]);
});

test("Home reads nothing more once the session ended, until someone signs in", async () => {
  const v = visit(PAGE, { signedIn: ANN });
  await settle();
  v.server.session = null;
  const later = async () => {
    v.clock.advance(FILES_EVERY_MS);
    await settle();
  };
  await later();
  expect(v.problem()).toContain("Your session ended");
  const { length } = v.reads;
  await later();
  await later();
  v.window.dispatchEvent(new v.window.Event("online"));
  v.window.dispatchEvent(new v.window.Event("focus"));
  v.window.document.dispatchEvent(new v.window.Event("visibilitychange"));
  await later();
  expect(v.reads).toHaveLength(length);
  await v.signIn(TOKEN);
  expect(v.reads.slice(length)).toContain("/sync/files");
  const back = v.reads.length;
  await later();
  expect(v.reads.length).toBeGreaterThan(back);
});

test.each([
  ["sends elsewhere", 302, ""],
  ["refuses in its own page", 401, "<h1>Sign in</h1>"],
  ["checks the browser", 403, "<h1>Just a moment...</h1>"],
])(
  "another sign-in page that %s is said in place of the form, and has no token",
  async (_, ...front) => {
    const v = visit(PAGE);
    await settle();
    v.server.elsewhere = true;
    v.server.front = { status: front[0], text: front[1] };
    await v.signIn(TOKEN);
    expect(v.atFront).toEqual([]);
    expect(v.title()).toBe(IN_FRONT);
    v.server.elsewhere = false;
    v.clock.advance(AGAIN_MS);
    await settle();
    expect(v.title()).toBe("Sign in to design.example.com");
  },
);

test.each([
  ["with 200", 200],
  ["with 503", 503],
])("a page that answers %s in place of the server is given no token", async (_, status) => {
  const v = visit(PAGE);
  await settle();
  Object.assign(v.server, { elsewhere: true, front: { status, text: "<h1>Sign in</h1>" } });
  await v.signIn(TOKEN);
  expect(v.atFront).toEqual([]);
  expect(v.gate()?.textContent).toContain("does not answer");
  v.server.elsewhere = false;
  await v.signIn(TOKEN);
  expect(v.gate()).toBeNull();
});

test("a link opened over the form, another sign-in page in front since, keeps its code", async () => {
  const v = visit(PAGE);
  await settle();
  v.server.elsewhere = true;
  v.window.location.hash = LINK;
  await settle();
  expect(v.atFront).toEqual([]);
  expect(v.title()).toBe(IN_FRONT);
  // Once it is gone, the code is asked about, and says who it is for.
  v.server.elsewhere = false;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.looks).toEqual([CODE]);
  expect(v.gate()?.textContent).toContain("as Ann, to edit Shop");
});

test("a project taken back leaves what is on the page to be read", async () => {
  const v = visit(`${PAGE}#${encodeURIComponent(DESIGN)}`, { signedIn: ANN });
  await settle();
  v.server.session = { ...ANN, projects: [BANK] };
  v.links[0]!.become({ state: "failed", reason: "access-ended", message: "It ended." });
  await settle();
  expect(v.gate()).toBeNull();
  expect(v.container.querySelector(".od-status")?.textContent).toContain(
    "You no longer have access to card. The owner of the server can give it back.",
  );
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
  expect(v.title()).toBe(IN_FRONT);
  // Done in another tab, the page goes on by itself, with all that was on it.
  const open = spyOn(v.window, "open").mockImplementation(() => null as never);
  await v.press("Open it in another tab");
  expect(open.mock.calls[0]?.[0] as never).toBe(`${ORIGIN}/` as never);
  // One look that finds nobody is not the last.
  v.server.up = false;
  v.clock.advance(AGAIN_MS);
  await settle();
  expect(v.title()).toBe(IN_FRONT);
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
  v.window.dispatchEvent(new v.window.Event("focus"));
  await settle();
  await v.signIn(TOKEN);
  expect(v.gate()).toBeNull();
  look.resolve();
  await settle();
  expect(v.gate()).toBeNull();
});
