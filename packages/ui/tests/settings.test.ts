import { expect, test } from "bun:test";
import {
  type AppSettings,
  type BridgeApi,
  type CodeAnswer,
  invitationLink,
  type MainMessage,
  type RendererMessage,
  type ServerEntry,
} from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import { manualTimers, page, settle } from "./helpers.ts";
import { placesOf, SHOP } from "./places.ts";
import { timeAt } from "../src/time-ago.ts";

const FILES = {
  type: "projects",
  report: {
    folder: "/Users/me/Documents/agentdesign",
    home: "/Users/me",
    projects: [],
  },
  message: null,
} as const satisfies MainMessage;

const SERVER = SHOP.origin;
const TABS = {
  type: "tabs",
  report: {
    tabs: ["Traverse", "Forma Studio"].map((name, index) => ({
      id: index + 1,
      name,
      path: `/${name}.opendesign`,
      source: index === 0 ? null : { origin: SERVER, project: "5a0b", name: "Shop" },
      unsaved: false,
      agents: [],
    })),
    active: null,
    makes: { source: null },
    windowButtons: false,
  },
} as const satisfies MainMessage;

async function open(
  settings: AppSettings = { appearance: "system" },
  more: Partial<Parameters<typeof startRenderer>[0]> = {},
) {
  const { window, container } = page();
  let listener: ((message: MainMessage) => void) | undefined;
  const sent: RendererMessage[] = [];
  const bridge: BridgeApi = {
    send: (message) => sent.push(message),
    onMessage: (callback) => {
      listener = callback;
    },
  };
  startRenderer({ bridge, container, ...more });
  const deliver = async (message: MainMessage) => {
    listener?.(message);
    await settle();
  };
  const q = (selector: string) => container.querySelector<HTMLElement>(selector);
  const escape = async (target: Element) => {
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    await settle();
  };
  const button = (label: string) =>
    [...container.querySelectorAll<HTMLElement>("button")].find(
      (each) => (each.getAttribute("aria-label") ?? each.textContent) === label,
    )!;
  await deliver(FILES);
  await deliver({ type: "settings", settings });
  sent.length = 0;
  return { window, container, sent, deliver, q, escape, button };
}

test("Settings take the place of Home, with the focus, and give both back", async () => {
  const s = await open();
  const home = () => s.q(".od-empty")!.hidden;
  const focused = () => s.container.ownerDocument.activeElement;
  expect(home()).toBe(true);
  expect(focused()).toBe(s.q(".od-settings"));
  const gear = s.button("Settings");
  expect(gear.getAttribute("aria-pressed")).toBe("true");
  // No tab is the one shown.
  expect(s.q('[data-active="true"]')).toBeNull();

  await s.deliver({ type: "settings", settings: null });
  expect(s.q(".od-settings")).toBeNull();
  expect(home()).toBe(false);
  expect(focused()).toBe(s.q(".od-home"));
  expect(gear.getAttribute("aria-pressed")).toBe("false");
  expect(s.q(".od-tab-home")?.getAttribute("data-active")).toBe("true");
});

test("the image library opened over Settings goes with them (#111)", async () => {
  const s = await open();
  const library = () => s.q(".od-library-area")!;
  await s.deliver({ type: "menu", action: "image-library" });
  expect(library().hidden).toBe(false);
  await s.deliver({ type: "settings", settings: null });
  expect(library().hidden).toBe(true);
  expect(s.q(".od-empty")!.hidden).toBe(false);
  // Home's own stays, whatever the main process tells of Settings.
  await s.deliver({ type: "menu", action: "image-library" });
  await s.deliver({ type: "settings", settings: null });
  expect(library().hidden).toBe(false);
});

