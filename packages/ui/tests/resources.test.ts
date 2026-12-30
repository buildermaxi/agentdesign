// What a page has around it (#266): where it loads images and fonts from, what it may do, and what
// it says of what is missing.

import { ACTIONS, createDocument, isAccelerator } from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { actionsFor, APP_CAPABILITIES } from "../src/capabilities.ts";
import {
  describeMissing,
  familyCheck,
  installedProbe,
  missingFonts,
} from "../src/missing-resources.ts";
import {
  SERVER_RESOURCES,
  fontUrl,
  imageUrl,
  type ResourceUrls,
  stylesWithUrls,
} from "../src/resources.ts";
import { editor } from "./helpers.ts";

const HASH = "ab".repeat(32);
const URLS: ResourceUrls = {
  image: (hash) => `/images/${hash}?view=v`,
  libraryImage: (hash) => `/library/${hash}`,
  thumbnail: (hash) => `/files/${hash}`,
  font: (hash) => `/fonts/${hash}`,
};

const inBrowser = () => actionsFor({ native: false }).map(({ id }) => id as string);
const dom = (of: unknown) =>
  ({ createElement: () => ({ getContext: () => of }) }) as unknown as globalThis.Document;

/** A text in each of `values`, its families. */
function texts(...values: string[]) {
  const made = editor(createDocument());
  const pageId = made.execute("createPage", { name: "Page" }).output.pageId!;
  const board = made.execute("createArtboard", { pageId, name: "Board", width: 9, height: 9 })
    .output.nodeId!;
  made.execute("setToken", { name: "--body", type: "fontFamily", value: "Lost, Inter" });
  for (const value of values) {
    const id = made.execute("createNode", { parent: board, type: "Text", tag: "p", text: "x" })
      .output.nodeId!;
    made.execute("setStyles", {
      nodeIds: [id],
      declarations: [{ property: "font-family", value }],
    });
  }
  return { ...made, board };
}

const styles = (background: string) => ({ color: "red", "background-image": background });

test("a reference to the library becomes an address, and nothing else changes", () => {
  expect(imageUrl(URLS, `asset://${HASH}`)).toBe(`/images/${HASH}?view=v`);
  expect(imageUrl(URLS, "data:image/png;base64,AA")).toBe("data:image/png;base64,AA");
  expect(fontUrl(URLS, `font://${HASH}`)).toBe(`/fonts/${HASH}`);
  // As a file may have it: any case, spaces, quotes or none, an escape, the fallback of a token.
  for (const [written, shown] of [
    [`url(asset://${HASH})`, `url(/images/${HASH}?view=v)`],
    [`url("asset://${HASH}")`, `url("/images/${HASH}?view=v")`],
    [`URL( 'asset://${HASH}' )`, `URL( '/images/${HASH}?view=v' )`],
    [`url("\\61sset://${HASH}")`, `url("/images/${HASH}?view=v")`],
    [`var(--none, url( asset://${HASH} ))`, `var(--none, url( /images/${HASH}?view=v ))`],
  ] as const) {
    const more = (one: string) => styles(`${one}, linear-gradient(red, blue), ${one}`);
    expect(stylesWithUrls(URLS, more(written))).toEqual(more(shown));
    expect(stylesWithUrls(SERVER_RESOURCES, more(written))).toEqual(more(written));
  }
  const plain = styles("linear-gradient(red, blue)");
  expect(stylesWithUrls(URLS, plain)).toBe(plain);
});

