// Home's checks of the smoke test (#166): the cards of the projects folder and of the known files,
// their thumbnails rendered once per content hash in the hidden render window, a deleted file shown
// missing, rename, duplicate and Trash acting on disk from the window, a card opened with a double
// click, and Home kept responsive with 200 projects.

import { createDocument, createSession, type Document, serializeDocument } from "@opendesign/core";
import { Menu } from "electron";
import { mkdir, rename as moveFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { RunningApp } from "../driver.ts";
import { TO_RENDERER } from "../../src/channels.ts";
import {
  assert,
  assertEqual,
  check,
  closeAll,
  live,
  menuAction,
  openedDocument,
  resizeContent,
  restoringSize,
  typed,
  waitFor,
} from "./harness.ts";
import { click, doubleClick, key, type Modifier } from "./input.ts";
import { FLOATING_BAR, type FloatingBar } from "./scripts.ts";

type Card = {
  name: string;
  path: string;
  missing: boolean;
  selected: boolean;
  thumbnail: boolean;
  loaded: boolean;
  center: [number, number];
};
type Shown = { cards: Card[]; message: string | null; confirm: string | null; text: string };

/** What Home shows, or `null` while it is not shown. */
const HOME_VIEW = `(() => {
  const area = document.querySelector(".od-empty");
  const root = document.querySelector(".od-home");
  if (area === null || area.hidden || root === null) return null;
  const cards = [...root.querySelectorAll(".od-home-card")].map((card) => {
    const box = card.querySelector(".od-home-card-head").getBoundingClientRect();
    const image = card.querySelector("img");
    return {
      name: card.querySelector(".od-home-name")?.textContent ?? "",
      path: card.title,
      missing: card.hasAttribute("data-missing"),
      selected: card.hasAttribute("data-selected"),
      thumbnail: image !== null,
      loaded: image !== null && image.complete && image.naturalWidth > 0,
      center: [box.x + box.width / 2, box.y + box.height / 2],
    };
  });
  return {
    cards,
    message: root.querySelector(".od-home-message")?.textContent ?? null,
    confirm: root.querySelector(".od-home-confirm")?.textContent ?? null,
    text: root.textContent,
  };
})()`;

/** Clicks Home's button labelled `label`; false when there is none, or it is disabled. */
const CLICK = (label: string) => `(() => {
  const button = [...document.querySelectorAll(".od-home button")]
    .find((candidate) => candidate.textContent === ${JSON.stringify(label)});
  if (button === undefined || button.disabled) return false;
  button.click();
  return true;
})()`;

/** The top of every card, in order. */
const CARD_TOPS = `[...document.querySelectorAll(".od-home-card")].map((c) => c.getBoundingClientRect().top)`;

/** The floating bar's box and the last card's, left, top, right and bottom; `null` without a bar. */
const BAR_AND_LAST_CARD = `(() => {
  const box = (element) => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return [left, top, right, bottom];
  };
  const bar = document.querySelector(".od-selection-bar");
  return bar === null ? null : [box(bar), box([...document.querySelectorAll(".od-home-card")].at(-1))];
})()`;

/** How far above the floating bar the confirmation ends; `null` without both. */
const CONFIRM_ABOVE_BAR = `(() => {
  const [confirm, bar] = [".od-home-confirm", ".od-selection-bar"].map((selector) =>
    document.querySelector(selector)?.getBoundingClientRect());
  return confirm === undefined || bar === undefined ? null : bar.top - confirm.bottom;
})()`;

/** The middle of the bar's button that clears the selection; `null` without a bar. */
const CLEAR_CENTER = `(() => {
  const button = document.querySelector('.od-selection-bar [aria-label="Clear selection"]');
  if (button === null) return null;
  const { x, y, width, height } = button.getBoundingClientRect();
  return [x + width / 2, y + height / 2];
})()`;

/** Where Home's message is from the top of Home, their heights, and how far Home is scrolled. */
const MESSAGE_IN_HOME = `(() => {
  const root = document.querySelector(".od-home");
  const message = root.querySelector(".od-home-message");
  if (message === null) return null;
  const [home, box] = [root, message].map((one) => one.getBoundingClientRect());
  return { top: box.top - home.top, height: box.height, home: home.height, scrolled: root.scrollTop };
})()`;

/** What Home's floating bar and the canvas's have in common. */
const look = ({ bar }: FloatingBar) => [bar.backgroundColor, bar.boxShadow, bar.color];

/** Whether the element that takes the pointer at a point is in the floating bar. */
const BAR_AT = ([x, y]: [number, number]) =>
  `document.elementFromPoint(${x}, ${y})?.closest(".od-selection-bar") != null`;

/** Brings the card at the top of the list into view (cards are sorted, the grid scrolls). */
const SCROLL_TO = (path: string) => `(() => {
  const card = [...document.querySelectorAll(".od-home-card")].find((c) => c.title === ${JSON.stringify(path)});
  card?.scrollIntoView({ block: "center" });
  return card !== undefined;
})()`;

/**
 * The longest time between two frames while Home's grid scrolls for `ms`, and how many frames
 * there were: how responsive the window stays.
 */
const SCROLL_FRAMES = (ms: number) => `new Promise((resolve) => {
  const root = document.querySelector(".od-home");
  const start = performance.now();
  let last = start;
  let worst = 0;
  let frames = 0;
  const step = (now) => {
    worst = Math.max(worst, now - last);
    last = now;
    frames++;
    root.scrollTop += 60;
    if (now - start < ${ms}) requestAnimationFrame(step);
    else resolve({ worst, frames });
  };
  requestAnimationFrame(step);
})`;

/** A design whose first page holds one artboard of `color`: distinct colors, distinct bytes. */
function design(color: string, pages = 1): string {
  const session = createSession({ document: createDocument(), sessionSuffix: "h" });
  const at = { author: { kind: "human" } as const, time: 0 };
  let first: string | undefined;
  for (let index = 0; index < pages; index++) {
    const created = session.execute("createPage", { name: `Page ${index + 1}` }, at);
    assert(created.ok, "createPage failed", created);
    first ??= (created.output as { pageId: string }).pageId;
  }
  const made = session.execute(
    "createArtboard",
    { pageId: first, name: "Screen", width: 390, height: 844 },
    at,
  );
  assert(made.ok, "createArtboard failed", made);
  const artboard = (made.output as { nodeId: string }).nodeId;
  const styled = session.execute(
    "setStyles",
    { nodeIds: [artboard], declarations: [{ property: "background-color", value: color }] },
    at,
  );
  assert(styled.ok, "setStyles failed", styled);
  return serializeDocument(session.document as Document);
}

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

export async function homeChecks(
  running: RunningApp,
  folder: string,
  projectsDir: string,
  trashDir: string,
): Promise<void> {
  const contents = live(() => running.page);
  const shown = async () => (await contents.executeJavaScript(HOME_VIEW)) as Shown | null;
  const card = async (path: string) => (await shown())?.cards.find((c) => c.path === path);
  /** The first card whose file is there. */
  const present = async () => (await shown())?.cards.find((c) => !c.missing);
  const press = async (label: string) => {
    assert(await contents.executeJavaScript(CLICK(label)), `no button ${label}`, await shown());
  };
  /** A real click on the card of `path`, scrolled into view first. */
  const clickCard = async (path: string, modifiers: Modifier[] = []) => {
    assert(await contents.executeJavaScript(SCROLL_TO(path)), `no card ${path}`);
    const found = await card(path);
    assert(found !== undefined, `no card ${path}`);
    await click(contents, found.center, modifiers);
    // Another card under the click would be the one a check then acts on (#214).
    await waitFor(`the card of ${path} selected`, async () =>
      (await card(path))?.selected === true ? true : undefined,
    );
  };
  /** Rename on the selected card, once its field has the focus. */
  const rename = async (name: string) => {
    await press("Rename");
    await waitFor("the rename field", async () =>
      (await contents.executeJavaScript(
        `document.activeElement?.getAttribute("aria-label") === "New name"`,
      )) === true
        ? true
        : undefined,
    );
    await typed(contents, name);
    await key(contents, "Enter");
  };
  /** Clears the selection, the keys on Home. */
  const nothingSelected = async () => {
    await contents.executeJavaScript(`document.querySelector(".od-home").focus()`);
    await key(contents, "Escape");
    await waitFor("no selection", async () =>
      (await shown())?.cards.every((c) => !c.selected) === true ? true : undefined,
    );
  };
  const toggle: Modifier = process.platform === "darwin" ? "meta" : "control";

  const alpha = join(projectsDir, "Alpha.opendesign");
  const beta = join(projectsDir, "Beta.opendesign");
  const gamma = join(projectsDir, "Gamma.opendesign");
  const elsewhere = join(folder, "elsewhere");
  const known = join(elsewhere, "Known.opendesign");
  const gone = join(elsewhere, "Gone.opendesign");

  await check(
    "Home lists the projects folder and the known files with thumbnails; a deleted file is missing",
    async () => {
      await mkdir(projectsDir, { recursive: true });
      await mkdir(elsewhere, { recursive: true });
      await writeFile(alpha, design("#e4572e", 2));
      await writeFile(beta, design("#17bebb"));
      await writeFile(gamma, design("#ffc914"));
      await writeFile(known, design("#2e282a"));
      await writeFile(gone, design("#76b041"));
      // Opened once: the app knows them from then on.
      for (const path of [known, gone]) {
        // oxlint-disable-next-line no-await-in-loop -- one file transition at a time
        assert(await running.openPath(path), `${path} did not open`);
        // oxlint-disable-next-line no-await-in-loop -- one file transition at a time
        await openedDocument(running);
      }
      await rm(gone);

      const rendersBefore = await running.inside.renders();
      // From a document, Home closes it, as Close does.
      menuAction("home");
      const ours = [alpha, beta, gamma, known];
      const view = await waitFor(
        "Home's cards, each with its thumbnail",
        async () => {
          const now = await shown();
          if (now === null || running.controller.path !== null) return undefined;
          const found = ours.map((path) => now.cards.find((c) => c.path === path));
          return found.every((c) => c?.thumbnail === true) && now.cards.some((c) => c.path === gone)
            ? now
            : undefined;
        },
        Date.now() + 30_000,
      );
      // Thumbnails load lazily: each one, once in sight.
      for (const path of ours) {
        // oxlint-disable-next-line no-await-in-loop -- one card in sight at a time
        assert(await contents.executeJavaScript(SCROLL_TO(path)), `no card ${path}`);
        // oxlint-disable-next-line no-await-in-loop -- one card in sight at a time
        await waitFor(`the thumbnail of ${path} shown`, async () =>
          (await card(path))?.loaded === true ? true : undefined,
        );
      }
      const missing = view.cards.find((c) => c.path === gone);
      assert(missing?.missing === true && !missing.thumbnail, "the deleted file", missing);
      assert(view.text.includes("2 pages"), "Alpha's page count", view.text);
      // Rendered away from the user's screen, in the hidden render window.
      assert(running.renderer.window?.isVisible() !== true, "the render window is shown");

      // Listed again: nothing is rendered again.
      const renders = await running.inside.renders();
      assert(renders > rendersBefore, "no thumbnail was rendered");
      await contents.executeJavaScript(`window.dispatchEvent(new Event("focus"))`);
      await waitFor("a listing again", async () => ((await shown()) !== null ? true : undefined));
      await new Promise((resolve) => setTimeout(resolve, 500));
      assertEqual(await running.inside.renders(), renders, "renders after listing again");
    },
  );

  await check(
    "the sort field's arrow has the color of its text, not of what is around it",
    async () => {
      const [text, arrow, around] = (await contents.executeJavaScript(
        `[".od-home-tools select", ".od-home-tools select + svg", ".od-home"]
        .map((selector) => getComputedStyle(document.querySelector(selector)).color)`,
      )) as string[];
      assertEqual(arrow, text, "the arrow's color");
      assert(text !== around, "what is around has the field's color: nothing is tested", around);

      // Under the pointer, the text and both icons change together.
      const colors = `(() => {
        const box = document.querySelector(".od-home-tools select").parentElement;
        return [...box.children].map((one) => getComputedStyle(one).color);
      })()`;
      const [x, y] = (await contents.executeJavaScript(
        `(() => {
          const box = document.querySelector(".od-home-tools select").getBoundingClientRect();
          return [box.x + box.width / 2, box.y + box.height / 2];
        })()`,
      )) as [number, number];
      contents.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
      const hovered = await waitFor("the select hovered", async () => {
        const now = (await contents.executeJavaScript(colors)) as string[];
        return now[1] !== text ? now : undefined;
      });
      contents.sendInputEvent({ type: "mouseMove", x: 5, y: Math.round(y) });
      assertEqual(hovered, [hovered[1], hovered[1], hovered[1]], "the colors under the pointer");
      // Disabled, what is beside a control dims with it.
      const dimmed = (await contents.executeJavaScript(
        `[".od-home-tools select", ".od-home-search input"].map((selector) => {
          const control = document.querySelector(selector);
          control.disabled = true;
          const shown = [...control.parentElement.children].map((one) => getComputedStyle(one).opacity);
          control.disabled = false;
          return shown;
        })`,
      )) as string[][];
      const half = ["0.5", "0.5", "0.5"];
      assertEqual(dimmed, [half, half], "the opacity of disabled controls and of what is beside");
    },
  );

  await check("a selection moves no card, in a window too narrow for its actions", async () => {
    const narrow = 640;
    await restoringSize(running, async (_, height) => {
      await resizeContent(running, narrow, height);
      await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 0`);
      await nothingSelected();
      const before = (await contents.executeJavaScript(CARD_TOPS)) as number[];
      await contents.executeJavaScript(`document.querySelector(".od-home-card").click()`);
      await waitFor("the selection", async () =>
        (await shown())?.cards.some((c) => c.selected) === true ? true : undefined,
      );
      assertEqual(
        (await contents.executeJavaScript(CARD_TOPS)) as number[],
        before,
        "the cards' tops",
      );
      // Narrow, the bar holds in the window, and the end of the list scrolls clear of it.
      await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 1e6`);
      const [bar, last] = (await contents.executeJavaScript(BAR_AND_LAST_CARD)) as number[][];
      assert(bar !== undefined && last !== undefined, "no bar");
      assert(bar[0]! >= 0 && bar[2]! <= narrow, "the bar is cut", bar);
      assert(last[3]! <= bar[1]!, "the bar hides the last card", { bar, last });
    });
  });

  await check("a double click opens a card where the selection bar shows over it", async () => {
    await restoringSize(running, async (_, height) => {
      await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 0`);
      // One column, the window's end 36 px below the middle of a card's name: the middle of the
      // bar. The first card whose file is there: a missing one does not open.
      await resizeContent(running, 640, height);
      const end = Math.round(((await present())?.center[1] ?? 0) + 36);
      await resizeContent(running, 640, end);
      await nothingSelected();
      const target = await present();
      assert(target !== undefined, "no card");
      // The bar is there once it has shown for the time of a double click.
      await click(contents, target.center);
      await waitFor("the bar under the pointer", async () =>
        (await contents.executeJavaScript(BAR_AT(target.center))) === true ? true : undefined,
      );
      await nothingSelected();
      await doubleClick(contents, target.center);
      await waitFor("the card opened", async () =>
        running.controller.path === target.path ? true : undefined,
      );
      await openedDocument(running);
      assert(await closeAll(running), "close was refused");
    });
  });

  await check(
    "Home's bar and the canvas's float at the bottom center, one look for both",
    async () => {
      await nothingSelected();
      assertEqual(
        await contents.executeJavaScript(FLOATING_BAR(".od-selection-bar")),
        null,
        "the bar with nothing selected",
      );
      const file = await present();
      assert(file !== undefined, "no card");
      await clickCard(file.path);
      const home = (await contents.executeJavaScript(
        FLOATING_BAR(".od-selection-bar"),
      )) as FloatingBar;
      assertEqual(
        [home.height, home.bottom, home.offCenter],
        [46, 16, 0],
        "height, bottom, center",
      );
      assertEqual([home.bar.padding, home.bar.borderRadius], ["6px", "14px"], "the bar's box");
      assertEqual([home.button.width, home.button.height], ["32px", "32px"], "an icon's button");

      assert(await running.openPath(file.path), "open was refused");
      await openedDocument(running);
      const canvas = await waitFor(
        "the canvas's bar",
        async () =>
          ((await contents.executeJavaScript(FLOATING_BAR(".od-toolbar"))) as FloatingBar | null) ??
          undefined,
      );
      // The tools are in a larger bar, whose place the checks of the tools read.
      assertEqual(canvas.height, 56, "the height of the canvas's bar");
      assertEqual(look(canvas), look(home), "the canvas's bar, next to Home's");
      assert(await closeAll(running), "close was refused");
    },
  );

  await check("a press on the selection bar right after it shows is the bar's", async () => {
    await nothingSelected();
    await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 0`);
    const first = (await shown())?.cards[0];
    assert(first !== undefined, "no card");
    await click(contents, first.center);
    const clear = await waitFor("the bar", async () => {
      const at = (await contents.executeJavaScript(CLEAR_CENTER)) as [number, number] | null;
      return at ?? undefined;
    });
    await nothingSelected();
    // Sooner than a double click ends, but somewhere else.
    await click(contents, first.center);
    await click(contents, clear);
    await waitFor("the selection cleared", async () =>
      (await shown())?.cards.every((c) => !c.selected) === true ? true : undefined,
    );
  });

  await check(
    "a message stays in sight over the scrolled cards, and never hides them",
    async () => {
      const say = async (message: string) => {
        const projects = await running.inside.projects();
        const report = { folder: await running.inside.projectsFolder(), home: folder, projects };
        running.window.webContents.send(TO_RENDERER, { type: "projects", report, message });
        await waitFor("the message", async () =>
          (await shown())?.message === (message === "" ? null : message) ? true : undefined,
        );
        await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 300`);
        return (await contents.executeJavaScript(MESSAGE_IN_HOME)) as Record<string, number> | null;
      };
      await restoringSize(running, async () => {
        await resizeContent(running, 640, 600);
        const short = await say("Duplicated A.opendesign as A copy.opendesign.");
        assert(short !== null && short.scrolled === 300, "Home did not scroll", short);
        assertEqual(short.top, 12, "from Home's top to the message");
        const failures = Array.from(
          { length: 40 },
          (_, i) => `Could not trash File ${i}: refused.`,
        );
        const long = await say(failures.join(" "));
        assert(long !== null && long.top === 12, "the long message's place", long);
        assert(long.height! <= long.home! / 3, "the message hides the cards", long);
        await say("");
      });
    },
  );

  await check("Edit → Search Files goes to Home's search field", async () => {
    await waitFor("the menu item", async () =>
      Menu.getApplicationMenu()?.getMenuItemById("search-files")?.enabled === true
        ? true
        : undefined,
    );
    menuAction("search-files");
    await waitFor("the search field focused", async () =>
      (await contents.executeJavaScript(
        `document.activeElement?.closest(".od-home-search") != null`,
      )) === true
        ? true
        : undefined,
    );
    // Asked again with the list scrolled, the field has the focus but is out of sight.
    await restoringSize(running, async () => {
      await resizeContent(running, 640, 600);
      const top = `document.querySelector(".od-home-search").getBoundingClientRect().top`;
      await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 1e6`);
      assert(((await contents.executeJavaScript(top)) as number) < 0, "the field is in sight");
      menuAction("search-files");
      await waitFor("the search field in sight", async () =>
        ((await contents.executeJavaScript(top)) as number) >= 40 ? true : undefined,
      );
    });
  });

  await check(
    "rename, duplicate and Trash act on disk from Home; a rename onto a taken name is refused in the window",
    async () => {
      // A taken name: refused, with a message in the window, nothing moved.
      await clickCard(alpha);
      await rename("Beta");
      await waitFor("the refusal", async () =>
        (await shown())?.message?.includes("Beta.opendesign already exists") === true
          ? true
          : undefined,
      );
      assert(await exists(alpha), "Alpha moved");

      await clickCard(alpha);
      await rename("Alpha 2");
      const renamed = join(projectsDir, "Alpha 2.opendesign");
      await waitFor("the renamed card", async () =>
        (await card(renamed)) !== undefined && (await card(alpha)) === undefined ? true : undefined,
      );
      assert((await exists(renamed)) && !(await exists(alpha)), "the file on disk");

      await clickCard(beta);
      await press("Duplicate");
      const copy = join(projectsDir, "Beta copy.opendesign");
      await waitFor("the copy's card", async () =>
        (await card(copy)) === undefined ? undefined : true,
      );
      assert(await exists(copy), "the copy on disk");

      // Two cards, the second added with the platform's toggle, to the Trash once confirmed.
      await clickCard(copy);
      await clickCard(gamma, [toggle]);
      await waitFor("two selected", async () =>
        (await shown())?.cards.filter((c) => c.selected).length === 2 ? true : undefined,
      );
      await press("Move to Trash…");
      const confirm = await waitFor(
        "the confirmation",
        async () => (await shown())?.confirm ?? undefined,
      );
      assert(confirm.includes("These 2 files go to the Trash"), "the confirmation", confirm);
      const above = (await contents.executeJavaScript(CONFIRM_ABOVE_BAR)) as number | null;
      assert(above !== null && above >= 8, "the confirmation is not clear of the bar", above);
      assert(await exists(gamma), "trashed before it was confirmed");
      await press("Move 2 files to the Trash");
      await waitFor("the cards gone", async () =>
        (await card(copy)) === undefined && (await card(gamma)) === undefined ? true : undefined,
      );
      assert(!(await exists(copy)) && !(await exists(gamma)), "the files are still there");
      assert(
        (await exists(join(trashDir, "Gamma.opendesign"))) &&
          (await exists(join(trashDir, "Beta copy.opendesign"))),
        "the files are not in the Trash",
      );

      // The missing file leaves the list.
      await clickCard(gone);
      await press("Remove from list");
      await waitFor("the missing card gone", async () =>
        (await card(gone)) === undefined ? true : undefined,
      );

      // Nothing selected, a first click selects a card and moves none (#166 review: the actions
      // appearing above the grid put Duplicate under the second click of a double click).
      await contents.executeJavaScript(`document.querySelector(".od-home")?.focus()`);
      await key(contents, "Escape");
      await waitFor("nothing selected", async () =>
        (await shown())?.cards.some((c) => c.selected) === false ? true : undefined,
      );
      // At the top of Home, where nothing scrolled keeps the cards in place.
      await contents.executeJavaScript(`document.querySelector(".od-home").scrollTop = 0`);
      const first = (await shown())?.cards[0];
      assert(first !== undefined, "no card");
      await click(contents, first.center);
      const selected = await waitFor("the card selected", async () => {
        const now = await card(first.path);
        return now?.selected === true ? now : undefined;
      });
      assertEqual(selected.center, first.center, "the card's place after a first click");

      // A double click opens a card.
      assert(await contents.executeJavaScript(SCROLL_TO(renamed)), "no renamed card");
      const target = await card(renamed);
      assert(target !== undefined, "no renamed card");
      await doubleClick(contents, target.center);
      await waitFor("the card opened", async () =>
        running.controller.path === renamed ? true : undefined,
      );
      await openedDocument(running);
    },
  );

  await check(
    "a file open in a tab, moved away outside the app: no rename takes its path",
    async () => {
      const opened = running.controller.path;
      assert(opened !== null, "no document is open");
      const away = join(folder, "moved-away.opendesign");
      await moveFile(opened, away);
      menuAction("home");
      await waitFor("its card missing", async () =>
        (await card(opened))?.missing === true ? true : undefined,
      );
      await clickCard(beta);
      await rename(basename(opened, ".opendesign"));
      await waitFor("the refusal", async () =>
        (await shown())?.message?.includes("is open in a tab") === true ? true : undefined,
      );
      assert((await exists(beta)) && !(await exists(opened)), "Beta moved");
      // Left away: back, its thumbnail would render again in the next check, which counts them.
      assert(await closeAll(running), "close was refused");
    },
  );

  await check("Home stays responsive with 200 projects, each content rendered once", async () => {
    const many = join(folder, "many");
    await mkdir(many);
    // 200 files, 20 distinct contents: thumbnails go by content, so 20 renders.
    const colors = Array.from({ length: 20 }, (_, i) => `hsl(${i * 18} 70% 50%)`);
    const contentsOf = colors.map((color) => design(color));
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        writeFile(
          join(many, `Project ${String(i + 1).padStart(3, "0")}.opendesign`),
          contentsOf[i % 20] as string,
        ),
      ),
    );
    await running.inside.setProjectsFolder(many);
    const rendersBefore = await running.inside.renders();

    const started = Date.now();
    // From the document the last check opened; Home lists again when shown.
    if (running.controller.path === null) {
      await contents.executeJavaScript(`window.dispatchEvent(new Event("focus"))`);
    } else menuAction("home");
    await waitFor(
      "200 cards",
      async () =>
        ((await shown())?.cards.filter((c) => c.path.startsWith(many)).length ?? 0) >= 200
          ? true
          : undefined,
      Date.now() + 60_000,
    );
    const listedMs = Date.now() - started;
    // Thumbnails render in the background meanwhile: the window keeps drawing frames.
    const frames = (await contents.executeJavaScript(SCROLL_FRAMES(1500))) as {
      worst: number;
      frames: number;
    };
    console.log(
      `      200 projects listed in ${listedMs} ms; scrolling, the longest frame took ` +
        `${Math.round(frames.worst)} ms over ${frames.frames} frames`,
    );
    // Generous bounds: CI runs slower than a laptop, and other processes share it.
    // clock: 780 ms alone, on a small server (95 to 242 in CI): 200 files, none read yet, in another process.
    assert(listedMs < 40_000, "listing 200 projects took too long", listedMs);
    assert(frames.worst < 1000, "a frame took too long while thumbnails rendered", frames);
    assertEqual((await running.inside.renders()) - rendersBefore, 20, "renders for 20 contents");
    await running.inside.setProjectsFolder(projectsDir);
  });
}

/** Launched with a file that is not there: Home shows its list, never "Reading your projects…". */
export async function homeAfterMissingFile(running: RunningApp): Promise<void> {
  await check("launched with a missing file, Home lists the projects", async () => {
    const contents = running.window.webContents;
    // The file's tab opens, then goes: its page is not asked anything.
    await waitFor("the tab to go", async () =>
      running.tabs.list().length === 0 ? true : undefined,
    );
    await waitFor("Home's list", async () => {
      const view = (await contents.executeJavaScript(HOME_VIEW)) as Shown | null;
      return view !== null && !view.text.includes("Reading your projects") ? true : undefined;
    });
    assert(running.controller.path === null, "a document is open", running.controller.path);
  });
}