test("the gear and Escape ask the main process, which knows what was shown", async () => {
  const s = await open();
  s.button("Settings").click();
  expect(s.sent.at(-1)).toEqual({ type: "run-action", action: "settings" });
  await s.escape(s.q(".od-settings")!);
  expect(s.sent.at(-1)).toEqual({ type: "settings-close" });
  // Wherever the focus is.
  s.sent.length = 0;
  await s.escape(s.container.ownerDocument.body);
  expect(s.sent).toEqual([{ type: "settings-close" }]);
});

test("Escape closes the shortcuts shown over Settings, and only them", async () => {
  const s = await open();
  s.button("Show").click();
  await settle();
  const list = s.q(".od-palette-input") ?? s.q('[role="dialog"]')!;
  expect(list).not.toBeNull();
  s.sent.length = 0;
  await s.escape(list);
  expect(s.sent.filter(({ type }) => type === "settings-close")).toEqual([]);
  expect(s.q(".od-palette-input") ?? s.q('[role="dialog"]')).toBeNull();
});

test("the appearance set is pressed, and another one is asked for", async () => {
  const s = await open({ appearance: "dark" });
  const pressed = () =>
    [...s.container.querySelectorAll('.od-settings [aria-pressed="true"]')].map(
      (each) => each.textContent,
    );
  expect(pressed()).toEqual(["Dark"]);
  s.button("Appearance: Light").click();
  expect(s.sent).toEqual([{ type: "appearance", appearance: "light" }]);
  await s.deliver({ type: "settings", settings: { appearance: "light" } });
  expect(pressed()).toEqual(["Light"]);
});

test("the projects folder is Home's, changed the same way, and says what came of it", async () => {
  const s = await open();
  expect(s.q(".od-settings")?.textContent).toContain("Documents / agentdesign");
  s.button("Change…").click();
  expect(s.sent).toEqual([{ type: "projects-folder" }]);
  await s.deliver({
    ...FILES,
    report: { ...FILES.report, folder: "/designs" },
    message: "The projects folder is now /designs.",
  });
  expect(s.q(".od-settings")?.textContent).toContain("/designs");
  expect(s.q('.od-settings [role="status"]')?.textContent).toBe(
    "The projects folder is now /designs.",
  );
});

test("on a server elsewhere, no folder of this machine is changed", async () => {
  const s = await open();
  await s.deliver({ type: "settings", settings: null });
  await s.deliver({ type: "places", report: placesOf({ here: "5a0b", servers: [SHOP] }) });
  await s.deliver({ type: "settings", settings: { appearance: "system" } });
  expect(s.q(".od-settings")?.textContent).not.toContain("Projects folder");
});

