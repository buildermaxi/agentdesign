// The CSS subset checks of the smoke test (#56): Chrome's own parser agrees with `core` on what is
// valid, and the reference screens lay out on the canvas exactly as their original HTML does.

import {
  type Document,
  getChildren,
  getPages,
  importHtml,
  isShorthand,
  MVP_PROPERTIES,
  type NodeId,
  parseInlineStyle,
  resolveStyleValue,
  resolveToken,
  compactStyles,
  serializeInlineStyle,
  SHORTHAND_LONGHANDS,
  validateDeclaration,
} from "@opendesign/core";
import {
  CSS_EXAMPLES,
  cssValueVariants,
  EXAMPLE_TOKENS,
  IGNORED_BY_CHROME,
  seededRandom,
  SHORTHAND_EXAMPLES,
  TOKEN_EXAMPLES,
  TRANSFORM_EXAMPLES,
} from "@opendesign/core/testing";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunningApp } from "../driver.ts";
import {
  actualSize,
  assert,
  assertEqual,
  type Box,
  check,
  live,
  openFile,
  sameBox,
} from "./harness.ts";
import {
  BLANK_BOXES,
  BLANK_TEXT_BOXES,
  CSS_SUPPORTS,
  SCENE_BOXES,
  SCENE_TEXT_BOXES,
  SHORTHAND_COMPUTED,
} from "./scripts.ts";

export type CssTools = {
  /** Runs `script` in a blank page holding `body`, in the same Chromium. */
  measureAlone<T>(body: string, script: string): Promise<T>;
  /** Builds a document with commands and writes it to `path`. */
  writeDocument(
    path: string,
    build: (exec: (name: string, input: unknown) => Record<string, string>) => void,
  ): Promise<Document>;
};

/** Width and height of the artboard each screen is inserted in: wider than the widest screen. */
const BOARD = { width: 1240, height: 1100 };

/**
 * Prefix values for the properties whose first example computes as their initial value after the
 * rest of the prefix (`50%` of an auto height, `visible` beside a hidden `overflow-x`).
 */
const NOISE: Readonly<Record<string, string>> = {
  "flex-basis": "10px",
  position: "relative",
  height: "40px",
  "overflow-y": "scroll",
  "border-right-width": "5px",
  "min-width": "10px",
  "max-width": "500px",
  "max-height": "500px",
  "padding-bottom": "3px",
  "padding-left": "4px",
  "background-color": "#123456",
  "border-bottom-width": "5px",
  "border-bottom-style": "dotted",
  "border-top-color": "#654321",
  "border-bottom-right-radius": "6px",
  "box-shadow": "1px 1px red",
  "font-size": "17px",
  "line-height": "1.7",
  "letter-spacing": "1px",
  // `text-wrap` also sets how a kept space wraps, which core leaves to `white-space`.
  "white-space": "pre-wrap",
};