describe("the actions of a page", () => {
  test("the app has them all", () => {
    expect(actionsFor(APP_CAPABILITIES)).toEqual([...ACTIONS]);
  });

  test("a browser has those that need no app around the page, with the keys it gets", () => {
    const there = inBrowser();
    // The whole list: one added to the registry has to be thought of here.
    expect(there.toSorted()).toEqual(
      [
        "align-bottom",
        "align-center",
        "align-left",
        "align-middle",
        "align-right",
        "align-top",
        "bold",
        "close",
        "command-palette",
        "comment-tool",
        "copy",
        "copy-mcp-url",
        "cut",
        "delete",
        "distribute-horizontally",
        "distribute-vertically",
        "duplicate",
        "edit-text",
        "frame-tool",
        "hand-tool",
        "home",
        "image-library",
        "italic",
        "keyboard-shortcuts",
        "leave-text",
        "line-break",
        "move-tool",
        "next-tab",
        "nudge",
        "nudge-big",
        "pan",
        "paste",
        "previous-tab",
        "redo",
        "search-files",
        "select-all",
        "select-parent",
        "text-tool",
        "underline",
        "undo",
        "zoom-in",
        "zoom-out",
        "zoom-to-100",
        "zoom-to-fit",
        "zoom-to-selection",
      ].toSorted(),
    );
    const close = actionsFor({ native: false }).find(({ id }) => id === "close");
    expect(close?.shortcuts.other.some(isAccelerator)).toBe(false);
  });
});

describe("what is missing", () => {
  test("a family is missing once, by the first a value names, with what shows in its place", () => {
    const has = familyCheck(
      [{ family: "Inter", weight: 400, style: "normal", src: `font://${HASH}` }],
      (family) => family === "Arial",
    );
    const { doc } = texts(
      "INTER, serif",
      "'No Such', Nope, arial, Arial",
      "'no such', serif",
      "Alone",
      "var(--body)",
      "system-ui, Whatever",
    );
    expect(missingFonts(doc, has)).toEqual([
      { family: "Alone", shownAs: null, failed: false },
      { family: "Lost", shownAs: "Inter", failed: false },
      { family: "No Such", shownAs: "Arial", failed: false },
    ]);
    expect(missingFonts(createDocument(), has)).toEqual([]);
    // Known, but its file did not load: the next one shows.
    expect(
      missingFonts(texts("Inter, Arial", "Arial, serif").doc, has, new Set(["inter"])),
    ).toEqual([{ family: "Inter", shownAs: "Arial", failed: true }]);
  });

  test("a font only an icon's markup names is missing too (#7)", () => {
    const { doc, board, execute } = texts();
    execute("insertHtml", {
      parent: board,
      html: `<svg><text font-family="Lost, Arial">a</text><text style="font-family: inherit">b</text></svg>`,
    });
    expect(missingFonts(doc, () => false)).toEqual([
      { family: "Lost", shownAs: null, failed: false },
    ]);
  });

  test("a missing image is told by the layers that show it, a few at most", () => {
    const { doc, board, execute } = texts();
    expect(describeMissing(doc, [], [])).toBeNull();
    // Named by nothing any more.
    expect(describeMissing(doc, [], [HASH])).toBeNull();
    for (const name of ["One", "Two", "Three", "Four"]) {
      execute("createNode", {
        parent: board,
        type: "Image",
        tag: "img",
        name,
        src: `asset://${HASH}`,
      });
    }
    execute("setStyles", {
      nodeIds: [board],
      declarations: [{ property: "background-image", value: `url("asset://${HASH}")` }],
    });
    expect(
      describeMissing(doc, [{ family: "Lost", shownAs: null, failed: false }], [HASH])?.lines,
    ).toEqual([
      "The font “Lost” is not on this computer, nor downloaded on the server: its text shows in " +
        "the browser's own font and may wrap differently.",
      "An image of “Board”, “One”, “Two” and 2 more is not in the server's image library: its " +
        "place is empty.",
    ]);
  });

  test("an installed family is told by the width of a text over two others", () => {
    const widths: Record<string, number> = { monospace: 10, serif: 7, '"Arial"': 8, '"Mono"': 10 };
    let font = "";
    const context = {
      set font(value: string) {
        font = value;
      },
      measureText: () => ({
        // The first family there is, as a browser picks it.
        width: font
          .replace(/^\S+ /, "")
          .split(", ")
          .flatMap((family) => widths[family] ?? [])[0],
      }),
    };
    const installed = installedProbe(dom(context));
    expect(["Arial", "Mono", "Nowhere", 'Bad"name'].map(installed)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    // Nothing to measure with: nothing is said to be missing.
    expect(installedProbe(dom(null))("Nowhere")).toBe(true);
  });
});
