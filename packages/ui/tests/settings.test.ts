import { expect, test } from "bun:test";
import {
  type AppSettings,
  type BridgeApi,
  type CodeAnswer,
  invitationLink,
  type MainMessage,
  type RendererMessage,
} from "@opendesign/core";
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
      source: index === 0 ? null : { origin: SERVER, project: "5a0b", name: "Shop" },
      unsaved: false,
      agents: [],
    })),
    active: null,
    makes: { source: null },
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
  expect(s.text()).toContain("Your access ended. Sign in with a new code to go on.");
  expect(s.q(".od-place-project")).toBeNull();
  await show({ is: "refused", message: "The server cannot be used: update it." });
  expect(s.text()).toContain("The server cannot be used: update it.");
  await show({ is: "in", name: "Ann", until: "2027-03-28T12:00:00.000Z" }, { projects: [] });
  expect(s.text()).toContain("No project yet: the owner of the server gives the access");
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

test("removing a server is asked first", async () => {
  const s = await servers({ servers: [SHOP], here: "5a0b" });
  await s.deliver(TABS);
  s.sent.length = 0;
  s.button("Actions on design.example.com").click();
  await settle();
  s.q('.od-option[data-value="remove"]')!.click();
  await settle();
  expect(s.dialog()?.textContent).toContain("Remove design.example.com?");
  expect(s.dialog()?.textContent).toContain("Home goes back to the designs of this computer.");
  // Its designs alone.
  expect(s.dialog()?.textContent).toContain("Forma Studio closes in this window.");
  expect(s.dialog()?.textContent).not.toContain("Traverse");
  expect(s.asked()).toEqual([]);
  s.inDialog("Remove server").click();
  expect(s.asked()).toEqual([{ type: "server-remove", origin: SERVER }]);
});

test("two designs of one name say their project before their server is removed", async () => {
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
  const access = { clientId: "", clientSecret: "" };
  expect(s.codes()).toEqual([
    {
      type: "server-code",
      ask: expect.any(Number),
      use: false,
      origin: SERVER,
      code: CODE,
      ...access,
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

test("a code refused leaves what was typed; what is in front of the server asks for its own", async () => {
  const s = await codeDialog({}, "Add server");
  await s.type("Address", SERVER);
  await s.type("Code", SHOWN);
  s.inDialog("Add server").click();
  await s.answer({ is: "refused", of: "code", message: "This code was used already." });
  expect(s.problems()).toBe("This code was used already.");
  expect([s.field("Address")!.value, s.focused()]).toEqual([SERVER, s.field("Code")!]);
  expect(s.field("Client ID")).toBeUndefined();
  s.inDialog("Add server").click();
  await s.answer({ is: "refused", of: "access", message: "It wants a service token." });
  expect(s.problems()).toBe("It wants a service token.");
  expect(s.focused()).toBe(s.field("Client ID")!);
  await s.type("Client ID", "id");
  // Half of it says nothing of the code.
  const before = s.codes().length;
  await s.leave("Client ID");
  expect(s.codes()).toHaveLength(before);
  // Two fields filled together, as by a keeper of passwords.
  await Promise.all([s.type("Client ID", "id-2"), s.type("Client secret", "s3cret")]);
  s.inDialog("Add server").click();
  await settle();
  expect(s.codes().at(-1)).toMatchObject({ use: true, clientId: "id-2", clientSecret: "s3cret" });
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
  await s.type("Address", SERVER);
  s.q(".od-dialog-fold")!.click();
  await settle();
  await s.type("Client ID", "id");
  await s.type("Client secret", "x".repeat(1025));
  s.inDialog("Add server").click();
  await settle();
  expect(s.q("[data-problem]")?.textContent).toContain("Client secret");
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
