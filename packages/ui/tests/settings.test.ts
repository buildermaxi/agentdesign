import { expect, test } from "bun:test";
import type { AppSettings, BridgeApi, MainMessage, RendererMessage } from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import { page, settle } from "./helpers.ts";
import { placesOf, SHOP } from "./places.ts";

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
      unsaved: false,
      agents: [],
    })),
    active: null,
    windowButtons: false,
  },
} as const satisfies MainMessage;

async function open(settings: AppSettings = { appearance: "system" }) {
  const { window, container } = page();
  let listener: ((message: MainMessage) => void) | undefined;
  const sent: RendererMessage[] = [];
  const bridge: BridgeApi = {
    send: (message) => sent.push(message),
    onMessage: (callback) => {
      listener = callback;
    },
  };
  startRenderer({ bridge, container });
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
async function servers(report: Parameters<typeof placesOf>[0]) {
  const s = await open();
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
  expect(s.text()).toContain("In this window");
  // The commands download a version, and none is published yet: the guide comes first.
  expect(s.text()).toMatch(/From source, for now.*Once a version is published.*agentdesign up/s);
  // Into a pipe, a download that fails would pass for a success.
  expect(s.text()).toContain("install.sh && sh install-agentdesign.sh");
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
  expect(s.q(".od-place-project:last-child")?.textContent).toBe("BankView onlyIn this window");
  s.button("Open this computer").click();
  expect(s.asked()).toEqual([{ type: "place-open", place: null }]);
});

test("each problem of a server says what to do about it", async () => {
  const s = await servers({});
  const show = (state: (typeof SHOP)["state"], more: object = {}) =>
    s.deliver({
      type: "places",
      report: placesOf({ servers: [{ ...SHOP, state, ...more }] }),
    });
  await show({ is: "away" });
  expect(s.text()).toContain("Does not answer. It is tried again automatically.");
  expect(s.q(".od-place-project")).toBeNull();
  s.button("Try design.example.com now").click();
  expect(s.asked()).toEqual([{ type: "server-look", origin: SERVER }]);
  await show({ is: "away" }, { busy: true });
  expect(s.button("Try design.example.com now").textContent).toBe("Trying…");
  await show({ is: "stopped" });
  expect(s.text()).toContain("Cloudflare Access did not let this app in.");
  expect(s.button("Edit the access to design.example.com")).toBeDefined();
  await show({ is: "signed-out" });
  expect(s.text()).toContain("Your access ended.");
  await show({ is: "refused", message: "The server cannot be used: update it." });
  expect(s.text()).toContain("The server cannot be used: update it.");
  await show({ is: "in", name: "Ann", until: "2027-03-28T12:00:00.000Z" }, { projects: [] });
  expect(s.text()).toContain("No project yet: the owner of the server gives the access");
});

test("opening a project says first what ends on this machine", async () => {
  const s = await servers({ servers: [SHOP], ends: true });
  await s.deliver(TABS);
  s.sent.length = 0;
  s.button("Open Shop, on design.example.com").click();
  await settle();
  const said = s.dialog()?.textContent;
  expect(said).toContain("Open Shop here?");
  expect(said).toContain("Traverse and Forma Studio close in this window. They are saved on");
  expect(said).toContain("Agents connected to this computer stop until you open it again.");
  expect(s.asked()).toEqual([]);
  await s.escape(s.dialog()!);
  expect([s.dialog(), s.asked()]).toEqual([null, []]);
  s.button("Open Shop, on design.example.com").click();
  await settle();
  s.inDialog("Open Shop").click();
  expect(s.asked()).toEqual([{ type: "place-open", place: { origin: SERVER, project: "5a0b" } }]);
  expect(s.dialog()).toBeNull();
});

test("removing a server is asked first", async () => {
  const s = await servers({ servers: [SHOP], here: "5a0b" });
  s.button("Actions on design.example.com").click();
  await settle();
  s.q('.od-option[data-value="remove"]')!.click();
  await settle();
  expect(s.dialog()?.textContent).toContain("Remove design.example.com?");
  expect(s.dialog()?.textContent).toContain(
    "This window goes back to the designs of this computer.",
  );
  expect(s.asked()).toEqual([]);
  s.inDialog("Remove server").click();
  expect(s.asked()).toEqual([{ type: "server-remove", origin: SERVER }]);
});

test("the service token is only sent: refused, it says why, and once taken it is gone", async () => {
  const s = await servers({ servers: [{ ...SHOP, state: { is: "stopped" }, access: true }] });
  s.button("Edit the access to design.example.com").click();
  await settle();
  expect(s.dialog()?.textContent).toContain("One is given already");
  const save = () => s.inDialog("Save") ?? s.inDialog("Trying…");
  expect((save() as HTMLButtonElement).disabled).toBe(true);
  await s.type("Client ID", " id ");
  await s.type("Client secret", "s3cret");
  save().click();
  await settle();
  expect(s.asked()).toEqual([
    { type: "server-access", origin: SERVER, clientId: "id", clientSecret: "s3cret" },
  ]);
  expect(save().textContent).toBe("Trying…");
  await s.deliver({ type: "server-access", origin: SERVER, refused: "It did not pass." });
  expect(s.dialog()?.querySelector('[role="alert"]')?.textContent).toBe("It did not pass.");
  save().click();
  await settle();
  // The answer about another server is not this one's.
  await s.deliver({ type: "server-access", origin: "https://b.example.com", refused: null });
  expect(s.dialog()).not.toBeNull();
  await s.deliver({ type: "server-access", origin: SERVER, refused: null });
  expect(s.dialog()).toBeNull();
  s.button("Edit the access to design.example.com").click();
  await settle();
  expect([...s.dialog()!.querySelectorAll("input")].map(({ value }) => value)).toEqual(["", ""]);
});

test("with no safe place for secrets, the dialog says they last until the app ends", async () => {
  const s = await servers({
    servers: [{ ...SHOP, state: { is: "stopped" } }],
    keeps: false,
  });
  s.button("Edit the access to design.example.com").click();
  await settle();
  expect(s.dialog()?.textContent).toContain("asked again at the next start");
  expect(s.dialog()?.textContent).not.toContain("kept encrypted");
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
  const s = await servers({ servers: [{ ...SHOP, state: { is: "stopped" } }] });
  const access = () => s.button("Edit the access to design.example.com") ?? s.button("Add access");
  access().click();
  await settle();
  expect(s.dialog()).not.toBeNull();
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
  await s.deliver({ type: "server-access", origin: SERVER, refused: null });
  expect(shown()).toBe(before);
});