/** The Servers of the Settings, with `report`. */
async function servers(report: Parameters<typeof placesOf>[0], more?: Parameters<typeof open>[1]) {
  const s = await open(undefined, more);
  await s.deliver({ type: "places", report: placesOf(report) });
  s.button("Servers").click();
  await settle();
  const text = () => s.q(".od-settings-content")?.textContent ?? "";
  const type = async (name: string, value: string) => {
    const label = [...s.container.querySelectorAll("label")].find((each) =>
      each.textContent?.startsWith(name),
    )!;
    const field = label.querySelector("input")!;
    field.value = value;
    field.dispatchEvent(new s.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
  };
  const dialog = () => s.q('[role="dialog"]');
  const inDialog = (label: string) =>
    [...(dialog()?.querySelectorAll("button") ?? [])].find((each) => each.textContent === label)!;
  /** What the page asked of the main process, but for the actions it may run. */
  const asked = () => s.sent.filter((message) => message.type !== "availability");
  return { ...s, text, type, dialog, inDialog, asked };
}

test("with no server, the section says how to have one, and copies the commands", async () => {
  const s = await servers({});
  expect(s.text()).toContain("This computer");
  expect(s.text()).toContain("Documents / agentdesign");
  expect(s.text()).toContain("In Home");
  // A version is published: the two commands are the way, and nothing says to wait for one.
  expect(s.text()).toMatch(/Set one up on a Linux machine\s*curl .*agentdesign up/s);
  // Into a pipe, a download that fails would pass for a success. The last part has the shell of a new user
  // find the command, which the second one is.
  expect(s.text()).toContain(
    'install.sh && sh install-agentdesign.sh && export PATH="$HOME/.local/bin:$PATH"',
  );
  s.button("Copy the command that starts it").click();
  expect(s.asked()).toEqual([{ type: "place-copy", what: "up" }]);
  await s.deliver({ type: "place-copied", what: "up", ok: true });
  expect(s.q('.od-settings-content [role="status"]')?.textContent).toBe("Copied");
  s.button("Read the guide").click();
  expect(s.asked().at(-1)).toEqual({ type: "server-guide" });
});

test("a server shows who the person is there, and its projects", async () => {
  const s = await servers({ servers: [SHOP] });
  expect(s.text()).toContain("Connected · Signed in as Ann · Access until 28 Mar 2027");
  expect(
    [...s.container.querySelectorAll(".od-place-project")].map((one) => one.textContent),
  ).toEqual(["ShopCan editOpen", "BankView onlyOpen"]);
  await s.deliver({ type: "places", report: placesOf({ here: "7c1d", servers: [SHOP] }) });
  expect(s.q(".od-place-project:last-child")?.textContent).toBe("BankView onlyIn Home");
  s.button("Open this computer").click();
  expect(s.asked()).toEqual([{ type: "place-open", place: null }]);
});

/** An outage since 14:32, looked at again 8 s after `NOW`. */
const NOW = Date.parse("2026-12-29T14:40:00.000Z");
const OUTAGE = {
  step: "network",
  since: "2026-12-29T14:32:00.000Z",
  message: `${SERVER} does not answer (ECONNREFUSED).`,
  outage: true,
} as const;
const DOWN: ServerEntry["link"] = {
  lastSeen: "2026-12-29T14:31:00.000Z",
  problem: OUTAGE,
  nextTry: new Date(NOW + 8_000).toISOString(),
  paused: null,
};

test("each problem of a server says what to do about it", async () => {
  const clock = manualTimers();
  let now = NOW;
  const s = await servers({}, { timers: clock.timers, now: () => now });
  const show = (state: ServerEntry["state"], more: Partial<ServerEntry> = {}) =>
    s.deliver({
      type: "places",
      report: placesOf({ servers: [{ ...SHOP, state, ...more }] }),
    });
  await show({ is: "away" }, { link: DOWN });
  expect(s.text()).toContain("The server does not answer. It may be off, or on a network");
  // How it failed is for who looks for it, not the main sentence.
  expect(s.text()).not.toContain("ECONNREFUSED");
  expect(s.text()).toContain(`Last connected ${timeAt(Date.parse(DOWN.lastSeen!))}`);
  expect(s.text()).toContain("Next try in 8 s");
  now += 3_000;
  clock.advance(1_000);
  await settle();
  expect(s.text()).toContain("Next try in 5 s");
  expect(s.q(".od-settings-content [role=status], .od-settings-content [aria-live]")?.textContent)
    // Nothing counts down aloud.
    .not.toContain("Next try");
  expect(s.q(".od-place-project") === null).toBe(true);
  s.button("Retry design.example.com now").click();
  expect(s.asked()).toEqual([{ type: "server-look", origin: SERVER }]);
  await show({ is: "away" }, { busy: true, link: { ...DOWN, nextTry: null } });
  expect(s.button("Retry design.example.com now").textContent).toBe("Trying…");
  expect(s.text()).toContain("Trying now…");
  await show({ is: "away" }, { link: { ...DOWN, problem: { ...OUTAGE, step: "server" } } });
  expect(s.text()).toContain("The server is there, but it cannot answer now.");
  await show({ is: "signed-out", ended: true });
  expect(s.text()).toContain("Your access ended. Ask the owner of the server for a new code");
  expect(s.button("Sign in to design.example.com").textContent).toBe("Sign in again");
  expect(s.q(".od-place-project") === null).toBe(true);
  // The person signed out: nothing ended by itself.
  await show({ is: "signed-out" });
  expect(s.text()).toContain("You are not signed in here.");
  expect(s.text()).not.toContain("ended");
  const { outage: _, ...problem } = OUTAGE;
  const message = "The server cannot be used: update it.";
  await show(
    { is: "refused", message },
    { link: { ...DOWN, problem: { ...problem, step: "server", message } } },
  );
  expect(s.text()).toContain(message);
  expect(s.button("Retry design.example.com now")).toBeDefined();
  await show({ is: "in", name: "Ann", until: "2027-03-28T12:00:00.000Z" }, { projects: [] });
  expect(s.text()).toContain("No project yet: the owner of the server gives the access");
});

/** The names of the actions on the server, once its menu is open. */
async function actionsOf(s: Awaited<ReturnType<typeof servers>>) {
  s.button("Actions on design.example.com").click();
  await settle();
  return [...s.container.querySelectorAll(".od-option")].map((one) => one.textContent);
}

test("reconnecting is paused from the menu while there is a problem, and resumed in one press", async () => {
  const down = { ...SHOP, state: { is: "away" }, link: DOWN } as const;
  const s = await servers({ servers: [down] }, { now: () => NOW });
  expect(await actionsOf(s)).toEqual([
    "Pause reconnecting",
    "Copy address",
    "Sign out…",
    "Forget on this device…",
  ]);
  s.q('.od-option[data-value="pause"]')!.click();
  await settle();
  expect(s.asked()).toEqual([{ type: "server-pause", origin: SERVER }]);
  const paused = { ...DOWN, nextTry: null, paused: "2026-12-29T14:41:00.000Z" };
  await s.deliver({
    type: "places",
    report: placesOf({ servers: [{ ...down, link: paused }] }),
  });
  expect(s.text()).toContain("Reconnecting is paused, until you resume it or agentdesign starts");
  expect(s.text()).not.toContain("does not answer");
  expect(s.text()).not.toContain("Next try");
  expect(await actionsOf(s)).not.toContain("Pause reconnecting");
  s.button("Resume reconnecting to design.example.com").click();
  expect(s.asked().at(-1)).toEqual({ type: "server-look", origin: SERVER });
});

test("signing out is asked first, with the designs that may have what the server has not", async () => {
  const s = await servers({ servers: [SHOP] });
  const tabs = TABS.report.tabs.map((tab) => Object.assign({}, tab, { unsaved: true }));
  await s.deliver({ ...TABS, report: { ...TABS.report, tabs } });
  s.sent.length = 0;
  // Connected, there is nothing to pause.
  expect(await actionsOf(s)).not.toContain("Pause reconnecting");
  s.q('.od-option[data-value="sign-out"]')!.click();
  await settle();
  const said = s.dialog()?.textContent;
  expect(said).toContain("Sign out of design.example.com?");
  expect(said).toContain("keeps the address");
  expect(said).toContain("Forma Studio closes in this window.");
  expect(said).toContain("Forma Studio has changes the server may not have.");
  expect(said).not.toContain("Traverse");
  expect(said).toContain("its agents go on");
  expect(s.asked()).toEqual([]);
  s.inDialog("Sign out").click();
  expect(s.asked()).toEqual([{ type: "sign-out", origin: SERVER }]);
});

test("asked for from a canvas, Settings open on that server", async () => {
  const s = await open();
  await s.deliver({ type: "settings", settings: null });
  await s.deliver({ type: "places", report: placesOf({ servers: [SHOP] }) });
  await s.deliver({ type: "settings", settings: { appearance: "system" }, server: SERVER });
  expect(s.container.ownerDocument.activeElement?.getAttribute("aria-label")).toBe(
    "design.example.com",
  );
});

test("a project opens at once: nothing of this machine closes or ends for it", async () => {
  const s = await servers({ servers: [SHOP] });
  await s.deliver(TABS);
  s.sent.length = 0;
  s.button("Open Shop, on design.example.com").click();
  await settle();
  expect(s.dialog()).toBeNull();
  expect(s.asked()).toEqual([{ type: "place-open", place: { origin: SERVER, project: "5a0b" } }]);
});

test("forgetting a server is asked first", async () => {
  const s = await servers({ servers: [SHOP], here: "5a0b" });
  await s.deliver(TABS);
  s.sent.length = 0;
  s.button("Actions on design.example.com").click();
  await settle();
  s.q('.od-option[data-value="remove"]')!.click();
  await settle();
  expect(s.dialog()?.textContent).toContain("Forget design.example.com on this computer?");
  expect(s.dialog()?.textContent).toContain("its agents go on");
  expect(s.dialog()?.textContent).toContain("Home goes back to the designs of this computer.");
  // Its designs alone.
  expect(s.dialog()?.textContent).toContain("Forma Studio closes in this window.");
  expect(s.dialog()?.textContent).not.toContain("Traverse");
  expect(s.asked()).toEqual([]);
  s.inDialog("Forget server").click();
  expect(s.asked()).toEqual([{ type: "server-remove", origin: SERVER }]);
});

test("two designs of one name say their project before their server is forgotten", async () => {
  const s = await servers({ servers: [SHOP], here: "5a0b" });
  const tab = TABS.report.tabs.find(({ source }) => source?.origin === SERVER);
  const bank = { ...tab!, id: 90, source: { ...tab!.source!, project: "ba4c", name: "Bank" } };
  await s.deliver({ ...TABS, report: { ...TABS.report, tabs: [...TABS.report.tabs, bank] } });
  s.button("Actions on design.example.com").click();
  await settle();
  s.q('.od-option[data-value="remove"]')!.click();
  await settle();
  expect(s.dialog()?.textContent).toContain(
    `${tab!.name} (${tab!.source!.name}) and ${tab!.name} (Bank) close in this window.`,
  );
});

test("Home may be asked for from Settings, which are over it", async () => {
  const s = await open();
  const available = () =>
    s.sent
      .flatMap((message) => (message.type === "availability" ? [message.available] : []))
      .at(-1);
  // Told of again as Settings come: `open` forgets what was said before.
  await s.deliver({ type: "settings", settings: null });
  expect(available()).not.toContain("home");
  await s.deliver({ type: "settings", settings: { appearance: "system" } });
  expect(available()).toContain("home");
});

test("a dialog of Settings goes with them, and its answer comes too late", async () => {
  const s = await codeDialog({ servers: [SHOP] }, "Add server");
  await s.type("Address", LINK);
  s.inDialog("Add server").click();
  await settle();
  const { ask } = s.codes().at(-1)!;
  await s.deliver({ type: "settings", settings: null });
  expect(s.dialog()).toBeNull();
  expect(s.container.ownerDocument.activeElement).toBe(s.q(".od-home"));
  // Another dialog is not this one's to close or to write in.
  await s.deliver({ type: "settings", settings: { appearance: "system" } });
  s.button("General").click();
  await settle();
  s.button("Show").click();
  await settle();
  const shown = () => s.dialog()?.textContent;
  const before = shown();
  expect(before).toBeDefined();
  await s.answer({ is: "in" }, ask);
  expect(shown()).toBe(before);
});

const CODE = "4HN80VC5RJ2D";
const SHOWN = "4HN8-0VC5-RJ2D";
const LINK = invitationLink(SERVER, "5a0b", CODE);
const GOOD: CodeAnswer = {
  is: "good",
  invitation: { name: "Ann", project: SHOP.projects[0]!, expiresAt: "2026-12-29T12:05:00.000Z" },
};

/** The Servers of the Settings, with the dialog the button named `opens` shows. */
async function codeDialog(report: Parameters<typeof placesOf>[0], opens: string) {
  const s = await servers(report);
  s.button(opens).click();
  await settle();
  const field = (name: string) =>
    [...s.dialog()!.querySelectorAll("label")]
      .find((each) => each.textContent?.startsWith(name))
      ?.querySelector("input");
  const leave = async (name: string) => {
    field(name)!.dispatchEvent(new s.window.Event("change", { bubbles: true }) as unknown as Event);
    await settle();
  };
  /** The codes sent: each says whether it was to be used. */
  const codes = () => s.asked().flatMap((each) => (each.type === "server-code" ? [each] : []));
  const answer = (given: CodeAnswer, ask = codes().at(-1)!.ask) =>
    s.deliver({ type: "server-code", ask, answer: given });
  const problems = () =>
    [...s.dialog()!.querySelectorAll('[role="alert"]')].map((one) => one.textContent).join("");
  const focused = () => s.container.ownerDocument.activeElement;
  return { ...s, field, leave, codes, answer, problems, focused };
}

test("the link given has the address and the code: it says what it is for, then adds the server", async () => {
  const s = await codeDialog({ keeps: null }, "Add server");
  expect(s.dialog()?.textContent).toContain("Add a server");
  expect(s.focused()).toBe(s.field("Address")!);
  await s.type("Address", ` ${LINK}\n`);
  expect(s.field("Address")!.value).toBe(`${SERVER}/projects/5a0b`);
  expect(s.field("Code")!.value).toBe(SHOWN);
  expect(s.codes()).toEqual([
    {
      type: "server-code",
      ask: expect.any(Number),
      use: false,
      origin: SERVER,
      code: CODE,
    },
  ]);
  await s.answer(GOOD);
  expect(s.dialog()?.textContent).toContain("Signs this computer in as Ann, to edit Shop.");
  s.inDialog("Add server").click();
  await settle();
  expect(s.codes().at(-1)).toMatchObject({ use: true, origin: SERVER, code: CODE });
  expect(s.inDialog("Adding…").hasAttribute("disabled")).toBe(true);
  // The window signs in where it is, meanwhile: it is not about this one.
  await s.deliver({ type: "sign-in", ask: null });
  await s.answer({ is: "in" });
  expect(s.dialog()).toBeNull();
  expect(s.focused()).toBe(s.q(".od-settings"));
  expect(s.container.innerHTML).not.toContain(SHOWN);
  await s.deliver({ type: "places", report: placesOf({ servers: [SHOP] }) });
  s.button("Add server").click();
  await settle();
  expect([s.field("Address")!.value, s.field("Code")!.value]).toEqual(["", ""]);
});

test("a code is never sent to an address still being typed", async () => {
  const s = await codeDialog({}, "Add server");
  await s.type("Code", SHOWN);
  for (const typed of ["design.example.co", "design.example.com"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await s.type("Address", typed);
  }
  expect(s.codes()).toEqual([]);
  await s.leave("Address");
  expect(s.codes()).toMatchObject([{ use: false, origin: SERVER }]);
  // Typed over since: what is answered of the other is not of this one.
  const { ask } = s.codes()[0]!;
  await s.type("Code", "4HN8");
  await s.answer(GOOD, ask);
  expect(s.dialog()?.textContent).not.toContain("as Ann");
});

test("what cannot be read is said under its field once sent, and goes with a correction", async () => {
  const s = await codeDialog({}, "Add server");
  expect(s.inDialog("Add server").hasAttribute("disabled")).toBe(true);
  await s.type("Address", "http://design.example.com");
  await s.type("Code", SHOWN);
  expect(s.problems()).toBe("");
  s.inDialog("Add server").click();
  await settle();
  expect(s.problems()).toContain("in clear");
  expect(s.q("[data-problem]")?.getAttribute("data-part")).toBe("address");
  expect(s.focused()).toBe(s.field("Address")!);
  await s.type("Address", SERVER);
  expect(s.problems()).toBe("");
  await s.type("Code", "4HN8");
  s.inDialog("Add server").click();
  await settle();
  expect(s.q("[data-problem]")?.getAttribute("data-part")).toBe("code");
  expect(s.focused()).toBe(s.field("Code")!);
  expect(s.codes().filter(({ use }) => use)).toEqual([]);
});

test("a code refused leaves what was typed; another sign-in page is said of the address", async () => {
  const s = await codeDialog({}, "Add server");
  await s.type("Address", SERVER);
  await s.type("Code", SHOWN);
  s.inDialog("Add server").click();
  await s.answer({ is: "refused", of: "code", message: "This code was used already." });
  expect(s.problems()).toBe("This code was used already.");
  expect([s.field("Address")!.value, s.focused()]).toEqual([SERVER, s.field("Code")!]);
  // Nothing is asked for beside the address and the code.
  expect(s.dialog()!.querySelectorAll("input")).toHaveLength(2);
  s.inDialog("Add server").click();
  await s.answer({ is: "refused", of: "address", message: "A sign-in is in front of it." });
  expect(s.problems()).toBe("A sign-in is in front of it.");
  expect(s.focused()).toBe(s.field("Address")!);
});

test("an access that ended is had again with a code of that server", async () => {
  const s = await codeDialog(
    { servers: [{ ...SHOP, state: { is: "signed-out" } }], keeps: false },
    "Sign in to design.example.com",
  );
  expect(s.field("Address")).toBeUndefined();
  expect(s.dialog()?.textContent).toContain("no safe place to keep your access");
  await s.type("Code", LINK.replace("design.", "other."));
  s.inDialog("Sign in").click();
  await settle();
  expect(s.problems()).toContain("another server");
  expect(s.codes()).toEqual([]);
  await s.type("Code", LINK);
  s.inDialog("Sign in").click();
  await settle();
  expect(s.codes().at(-1)).toMatchObject({ use: true, origin: SERVER, code: CODE });
  // There is no address to correct here.
  await s.answer({ is: "refused", of: "address", message: "It does not answer." });
  expect([s.problems(), s.focused()]).toEqual(["It does not answer.", s.field("Code")!]);
  // Left while it is used, it goes on: only what is shown is gone.
  s.inDialog("Sign in").click();
  await s.escape(s.dialog()!);
  await s.answer({ is: "in" });
  expect(s.dialog()).toBeNull();
});

test("what the main process would not read is said under its field, and never sent", async () => {
  const s = await codeDialog({}, "Add server");
  await s.type("Code", SHOWN);
  await s.type("Address", `${SERVER}:99999`);
  s.inDialog("Add server").click();
  await settle();
  expect(s.q("[data-problem]")?.getAttribute("data-part")).toBe("address");
  expect(s.codes()).toEqual([]);
});

test("a dialog goes when the window has to sign in: the keys are for that", async () => {
  const s = await codeDialog({}, "Add server");
  await s.deliver({
    type: "sign-in",
    ask: {
      id: 2,
      origin: SERVER,
      place: "design.example.com",
      message: "Your access ended.",
      busy: false,
    },
  });
  expect(s.dialog()).toBeNull();
  const field = s.q(".od-gate-field")!;
  expect(s.focused()).toBe(field);
  const press = new s.window.KeyboardEvent("keydown", {
    key: "4",
    bubbles: true,
    cancelable: true,
  });
  field.dispatchEvent(press as unknown as Event);
  expect(press.defaultPrevented).toBe(false);
});

test("a server the person named has its name beside its address", async () => {
  const s = await servers({ servers: [{ ...SHOP, label: "Studio" }] });
  const titles = [...s.container.querySelectorAll(".od-place h3")].map((one) => one.textContent);
  expect(titles).toContain("Studio · design.example.com");
});