export async function cssChecks(
  running: RunningApp,
  folder: string,
  screensDir: string,
  tools: CssTools,
): Promise<void> {
  const contents = live(() => running.page);

  /** Whether Chrome accepts each `[property, value]`, in order. */
  const supports = (cases: readonly (readonly [string, string])[]) => {
    const json = JSON.stringify(cases).replaceAll("<", "\\u003c");
    return tools.measureAlone<boolean[]>(
      `<script type="application/json" id="cases">${json}</script>`,
      CSS_SUPPORTS,
    );
  };

  await check(
    "Chrome accepts every example core accepts, and rejects its invalid ones",
    async () => {
      const accepted: [string, string][] = [];
      const invalid: [string, string][] = [];
      for (const [property, examples] of Object.entries(CSS_EXAMPLES)) {
        for (const [, canonical] of examples.accepted) accepted.push([property, canonical]);
        for (const [value, reason] of examples.rejected) {
          if (reason === "invalid-value") invalid.push([property, value]);
        }
      }
      const [yes, no] = await Promise.all([supports(accepted), supports(invalid)]);
      const refused = accepted.filter((_, i) => yes[i] !== true);
      assertEqual(refused, [], "accepted by core, refused by Chrome");
      const taken = invalid.filter((_, i) => no[i] !== false);
      assertEqual(taken, [], "invalid for core, accepted by Chrome");
    },
  );

  await check(
    "Chrome computes every shorthand example as core expands it, and rejects its invalid ones",
    async () => {
      // A value that is not the initial one for every property, so that a longhand the shorthand
      // resets and its expansion leaves out shows: an example's, or one of `NOISE` where the
      // examples start with the initial value (checked in the page). No image: the blank page has
      // no library.
      const noise: Record<string, string> = {};
      for (const property of MVP_PROPERTIES) {
        const value = CSS_EXAMPLES[property]?.accepted
          .map(([, canonical]) => canonical)
          .find((canonical) => !canonical.includes("url("));
        if (value !== undefined) noise[property] = value;
      }
      Object.assign(noise, NOISE);
      const cases: [string, string, string][] = [];
      const invalid: [string, string][] = [];
      for (const [shorthand, examples] of Object.entries(SHORTHAND_EXAMPLES)) {
        for (const [value, styles] of examples.accepted) {
          const longhands = serializeInlineStyle({ ...styles });
          cases.push([shorthand, value, longhands]);
          // And as an export writes them (#197), when it is one declaration.
          const compact = Object.entries(compactStyles({ ...styles }, EXAMPLE_TOKENS));
          const [written] = compact;
          if (written !== undefined && compact.length === 1) cases.push([...written, longhands]);
        }
        for (const [value, reason] of examples.rejected) {
          if (reason === "invalid-value") invalid.push([shorthand, value]);
        }
      }
      const data = { prefix: serializeInlineStyle(noise), properties: MVP_PROPERTIES, cases };
      const json = JSON.stringify(data).replaceAll("<", "\\u003c");
      const [{ differences, unchanged }, no] = await Promise.all([
        tools.measureAlone<{ differences: unknown[]; unchanged: string[] }>(
          `<script type="application/json" id="cases">${json}</script>`,
          SHORTHAND_COMPUTED,
        ),
        supports(invalid),
      ]);
      assertEqual(unchanged, [], "properties the prefix leaves at their initial value");
      assertEqual(differences, [], "computed differently from the shorthand and its longhands");
      const taken = invalid.filter((_, i) => no[i] !== false);
      assertEqual(taken, [], "invalid for core, accepted by Chrome");
    },
  );

  await check("Chrome accepts every variant of the examples that core accepts", async () => {
    const accepted: [string, string][] = [];
    for (const [property, value] of cssValueVariants(seededRandom(56), 40)) {
      const result = validateDeclaration(property, value);
      if (result.ok) accepted.push([property, result.value]);
    }
    assert(accepted.length > 1000, "too few variants are accepted", accepted.length);
    const yes = await supports(accepted);
    assertEqual(
      accepted.filter((_, i) => yes[i] !== true),
      [],
      "accepted by core, refused by Chrome",
    );
  });

  await check(
    "tokens in shorthands, fallbacks and values: Chrome computes what core stores, in every mode (#124, #160)",
    async () => {
      const accepted = TOKEN_EXAMPLES.accepted.map(({ declaration }) => {
        const { styles } = parseInlineStyle(declaration, EXAMPLE_TOKENS);
        return {
          declaration,
          stored: serializeInlineStyle(styles),
          longhands: Object.keys(styles),
          styles,
        };
      });
      // A declaration core refuses as CSS does computes as none at all: core stores nothing.
      const ignored = TOKEN_EXAMPLES.rejected
        .filter(([, reason]) => IGNORED_BY_CHROME.has(reason))
        .map(([declaration]) => {
          const property = declaration.slice(0, declaration.indexOf(":"));
          const longhands = isShorthand(property) ? SHORTHAND_LONGHANDS[property] : [property];
          return { declaration, stored: "", longhands: [...longhands] };
        });
      // As an export writes them (#197).
      const exported = accepted.map(({ stored, longhands, styles }) => ({
        declaration: serializeInlineStyle(compactStyles(styles, EXAMPLE_TOKENS)),
        stored,
        longhands,
      }));
      const pairs = [...accepted, ...exported, ...ignored];
      const measured = await Promise.all(
        EXAMPLE_TOKENS.modes.map((mode) => {
          const root = Object.keys(EXAMPLE_TOKENS.items)
            .map((name) => {
              const resolved = resolveToken(EXAMPLE_TOKENS, name, mode);
              if (!resolved.ok) throw new Error(resolved.message);
              return `${name}: ${resolved.value}`;
            })
            .join("; ");
          // What core stores also computes as the literals it reads there: Chrome renders it.
          const literals = accepted.map(({ declaration, stored, longhands, styles }) => ({
            declaration: stored,
            stored: serializeInlineStyle(
              Object.fromEntries(
                Object.entries(styles).map(([property, value]) => {
                  const literal = resolveStyleValue(property, value, EXAMPLE_TOKENS, mode);
                  if (literal === undefined) throw new Error(`${declaration}: no value in ${mode}`);
                  return [property, literal];
                }),
              ),
            ),
            longhands,
          }));
          const compared = [...pairs, ...literals];
          const rows = compared
            .map(
              ({ declaration, stored }, i) =>
                `<div id="written-${i}" style="${escapeAttribute(declaration)}"></div>` +
                `<div id="stored-${i}" style="${escapeAttribute(stored)}"></div>`,
            )
            .join("");
          const longhands = JSON.stringify(compared.map((pair) => pair.longhands));
          return tools.measureAlone<string[]>(
            `<div style="${escapeAttribute(root)}">${rows}</div>` +
              `<script type="application/json" id="cases">${longhands.replaceAll("<", "\\u003c")}</script>`,
            COMPUTED_PAIRS,
          );
        }),
      );
      EXAMPLE_TOKENS.modes.forEach((mode, i) => {
        assertEqual(
          measured[i],
          [],
          `in mode ${mode}, the longhands that differ between a declaration and what core stores`,
        );
      });
      assert(accepted.length > 10, "too few accepted token examples", accepted.length);
      assert(ignored.length > 5, "too few token examples Chrome ignores", ignored.length);
    },
  );

  await check(
    "Chrome computes a 3D transform as the 2D one core stores for it (#123)",
    async () => {
      const pairs = TRANSFORM_EXAMPLES.accepted.map(([written]) => {
        const declaration = `transform: ${written}`;
        const { styles, diagnostics } = parseInlineStyle(declaration);
        assertEqual(diagnostics, [], `the diagnostics of ${declaration}`);
        return { declaration, stored: serializeInlineStyle(styles) };
      });
      const box = "width: 100px; height: 40px";
      const rows = pairs
        .map(
          ({ declaration, stored }, i) =>
            `<div id="written-${i}" style="${box}; ${escapeAttribute(declaration)}"></div>` +
            `<div id="stored-${i}" style="${box}; ${escapeAttribute(stored)}"></div>`,
        )
        .join("");
      const longhands = JSON.stringify(pairs.map(() => ["transform"]));
      const differences = await tools.measureAlone<string[]>(
        `${rows}<script type="application/json" id="cases">${longhands}</script>`,
        COMPUTED_PAIRS,
      );
      assertEqual(differences, [], "computed differently from what core stores");
    },
  );

  await check(
    "reference screens: every box and text box on the canvas is the same as in the original HTML",
    async () => {
      const files = readdirSync(screensDir)
        .filter((file) => file.endsWith(".html"))
        .toSorted();
      assertEqual(files.length, 5, "the number of reference screens");
      const sources = files.map((file) => readFileSync(join(screensDir, file), "utf8"));
      const path = join(folder, "screens.opendesign");
      const doc = await tools.writeDocument(path, (exec) => {
        const { pageId } = exec("createPage", { name: "Screens" });
        files.forEach((file, index) => {
          const board = exec("createArtboard", { pageId, name: file, ...BOARD }).nodeId;
          const html = sources[index] as string;
          const { diagnostics } = importHtml(html, { modes: ["default"], items: {} });
          assertEqual(diagnostics, [], `the diagnostics of ${file}`);
          exec("insertHtml", { parent: board, html });
        });
      });
      assert(await openFile(running, path), "open was refused");
      // Compared in CSS pixels: at 100%, not at the zoom the document opens fitted to.
      await actualSize(running);

      type Measured = { size: number[]; boxes: Box[] };
      const scene = (await contents.executeJavaScript(SCENE_BOXES)) as Record<
        string,
        { size: number[]; boxes: Record<string, Box> }
      >;
      const sceneText = (await contents.executeJavaScript(SCENE_TEXT_BOXES)) as Record<
        string,
        Box[]
      >;
      const boards = getChildren(doc, getPages(doc)[0] as string);
      assertEqual(boards.length, files.length, "one artboard per screen");
      const measured = await Promise.all(
        boards.map((board, index) => {
          const styles = serializeInlineStyle(doc.nodes[board]?.styles ?? {});
          const body = `<div style="${styles}">${sources[index] as string}</div>`;
          return Promise.all([
            tools.measureAlone<Measured>(body, BLANK_BOXES),
            tools.measureAlone<Box[]>(body, BLANK_TEXT_BOXES),
          ]);
        }),
      );
      for (const [index, board] of boards.entries()) {
        const file = files[index] as string;
        const [alone, aloneText] = measured[index] as [Measured, Box[]];
        const inScene = scene[board];
        assert(inScene !== undefined, `${file} is not in the scene`);
        assert(sameBox(inScene.size, alone.size), `the size of ${file}'s artboard`, {
          scene: inScene.size,
          alone: alone.size,
        });

        const order: NodeId[] = [];
        const stack = getChildren(doc, board).toReversed();
        for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
          order.push(id);
          stack.push(...getChildren(doc, id).toReversed());
        }
        assertEqual(alone.boxes.length, order.length, `the element count of ${file}`);
        order.forEach((id, i) => {
          const a = inScene.boxes[id];
          const b = alone.boxes[i];
          assert(a !== undefined && b !== undefined && sameBox(a, b), `${file}: box of ${id}`, {
            node: doc.nodes[id]?.name,
            scene: a,
            alone: b,
          });
        });

        const text = sceneText[board] ?? [];
        assertEqual(text.length, aloneText.length, `the text box count of ${file}`);
        text.forEach((box, i) => {
          const other = aloneText[i];
          assert(other !== undefined && sameBox(box, other), `${file}: text box ${i}`, {
            scene: box,
            alone: other,
          });
        });
      }
    },
  );
}

/** `text` in a double-quoted attribute. */
const escapeAttribute = (text: string) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

/**
 * For each `[longhands]` of `#cases`, the longhands whose computed value differs between
 * `#written-i` and `#stored-i` (which may have no style), as `i property: written ≠ stored`. A
 * longhand Chrome computes as empty on both is a difference too: the property would not be compared.
 */
const COMPUTED_PAIRS = `(() => {
  const cases = JSON.parse(document.getElementById("cases").textContent);
  const differences = [];
  cases.forEach((longhands, i) => {
    const written = getComputedStyle(document.getElementById("written-" + i));
    const stored = getComputedStyle(document.getElementById("stored-" + i));
    for (const property of longhands) {
      const a = written.getPropertyValue(property);
      const b = stored.getPropertyValue(property);
      if (a !== b || a === "") differences.push(i + " " + property + ": " + a + " ≠ " + b);
    }
  });
  return differences;
})()`;
