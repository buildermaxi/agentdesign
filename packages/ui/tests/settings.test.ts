import { expect, test } from "bun:test";
import type { AppSettings, BridgeApi, MainMessage, RendererMessage } from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import { page, settle } from "./helpers.ts";

const FILES = {
  type: "projects",
  report: {
    folder: "/Users/me/Documents/agentdesign",
    home: "/Users/me",
    projects: [],
  },
  message: null,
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
  await s.deliver({ type: "account", name: "Ann", project: "Shop", writes: true });
  await s.deliver({ type: "settings", settings: { appearance: "system" } });
  expect(s.q(".od-settings")?.textContent).not.toContain("Projects folder");
});
