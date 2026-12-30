import { describe, expect, test } from "bun:test";
import {
  type BridgeApi,
  createDocument,
  createSession,
  fontPath,
  type MainMessage,
  type RendererMessage,
  serializeDocument,
} from "@opendesign/core";
import { options as preactOptions } from "preact";
import { type RendererOptions, startRenderer } from "../src/app.ts";
import { HUMAN, page, settle } from "./helpers.ts";
import { type Asked, localHost } from "./local-host.ts";
import { placesOf } from "./places.ts";

const AGENT = { kind: "agent", id: "claude" } as const;

/** A renderer on a fake bridge: `deliver` plays the main process, `sent` is what it got back. */
function renderer(now: () => number = () => 0, overrides: Partial<RendererOptions> = {}) {
  const { container } = page();
  const sent: RendererMessage[] = [];
  let listener: ((message: unknown) => void) | undefined;
  const bridge: BridgeApi = {
    send: (message) => sent.push(structuredClone(message)),
    onMessage: (callback) => {
      listener = callback;
    },
  };
  const handle = startRenderer({ bridge, container, now, ...overrides });
  const host = localHost(() => handle, { now });
  const deliver = (message: MainMessage | Record<string, unknown>) => listener?.(message);
  const status = () => {
    const element = container.querySelector<HTMLElement>(".od-status");
    return element?.hidden === false ? element.textContent : null;
  };
  const ask = (asked: Asked) => host.ask(asked);
  return { container, sent, deliver, status, ask, host, handle };
}

/** A tab on a design named `card` of a project. */
const tab = (id: number, project: string, name: string) => ({
  id,
  name: "card",
  path: `opendesign://${project}/d/card.opendesign`,
  source: { origin: "https://design.example.com", project, name },
  unsaved: false,
  agents: [],
});

describe("renderer fonts", () => {
  test("sends the installed fonts after `ready`, and registers the faces its document uses", async () => {
    const { container } = page();
    const sent: RendererMessage[] = [];
    let listener: ((message: unknown) => void) | undefined;
    const registered: string[] = [];
    const shown = startRenderer({
      bridge: {
        send: (message) => sent.push(message),
        onMessage: (callback) => (listener = callback),
      },
      container,
      fonts: {
        list: async () => ({ ok: true, faces: [{ family: "Arial", style: "Regular" }] }),
        set: { add: () => undefined },
        make: (family, source) => {
          registered.push(`${family} ${source}`);
          return {} as FontFace;
        },
      },
    });
    await settle();
    // What may run is sent too (`availability`): not what this test is about.
    expect(sent.filter((message) => message.type !== "availability")).toEqual([
      { type: "ready" },
      // Home is what the window shows with no document: its list is asked for at once (#166).
      { type: "projects-read" },
      {
        type: "installed-fonts",
        result: { ok: true, faces: [{ family: "Arial", style: "Regular" }] },
      },
    ]);
    const src = `font://${"ab".repeat(32)}`;
    listener?.({ type: "fonts", faces: [{ family: "Lora", weight: 400, style: "normal", src }] });
    expect(registered).toEqual([]);
    const doc = createDocument();
    const session = createSession({ document: doc, sessionSuffix: "x" });
    const result = session.execute(
      "setToken",
      { name: "--f", type: "fontFamily", value: "lora" },
      { author: HUMAN, time: 0 },
    );
    expect(result.ok).toBe(true);
    localHost(() => shown, { now: () => 0 }).load(serializeDocument(doc));
    expect(registered).toEqual([`Lora url("${fontPath("ab".repeat(32))}")`]);
    // An invalid list is ignored, as any invalid message.
    listener?.({ type: "fonts", faces: [{ family: "x;}", weight: 400, style: "normal", src }] });
    expect(registered).toHaveLength(1);
  });
});

