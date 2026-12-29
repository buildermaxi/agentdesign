// The panels' checks of the smoke test, with real input events: a node selected on the canvas
// selects its row (its ancestors open), a row renamed in place renames the node and saves it to
// the file, and a drop the nesting rule refuses shows why and changes nothing. The left panel's
// columns and row heights, which only a real layout can tell (#184).

import { type Document, nodeNameIn, openDocument } from "@opendesign/core";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  check,
  countChanges,
  live,
  menuAction,
  openedDocument,
  openFile,
  resizeContent,
  restoringSize,
  typed,
  waitFor,
  writeDocument,
} from "./harness.ts";
import { click, doubleClick, key, sendEvents } from "./input.ts";
import {
  FOCUSED_CONTROL,
  LAYER_ROWS,
  LAYERS_REFUSAL,
  LAYERS_REFUSAL_TOP,
  LAYERS_TREE_RECT,
  LEFT_PANEL,
  NEXT_FRAMES,
  NODE_RECTS,
  RENAME_FOCUSED,
} from "./scripts.ts";

type Rect = [x: number, y: number, width: number, height: number];
type Row = { id: string; name: string | null; selected: boolean; rect: Rect };

/** Items of the long list: more rows than the tree shows at once. */
const LIST_ITEMS = 80;
/** The platform modifier: ⌘ on a Mac, Ctrl elsewhere. A click with it selects the deepest node. */
const PLATFORM = process.platform === "darwin" ? "meta" : "control";

/** How long a save count must stay put to count as settled. */
const SETTLE_MS = 400;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The buttons of the canvas's bars something else covers an end of; `null` with no bar shown. */
const COVERED_TOOLS = `(() => {
  const buttons = [...document.querySelectorAll(".od-bars button")];
  if (buttons.length === 0) return null;
  const covered = buttons.filter((button) => {
    const { left, right, top, height } = button.getBoundingClientRect();
    return [left + 2, right - 2].some(
      (x) => !button.contains(document.elementFromPoint(x, top + height / 2)),
    );
  });
  return covered.map((button) => button.getAttribute("aria-label") ?? button.textContent);
})()`;

/**
 * `--od-ui-accent` as a panel of the editor has it, as node `id` has it, and the color the node
 * computes from a `var()` that names it.
 */
const EDITOR_VALUES = (id: string) => `(() => {
  const read = (element) => getComputedStyle(element).getPropertyValue("--od-ui-accent");
  const node = document.querySelector('[data-od-id="${id}"]');
  const before = node.style.color;
  node.style.color = "var(--od-ui-accent, rgb(1, 2, 3))";
  const color = getComputedStyle(node).color;
  node.style.color = before;
  return { editor: read(document.querySelector(".od-panel")), node: read(node), color };
})()`;

const NOTES = `document.querySelector('[aria-label="Project notes"]')`;
const NOTES_VALUE = `${NOTES}?.value ?? null`;
const NOTES_RECT = `(() => {
  const rect = ${NOTES}?.getBoundingClientRect();
  return rect === undefined ? null : [rect.x, rect.y, rect.width, rect.height];
})()`;
const PANEL_RIGHT = `document.querySelector('.od-panel[data-side="right"]').getBoundingClientRect().right`;

export async function panelChecks(running: RunningApp, folder: string): Promise<void> {
  const contents = live(() => running.page);
  const names: Record<string, string> = {};
  const byName = (name: string) => {
    const id = names[name];
    assert(id !== undefined, `no node named ${name}`);
    return id;
  };
  const nameAll = (doc: Document) => {
    for (const id of Object.keys(doc.nodes)) names[nodeNameIn(doc, id)] = id;
  };
  const path = join(folder, "panels.opendesign");
  await writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Panels" });
    const board = exec("createArtboard", { pageId, name: "Board", width: 400, height: 500 })
      .nodeId as string;
    exec("insertHtml", {
      parent: board,
      html:
        `<div data-od-name="Card" style="margin: 40px; width: 200px; height: 100px; ` +
        `background-color: #ff0000"></div>` +
        `<p data-od-name="Para" style="margin: 0 40px"><span data-od-name="Word">Hello</span></p>` +
        `<div data-od-name="List" style="margin: 0 40px">` +
        Array.from(
          { length: LIST_ITEMS },
          (_, i) =>
            `<div data-od-name="Item ${i}" style="width: 60px; height: 2px; background-color: #0000ff"></div>`,
        ).join("") +
        `</div>`,
    });
  });

  const saves = countChanges();
  const savedNotes = (notes: string | undefined) =>
    waitFor(`the file with the notes ${notes}`, async () => {
      const opened = openDocument(await readFile(path, "utf8"));
      return opened.ok && opened.document.meta.notes === notes ? true : undefined;
    });

  const rows = async (): Promise<Row[]> => {
    await contents.executeJavaScript(NEXT_FRAMES);
    return (await contents.executeJavaScript(LAYER_ROWS)) as Row[];
  };
  const rowOf = async (name: string): Promise<Row> =>
    waitFor(`the row of ${name}`, async () =>
      (await rows()).find((row) => row.id === byName(name)),
    );

  try {
    await check("a node selected on the canvas selects its row, its ancestors open", async () => {
      assert(await openFile(running, path), "open was refused");
      nameAll(await openedDocument(running));
      await actualSize(running);
      assertEqual(
        (await rows()).map((row) => row.name),
        ["Board"],
        "the artboard's row, closed",
      );
      const card = ((await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>)[
        byName("Card")
      ];
      assert(card !== undefined, "the card is not in the scene");
      await click(contents, center(card));
      await waitFor("the card's row selected", async () => {
        const shown = await rows();
        const row = shown.find((one) => one.id === byName("Card"));
        return row?.selected === true && shown.filter((one) => one.selected).length === 1
          ? true
          : undefined;
      });
      assertEqual(
        (await rows()).map((row) => row.name),
        ["Board", "Card", "Para", "List"],
        "the artboard opened",
      );
    });

    await check("the left panel's headings, pages and layers line up", async () => {
      const found = (await contents.executeJavaScript(LEFT_PANEL)) as Record<
        "starts" | "ends" | "headings" | "rows" | "steps",
        number[]
      >;
      const one = (what: keyof typeof found, count: number, apart = 0) => {
        const values = found[what];
        assert(values.length === count, `how many ${what}`, found);
        const spread = Math.max(...values) - Math.min(...values);
        assert(spread <= apart, `the ${what} differ`, found);
        return values[0] as number;
      };
      // Two headings, a page's icon and the artboard's chevron, drawn inside its own box; a toggle, a
      // check and four layers.
      one("starts", 4, 5);
      one("ends", 6, 2);
      one("headings", 2);
      // The stylesheet's height is the one the tree is laid out with, a pixel apart.
      assertEqual(one("rows", 4) + 1, one("steps", 3), "a row's height and the next row's place");
    });

    await check("in a small window, no panel covers a tool of the canvas", async () => {
      await restoringSize(running, async () => {
        for (const width of [700, 800, 1000]) {
          // oxlint-disable-next-line no-await-in-loop -- one window, a size at a time
          await resizeContent(running, width, 640);
          // Each end of a button is the button's own.
          // oxlint-disable-next-line no-await-in-loop -- as above
          await waitFor(`every tool in reach at ${width}`, async () => {
            const covered = (await contents.executeJavaScript(COVERED_TOOLS)) as string[] | null;
            return covered?.length === 0 ? true : undefined;
          });
        }
      });
    });

    await check("Tab goes from a page to its delete button, shown while it has it", async () => {
      await contents.executeJavaScript(`document.querySelector(".od-page-name").focus()`);
      await key(contents, "Tab");
      assertEqual(
        await contents.executeJavaScript(FOCUSED_CONTROL),
        { name: "Delete Panels", width: 26 },
        "the focus after a page's name",
      );
    });

    await check("a design's var() never reads a value of the editor's stylesheet", async () => {
      assertEqual(
        await contents.executeJavaScript(EDITOR_VALUES(byName("Card"))),
        { editor: "#0865dc", node: "", color: "rgb(1, 2, 3)" },
        "`--od-ui-accent` on the editor's element, then on a node",
      );
    });

    await check(
      "a row selected far down a long list is scrolled into the tree's view",
      async () => {
        const first = ((await contents.executeJavaScript(NODE_RECTS)) as Record<string, Rect>)[
          byName("Item 0")
        ];
        assert(first !== undefined, "the first item is not in the scene");
        await click(contents, center(first), [PLATFORM]);
        menuAction("select-all");
        const last = byName(`Item ${LIST_ITEMS - 1}`);
        const row = await waitFor("the last item's row", async () => {
          const found = (await rows()).find((one) => one.id === last);
          return found?.selected === true ? found : undefined;
        });
        const tree = (await contents.executeJavaScript(LAYERS_TREE_RECT)) as Rect;
        assert(
          row.rect[1] >= tree[1] && row.rect[1] + row.rect[3] <= tree[1] + tree[3],
          "the selected row is outside the tree's view",
          { row: row.rect, tree },
        );
        await key(contents, "Escape");
        await key(contents, "Escape");
      },
    );

    await check("renaming a row renames the node and saves it", async () => {
      const before = saves.count;
      const row = await rowOf("Card");
      await doubleClick(contents, center(row.rect));
      await waitFor("the name field", async () =>
        (await contents.executeJavaScript(RENAME_FOCUSED)) ? true : undefined,
      );
      await typed(contents, "Hero card");
      await key(contents, "Return");
      await waitFor("the row renamed", async () =>
        (await rows()).some((one) => one.id === byName("Card") && one.name === "Hero card")
          ? true
          : undefined,
      );
      const doc = await openedDocument(running);
      assertEqual(doc.nodes[byName("Card")]?.name, "Hero card", "the node's name");
      await waitFor("the save", async () => (saves.count > before ? true : undefined));
      await waitFor("the file renamed", async () => {
        const opened = openDocument(await readFile(path, "utf8"));
        return opened.ok && opened.document.nodes[byName("Card")]?.name === "Hero card"
          ? true
          : undefined;
      });
      await sleep(SETTLE_MS);
      assertEqual(saves.count - before, 1, "saves of a rename");
    });

    await check("with nothing selected, the notes are written in the panel and saved", async () => {
      await key(contents, "Escape");
      await key(contents, "Escape");
      const rect = await waitFor("the notes field", async () => {
        await contents.executeJavaScript(NEXT_FRAMES);
        return ((await contents.executeJavaScript(NOTES_RECT)) as Rect | null) ?? undefined;
      });
      const right = (await contents.executeJavaScript(PANEL_RIGHT)) as number;
      assert(rect[3] >= 80 && rect[0] + rect[2] <= right, "the field's box", { rect, right });
      await click(contents, center(rect));
      await typed(contents, "For nurses.\nCalm, no red.");
      await key(contents, "Escape");
      await savedNotes("For nurses.\nCalm, no red.");
      const lines = (await contents.executeJavaScript(NOTES_RECT)) as Rect;
      assert(lines[3] >= rect[3], "the field got shorter than it was empty", { rect, lines });
      menuAction("undo");
      await savedNotes(undefined);
      menuAction("redo");
      await savedNotes("For nurses.\nCalm, no red.");
      assertEqual(
        await contents.executeJavaScript(NOTES_VALUE),
        "For nurses.\nCalm, no red.",
        "the field after Undo and Redo",
      );
    });

    await check("a refused drop shows why and changes nothing", async () => {
      const before = saves.count;
      const document = JSON.stringify(await openedDocument(running));
      const card = await rowOf("Card");
      const para = await rowOf("Para");
      const from = center(card.rect);
      const to = center(para.rect);
      await sendEvents(contents, [
        { type: "mouseMove", x: from[0], y: from[1] },
        {
          type: "mouseDown",
          x: from[0],
          y: from[1],
          button: "left",
          clickCount: 1,
        },
      ]);
      const steps = 6;
      for (let i = 1; i <= steps; i++) {
        // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
        await sendEvents(contents, [
          {
            type: "mouseMove",
            x: from[0] + ((to[0] - from[0]) * i) / steps,
            y: from[1] + ((to[1] - from[1]) * i) / steps,
            modifiers: ["leftbuttondown"],
          },
        ]);
        // oxlint-disable-next-line no-await-in-loop -- one input event per frame, in order
        await contents.executeJavaScript(NEXT_FRAMES);
      }
      const refusal = (await contents.executeJavaScript(LAYERS_REFUSAL)) as string | null;
      assert(refusal?.includes("`p`") === true, "no reason shown for the refused drop", refusal);
      // Just under the pointer: neither over it nor off by the panel's heading.
      const top = (await contents.executeJavaScript(LAYERS_REFUSAL_TOP)) as number;
      assert(top > to[1] && top < to[1] + 24, "the reason's place", { top, pointer: to[1] });
      await sendEvents(contents, [
        {
          type: "mouseUp",
          x: to[0],
          y: to[1],
          button: "left",
          clickCount: 1,
        },
      ]);
      await sleep(SETTLE_MS);
      assertEqual(await contents.executeJavaScript(LAYERS_REFUSAL), null, "the reason after");
      assertEqual(saves.count, before, "saves of a refused drop");
      assertEqual(JSON.stringify(await openedDocument(running)), document, "the document");
    });
  } finally {
    saves.stop();
  }
}

function center([x, y, width, height]: Rect): [number, number] {
  return [Math.round(x + width / 2), Math.round(y + height / 2)];
}