describe("renderer", () => {
  test("says it is ready, then shows the document it is given", () => {
    const r = renderer();
    expect(r.sent).toEqual([{ type: "ready" }, { type: "projects-read" }]);
    r.host.load();
    expect(r.container.querySelector<HTMLElement>(".od-document")?.hidden).toBe(false);
    expect(r.container.querySelector<HTMLElement>(".od-empty")?.hidden).toBe(true);
  });

  test("tells of the person's changes, not of the others' nor of what changes nothing", async () => {
    let edited = 0;
    const r = renderer(undefined, { onEdited: () => edited++ });
    r.host.load();
    const { pageId } = (
      r.ask({ kind: "execute", name: "createPage", input: { name: "Home" }, author: AGENT }) as {
        output: { pageId: string };
      }
    ).output;
    await settle();
    expect(r.container.querySelector(".od-page-name")?.textContent).toBe("Home");
    expect(edited).toBe(0);
    r.container
      .querySelector(".od-page-name")!
      .dispatchEvent(
        new r.container.ownerDocument.defaultView!.MouseEvent("dblclick", { bubbles: true }),
      );
    await settle();
    const field = r.container.querySelector<HTMLInputElement>(".od-rename")!;
    field.value = "Landing";
    field.blur();
    await settle();
    expect([edited, r.host.last.pages[pageId]?.name]).toEqual([1, "Landing"]);
    r.ask({ kind: "undo" });
    r.ask({ kind: "undo" });
    // The agent's page is the person's to undo too; then nothing is left.
    r.ask({ kind: "undo" });
    expect(edited).toBe(3);
  });

  test("a scene that cannot follow a change is built again", async () => {
    const r = renderer();
    r.host.load();
    const execute = (name: string, input: unknown) =>
      r.ask({ kind: "execute", name, input, author: HUMAN }) as {
        ok: boolean;
        output: Record<string, string>;
      };
    const { pageId } = execute("createPage", { name: "Home" }).output;
    await settle();
    // The scene's slot for the artboard fails; the panels render later, unaffected.
    const dom = r.container.ownerDocument;
    const createElement = dom.createElement.bind(dom);
    let thrown = false;
    dom.createElement = ((tag: string) => {
      if (tag === "div" && !thrown) {
        thrown = true;
        throw new Error("Scene failure.");
      }
      return createElement(tag);
    }) as typeof dom.createElement;
    const created = execute("createArtboard", { pageId, name: "A", width: 10, height: 10 });
    expect(created).toMatchObject({ ok: true });
    expect(thrown).toBe(true);
    expect(r.container.querySelector(`[data-od-id="${created.output.nodeId}"]`)).not.toBe(null);
    await settle();
    expect([...r.container.querySelectorAll(".od-page-name")].map((b) => b.textContent)).toEqual([
      "Home",
    ]);
    expect(r.container.querySelector(".od-layer-name")?.textContent).toBe("A");
  });

  test("a notice stays whatever document shows and whatever the status says, until it is removed", () => {
    const r = renderer();
    const notice = () => {
      const element = r.container.querySelector<HTMLElement>(".od-notice");
      return element?.hidden === false ? element.textContent : null;
    };
    expect(notice()).toBe(null);
    r.deliver({ type: "notice", message: "The MCP server is off." });
    expect(notice()).toBe("The MCP server is off.");
    r.host.load();
    r.deliver({ type: "status", message: "Could not save." });
    r.handle.leave();
    r.host.load();
    expect(notice()).toBe("The MCP server is off.");
    expect(r.status()).toBe(null);
    r.deliver({ type: "notice", message: null });
    expect(notice()).toBe(null);
  });

  test("asks for the code of a server elsewhere, then says who signed in and to what", async () => {
    const r = renderer();
    const ask = {
      id: 2,
      origin: "https://design.example.com",
      place: "design.example.com",
      message: null,
      busy: false,
    };
    r.deliver({ type: "sign-in", ask });
    await settle();
    const gate = () => r.container.querySelector(".od-gate");
    expect(gate()?.textContent).toContain("design.example.com");
    const field = gate()!.querySelector<HTMLInputElement>("input")!;
    expect(field.getAttribute("aria-label")).toBe("Code");
    const view = r.container.ownerDocument.defaultView as unknown as { Event: typeof Event };
    const type = (text: string) => {
      field.value = text;
      field.dispatchEvent(new view.Event("input", { bubbles: true }));
      return settle();
    };
    const origin = "https://design.example.com";
    const here = { origin, project: "5a0b", name: "Shop" };
    r.deliver({
      type: "places",
      report: { ...placesOf(), here },
    });
    // It says what the code is for, once it is whole, and of the last one typed alone.
    await type("4hn8-0vc5");
    expect(r.sent.at(-1)?.type).not.toBe("server-code");
    await type("4hn8-0vc5-rj2d");
    const looked = r.sent.at(-1);
    expect(looked).toMatchObject({ type: "server-code", use: false, origin, code: "4HN80VC5RJ2D" });
    if (looked?.type !== "server-code") throw new Error("nothing was asked");
    const invitation = {
      name: "Ann",
      project: { id: "5a0b", name: "Shop", writes: true },
      expiresAt: "2026-12-29T12:05:00.000Z",
    };
    const good = { type: "server-code", answer: { is: "good", invitation } } as const;
    r.deliver({ ...good, ask: looked.ask - 1 });
    await settle();
    expect(gate()?.textContent).not.toContain("as Ann");
    r.deliver({ ...good, ask: looked.ask });
    await settle();
    expect(gate()?.textContent).toContain("in as Ann, to edit Shop.");
    // The server is asked again meanwhile: what was said of the code stays.
    const again = "No such project. The owner of the server gives the access.";
    r.deliver({ type: "sign-in", ask: { ...ask, message: again } });
    await settle();
    expect(gate()?.textContent).toContain("in as Ann, to edit Shop.");
    const used = { is: "refused", of: "code", message: "This code was used already." } as const;
    r.deliver({ type: "server-code", ask: looked.ask, answer: used });
    r.deliver({ type: "sign-in", ask: { ...ask, message: again } });
    await settle();
    expect(gate()?.querySelector('[role="alert"]')?.textContent).toBe(used.message);
    // Sent, only what came of it counts.
    r.deliver({ type: "sign-in", ask: { ...ask, busy: true } });
    r.deliver({ type: "sign-in", ask: { ...ask, message: "It expired." } });
    await settle();
    expect(gate()?.querySelector('[role="alert"]')?.textContent).toBe("It expired.");
    // A token does too, for a server from before the codes: it is not to be read on the screen.
    await type(" od_person_abc");
    expect(field.type).toBe("password");
    expect(gate()?.textContent).not.toContain("as Ann");
    gate()!.querySelector("button")!.click();
    expect(r.sent.at(-1)).toEqual({ type: "sign-in", id: 2, token: "od_person_abc" });
    r.deliver({ type: "sign-in", ask: { ...ask, message: "It is not one." } });
    await settle();
    expect(gate()?.textContent).toContain("It is not one.");
    // Whatever became of the access before: why the last try failed is said.
    for (const why of ["ended", "removed"] as const) {
      r.deliver({
        type: "sign-in",
        ask: { ...ask, why, project: "Shop", message: "It is whole." },
      });
      // oxlint-disable-next-line no-await-in-loop -- one question after the other
      await settle();
      expect(gate()?.querySelector('[role="alert"]')?.textContent).toBe("It is whole.");
    }
    // Corrected since: the server looked at again says the same of the former, which is not of this one.
    const alert = () => gate()?.querySelector('[role="alert"]')?.textContent;
    const refused = { ...ask, why: "removed", project: "Shop", message: "It is whole." } as const;
    await type("4hn8");
    r.deliver({ type: "sign-in", ask: refused });
    await settle();
    expect(alert()).toBe("");
    // What the server says of itself is news.
    r.deliver({ type: "sign-in", ask: { ...refused, message: "It does not answer." } });
    await settle();
    expect(alert()).toBe("It does not answer.");
    // Sent, the same answer is of what was sent.
    await type("4hn8-0vc5");
    gate()!.querySelector("button")!.click();
    r.deliver({ type: "sign-in", ask: refused });
    await settle();
    expect(alert()).toBe("It is whole.");
    r.deliver({ type: "sign-in", ask: null });
    r.deliver({ type: "account", account: { name: "Ann", project: "Shop", writes: true } });
    r.deliver({
      type: "projects",
      report: { folder: "Shop", home: "/", projects: [] },
      message: null,
    });
    await settle();
    expect(gate()).toBeNull();
    const home = r.container.querySelector(".od-empty")!;
    expect(home.textContent).toContain("Ann");
    const makes = () =>
      [...r.container.querySelectorAll("button")].filter((one) =>
        `${one.textContent}${one.getAttribute("aria-label")}`.includes("New file"),
      ).length;
    expect(makes()).toBeGreaterThan(0);
    // Who may only read is offered nothing the server would refuse.
    r.deliver({ type: "account", account: { name: "Ann", project: "Shop", writes: false } });
    const none = { tabs: [], active: null, makes: null, windowButtons: false };
    r.deliver({ type: "tabs", report: none });
    await settle();
    expect(makes()).toBe(0);
    const out = [...home.querySelectorAll("button")].find((one) => one.textContent === "Sign out");
    out!.click();
    expect(r.sent.at(-1)).toEqual({ type: "sign-out", origin: here.origin });
  });

  test("the tabs stay in use beside the question, and what was typed is for one place alone", async () => {
    const r = renderer();
    const view = r.container.ownerDocument.defaultView as unknown as {
      Event: typeof Event;
      KeyboardEvent: typeof KeyboardEvent;
    };
    r.deliver({
      type: "tabs",
      report: {
        tabs: [tab(1, "5a0b", "Shop"), tab(2, "7c1d", "Bank")],
        active: 1,
        makes: null,
        windowButtons: false,
      },
    });
    const ask = {
      id: 2,
      origin: "https://design.example.com",
      place: "design.example.com",
      message: null,
      busy: false,
    };
    r.deliver({ type: "sign-in", ask });
    await settle();
    const field = () => r.container.querySelector<HTMLInputElement>(".od-gate-field")!;
    const bank = [...r.container.querySelectorAll<HTMLElement>(".od-tab-name")].at(-1)!;
    expect([bank.closest("[inert]"), field().closest("[inert]")]).toEqual([null, null]);
    expect(r.container.querySelector(".od-empty")!.closest("[inert]")).not.toBeNull();
    // Its keys are its own, and those of nothing else pass.
    const heard: string[] = [];
    r.container.addEventListener("keydown", (event) => void heard.push(event.key));
    const press = (target: Element, key: string) =>
      target.dispatchEvent(new view.KeyboardEvent("keydown", { key, bubbles: true }));
    bank.focus();
    press(bank, "Enter");
    press(r.container.querySelector(".od-empty")!, "x");
    expect(heard).toEqual(["Enter"]);
    bank.click();
    expect(r.sent.at(-1)).toEqual({ type: "tab-activate", id: 2 });
    // The window runs what is its own: closing that tab, going Home, Settings.
    const available = r.sent.findLast((message) => message.type === "availability")?.available;
    expect(available).toEqual(expect.arrayContaining(["close", "home", "settings", "open"]));
    for (const id of ["command-palette", "image-library", "zoom-in"]) {
      expect(available).not.toContain(id as never);
    }
    field().value = "od_shop";
    field().dispatchEvent(new view.Event("input", { bubbles: true }));
    await settle();
    r.deliver({ type: "sign-in", ask: { ...ask, id: 3 } });
    await settle();
    expect(field().value).toBe("");
    // One who is in the bar as it goes stays there.
    bank.focus();
    r.deliver({ type: "sign-in", ask: null });
    await settle();
    expect(r.container.querySelector(".od-gate")).toBeNull();
    expect(r.container.ownerDocument.activeElement).toBe(bank);
  });

  test("a document left is gone; status messages are shown; invalid messages are ignored", async () => {
    const r = renderer();
    r.host.load();
    await settle();
    expect(r.container.querySelector(".od-pages")).not.toBe(null);
    r.deliver({ type: "status", message: "Repeat the action to discard them." });
    r.handle.leave();
    await settle();
    // A message about the document closed goes with it.
    expect(r.status()).toBe(null);
    expect(r.container.querySelector<HTMLElement>(".od-empty")?.hidden).toBe(false);
    expect(r.container.querySelector(".od-pages")).toBe(null);
    r.deliver({ type: "status", message: "Could not open x" });
    expect(r.status()).toBe("Could not open x");
    const before = r.sent.length;
    r.deliver({ type: "eval", code: "alert(1)" });
    r.deliver({ type: "status", message: 1 });
    expect(r.status()).toBe("Could not open x");
    expect(r.sent.length).toBe(before);
  });

  test("the panels follow the canvas selection and the shown page, and drive both", async () => {
    const r = renderer();
    r.host.load();
    const execute = (name: string, input: unknown) =>
      (r.ask({ kind: "execute", name, input, author: HUMAN }) as { output: Record<string, string> })
        .output;
    const first = execute("createPage", { name: "One" }).pageId!;
    const board = execute("createArtboard", {
      pageId: first,
      name: "A",
      width: 10,
      height: 10,
    }).nodeId!;
    const second = execute("createPage", { name: "Two" }).pageId!;
    await settle();
    const row = () => r.container.querySelector<HTMLElement>(`[data-layer-id="${board}"]`);
    expect(row()?.getAttribute("aria-selected")).toBe("false");
    const view = r.container.ownerDocument.defaultView as unknown as typeof globalThis;

    // A click on the row selects the node on the canvas; Escape there clears both.
    for (const type of ["pointerdown", "pointerup"]) {
      row()!.dispatchEvent(new view.PointerEvent(type, { bubbles: true, button: 0, pointerId: 1 }));
    }
    await settle();
    expect(r.ask({ kind: "selection" })).toEqual({ ok: true, nodeIds: [board] });
    expect(row()?.getAttribute("aria-selected")).toBe("true");
    view.dispatchEvent(new view.KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(r.ask({ kind: "selection" })).toEqual({ ok: true, nodeIds: [] });
    expect(row()?.getAttribute("aria-selected")).toBe("false");

    // Select All on the canvas selects the row.
    r.deliver({ type: "menu", action: "select-all" });
    await settle();
    expect(r.ask({ kind: "selection" })).toEqual({ ok: true, nodeIds: [board] });
    expect(row()?.getAttribute("aria-selected")).toBe("true");

    // A page shown from the panel is the canvas's: the selection goes, the layers follow.
    const items = r.container.querySelectorAll<HTMLElement>(".od-page");
    const press = (type: string) =>
      items[1]!.dispatchEvent(
        new view.PointerEvent(type, { bubbles: true, button: 0, pointerId: 1 }),
      );
    press("pointerdown");
    press("pointerup");
    await settle();
    expect(items[1]!.getAttribute("aria-current")).toBe("page");
    expect(r.ask({ kind: "selection" })).toEqual({ ok: true, nodeIds: [] });
    expect(row()).toBe(null);
    expect(r.container.querySelector(".od-panel-empty")?.textContent).toBe(
      "No layers on this page.",
    );
    expect(second).not.toBe(first);
  });
  test("the canvas mode is chosen in the window, never saved, and follows the document's modes", async () => {
    const r = renderer();
    r.host.load();
    const execute = (name: string, input: unknown) =>
      r.ask({ kind: "execute", name, input, author: { kind: "agent", id: "a" } });
    execute("setToken", { name: "--bg", type: "color", value: "#fff" });
    execute("addMode", { name: "dark" });
    execute("setToken", { name: "--bg", type: "color", value: "#000", mode: "dark" });
    await settle();
    const root = r.container.querySelector<HTMLElement>(".od-camera > div")!;
    const { made } = r.host;
    r.container.querySelector<HTMLElement>('.od-panel-tab[data-panel-tab="tokens"]')!.click();
    await settle();
    r.container
      .querySelector<HTMLElement>('[aria-label="Mode shown on the canvas: dark"]')!
      .click();
    await settle();
    expect(root.style.getPropertyValue("--bg")).toBe("#000");
    expect(r.host.made).toBe(made);
    // An agent deletes the mode shown: the canvas and the panel go back to the first mode.
    execute("deleteMode", { name: "dark" });
    await settle();
    expect(root.style.getPropertyValue("--bg")).toBe("#fff");
    const modes = r.container.querySelectorAll('[data-section="mode"] .od-segment');
    expect([...modes].map((one) => one.textContent)).toEqual(["default"]);
  });

  test("in a name field, the menu's Select All and Undo are the field's, Duplicate does nothing", async () => {
    const r = renderer();
    r.host.load();
    const execute = (name: string, input: unknown) =>
      (r.ask({ kind: "execute", name, input, author: HUMAN }) as { output: Record<string, string> })
        .output;
    const { pageId } = execute("createPage", { name: "P" });
    const board = execute("createArtboard", { pageId, name: "A", width: 10, height: 10 }).nodeId!;
    r.deliver({ type: "menu", action: "select-all" });
    await settle();
    const tree = r.container.querySelector<HTMLElement>(".od-layers-tree")!;
    const view = r.container.ownerDocument.defaultView as unknown as typeof globalThis;
    tree.dispatchEvent(new view.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    const input = r.container.querySelector<HTMLInputElement>(".od-rename")!;
    input.focus();
    expect(r.container.ownerDocument.activeElement).toBe(input);
    const read = () => JSON.stringify((r.ask({ kind: "read" }) as { document: unknown }).document);
    const before = read();
    const selection = r.ask({ kind: "selection" });
    input.setSelectionRange(0, 0);
    r.deliver({ type: "menu", action: "select-all" });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, input.value.length]);
    expect(r.ask({ kind: "selection" })).toEqual(selection);
    r.deliver({ type: "menu", action: "duplicate" });
    r.deliver({ type: "menu", action: "delete" });
    expect(r.ask({ kind: "undo" })).toEqual({ ok: true, patches: [] });
    expect(r.ask({ kind: "redo" })).toEqual({ ok: true, patches: [] });
    expect(read()).toBe(before);
    expect(JSON.parse(before).nodes[board]).toBeDefined();
  });

  test("Undo with a checkbox focused is the document's: only text fields keep their own", async () => {
    const r = renderer();
    r.host.load();
    r.ask({ kind: "execute", name: "createPage", input: { name: "Home" }, author: HUMAN });
    const box = r.container.ownerDocument.createElement("input");
    box.type = "checkbox";
    r.container.append(box);
    box.focus();
    expect(r.container.ownerDocument.activeElement).toBe(box);
    const undone = r.ask({ kind: "undo" }) as { ok: boolean; patches: unknown[] };
    expect(undone.ok).toBe(true);
    expect(undone.patches.length).toBeGreaterThan(0);
    box.remove();
  });

  test("a working mark does not re-render every row on an unrelated change", async () => {
    const r = renderer();
    r.host.load();
    const execute = (name: string, input: unknown) =>
      (r.ask({ kind: "execute", name, input, author: HUMAN }) as { output: Record<string, string> })
        .output;
    const { pageId } = execute("createPage", { name: "P" });
    const boards = ["A", "B", "C", "D"].map(
      (name) => execute("createArtboard", { pageId, name, width: 10, height: 10 }).nodeId!,
    );
    r.ask({ kind: "working", agent: "agent", nodeIds: [boards[0]!] });
    await settle();
    let rows = 0;
    const previous = preactOptions.diffed;
    preactOptions.diffed = (vnode) => {
      if (typeof vnode.type === "function" && vnode.type.name === "Row") rows++;
      previous?.(vnode);
    };
    try {
      execute("setNodeProps", { nodeIds: [boards[2]], name: "Renamed" });
      await settle();
    } finally {
      preactOptions.diffed = previous;
    }
    expect(rows).toBe(1);
  });
});
