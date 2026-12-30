// The checks Chrome makes for the agent (#62), in real Electron through the app's MCP server:
// `lint` finds exactly the problems planted in an artboard, and none that are not real on the
// reference screens; `render_breakpoints` renders one artboard at several widths without changing
// the document; `get_accessibility_tree` gives Chrome's roles and names, tied to the nodes.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nodeNameIn } from "@opendesign/core";
import type { RunningApp } from "../driver.ts";
import { assert, assertEqual, check, closeOthers, goTo, openedDocument } from "./harness.ts";
import { connect, output } from "./mcp.ts";

type Finding = { rule: string; severity: string; nodeIds: string[]; data: Record<string, unknown> };

/** `each` with its keys sorted: an object compared whatever the order it was built in. */
const byName = (each: Record<string, string>) =>
  Object.fromEntries(Object.entries(each).toSorted(([a], [b]) => a.localeCompare(b)));

/** Each finding once per node it is found on (#129: `lint` groups findings alike). */
const perNode = (findings: readonly Finding[]) =>
  findings.flatMap(({ nodeIds, ...rest }) => nodeIds.map((nodeId) => ({ nodeId, ...rest })));
type Entry = { role: string; name: string; nodeId: string; children?: Entry[] };

/** An image the library does not hold. */
const MISSING = `asset://${"0e".repeat(32)}`;

/** A diagnostic as its reason and value, or as it is when it has none: what a check compares. */
function reasonAndValue(diagnostic: unknown): unknown {
  if (typeof diagnostic !== "object" || diagnostic === null) return diagnostic;
  const { reason, value } = diagnostic as { reason?: unknown; value?: unknown };
  return reason === "unknown-asset" ? [reason, value] : diagnostic;
}

/**
 * The findings each reference screen of #56 gives, as `<rule> <text or layer name> <numbers>`.
 * Each was reviewed against the screen and is real:
 * - `tap-target`: buttons and links of a desktop or compact UI, under the 44 px threshold;
 * - `contrast` with a ratio: WCAG AA failures read from Chrome's pixels (green #16a34a, gray
 *   #9ca3af, #a1a1aa on the pricing backdrop, the sign-in's "or" over its gradient on every
 *   pixel, white on #ef4444…). Text over a gradient that passes on every pixel (white on the
 *   mobile balance card's #1d4ed8 to #0f172a, dark text over the dashboard's light blurred circle)
 *   is decided, not undecided;
 * - `overflow` of a Text: a line cut with an ellipsis, on purpose but cut all the same;
 * - `overflow Plans y`: the Pro card's `scale(1.03)` spills 5 px out of the grid; `overflow Frame x`
 *   (settings, the language row, which has no name): the rotated chevron's corners spill 2 px out
 *   of its row.
 * Findings alike but for their node are one (#129): their nodes are joined with `+`. Not those of
 * contrast, told one by one: over a gradient, where fonts put a text decides whether its ratio is
 * exactly its neighbour's (the two of pricing are one finding with a Mac's fonts).
 */
const SCREEN_FINDINGS: Record<string, string[]> = {
  "dashboard.html": [
    'tap-target "Overview" + "Orders" + "Customers" + "Reports"',
    'tap-target "Export"',
    'contrast "+12.4%" 3.3:1',
    'contrast "+3.1%" 3.3:1',
  ],
  "mobile.html": [
    'tap-target "Send"',
    'tap-target "Request"',
    'overflow "Coffee at the corner place on Main Street" x',
    'contrast "+€2,100.00" 3.8:1',
    'contrast "Cards" 2.5:1',
    'contrast "Stats" 2.5:1',
    'contrast "More" 2.5:1',
    'contrast "3" 3.8:1',
  ],
  "pricing.html": [
    "overflow Plans y",
    'contrast "Prices in USD, billed" 2.3:1',
    'contrast "yearly" 2.3:1',
  ],
  "settings.html": [
    'overflow "Email, push and a weekly summary of everything that happened" x',
    "overflow Frame x",
    'tap-target "Delete"',
    'contrast "Version 2.4.1" 2.4:1',
  ],
  "sign-in.html": [
    'contrast "you@example.com" 3.5:1',
    'tap-target "Forgot it?"',
    'contrast "or" 3.5:1',
    'tap-target "Create an account"',
  ],
};

/**
 * What tells a finding apart, kept to what fonts do not change: sizes that follow text are left
 * out, since the machines that run the smoke test have different fonts.
 */
function detail(rule: string, data: Record<string, unknown>): string {
  if (data.undecided !== undefined) return ` undecided ${String(data.undecided)}`;
  // To a tenth: over a gradient, where the text sits (which fonts move) shifts the hundredths.
  if (rule === "contrast") return ` ${Number(data.ratio).toFixed(1)}:1`;
  if (rule === "overflow") {
    return ` ${Number(data.overflowX) > 0 ? "x" : ""}${Number(data.overflowY) > 0 ? "y" : ""}`;
  }
  return "";
}

/** A 390×50 band of its own, holding `html`. */
const band = (html: string) =>
  `<div style="position: relative; width: 390px; height: 50px">${html}</div>`;

/**
 * A flex row `name` of a 22 px title and a 13 px count. On one baseline, the bottom of the count
 * is a few px above the title's, by how many depends on the font.
 */
const titleRow = (name: string, style: string, item = "", count = "") =>
  `<div data-od-name="${name}" style="display: flex; column-gap: 40px; ${style}">` +
  `<p data-od-name="${name} title" style="margin: 0; font-size: 22px; line-height: 34px; ${item}">Orders</p>` +
  `<p data-od-name="${name} count" style="margin: 0; font-size: 13px; line-height: 18.5px; ${item} ${count}">128 in all</p>` +
  `</div>`;

export async function lintChecks(
  running: RunningApp,
  folder: string,
  screensDir: string,
  photo: string,
): Promise<void> {
  const { server } = running;
  assert(server.running, "the MCP server is off");
  const agent = await connect(server.url, "smoke-checks");
  const { call } = agent;
  /** Creates a page and an artboard, then inserts `html` into it with `expected` diagnostics. */
  const artboard = async (
    name: string,
    width: number,
    height: number,
    html: string,
    expected: unknown[] = [],
  ) => {
    const { pageId } = output<{ pageId: string }>(await call("create_page", { name }));
    const { nodeId } = output<{ nodeId: string }>(
      await call("create_artboard", { pageId, name, width, height }),
    );
    const inserted = output<{ diagnostics: unknown[] }>(
      await call("insert_html", { parent: nodeId, html }),
    );
    assertEqual(inserted.diagnostics.map(reasonAndValue), expected, `diagnostics of ${name}`);
    return nodeId;
  };
  /** The layer name of each node of the open document, by ID. */
  const names = async (): Promise<Record<string, string>> => {
    const doc = await openedDocument(running);
    return Object.fromEntries(Object.keys(doc.nodes).map((id) => [id, nodeNameIn(doc, id)]));
  };

  try {
    const path = join(folder, "checks.opendesign");
    output(await call("create_file", { path }));
    await goTo(running, path);
    assert(await closeOthers(running), "close was refused");

    await check(
      "lint reads the third wave of CSS as Chrome computes it: clamp, stroke, rotate, color-mix (#126)",
      async () => {
        const lines =
          "Four lines of text at least, cut to two by the clamp of its box, the rest left out";
        const board = await artboard(
          "Third wave",
          390,
          844,
          `<p data-od-name="Clamped" style="margin: 0; width: 120px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden">${lines}</p>` +
            `<p data-od-name="Cut" style="margin: 0; width: 120px; height: 40px; line-height: 20px; overflow: hidden">${lines}</p>` +
            `<p data-od-name="Short" style="margin: 0; width: 120px; height: 40px; line-height: 20px; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden">${lines}</p>` +
            `<p data-od-name="Outlined" style="margin: 0; color: transparent; -webkit-text-stroke: 1px #000000">OUTLINE</p>` +
            `<p data-od-name="Turned" style="margin: 0; width: 60px; rotate: 10deg">Turned</p>` +
            `<p data-od-name="Scaled" style="margin: 0; width: 60px; scale: 0.9; translate: 2px 0">Scaled</p>` +
            `<p data-od-name="Mixed" style="margin: 0; color: color-mix(in oklab, #000000 30%, white)">Mixed</p>` +
            `<p data-od-name="Strong" style="margin: 0; color: color-mix(in srgb, #000000 90%, white)">Strong</p>`,
          [],
        );
        const { findings } = output<{ findings: Finding[] }>(
          await call("lint", {
            nodeId: board,
            rules: ["overflow", "contrast", "invisible-text"],
          }),
        );
        const named = await names();
        assertEqual(
          perNode(findings).map(({ rule, severity, nodeId, data }) =>
            [rule, severity, named[nodeId], data.undecided ?? data.ellipsis].join(" ").trim(),
          ),
          [
            "overflow warning Clamped true",
            "overflow error Cut",
            "overflow error Short",
            "contrast info Outlined text-stroke",
            "contrast info Turned transform",
            "contrast error Mixed",
          ],
          "the findings",
        );
      },
    );

    await check(
      "lint finds exactly the problem planted for each rule, and nothing else",
      async () => {
        const board = await artboard(
          "Planted",
          390,
          844,
          `<p data-od-name="Overflow" style="margin: 0; width: 100px; white-space: nowrap; overflow-x: hidden">A line far too long for its box</p>` +
            `<p data-od-name="Faint" style="margin: 0; color: #bbbbbb">Faint text</p>` +
            `<p data-od-name="Ghost" style="margin: 0; color: transparent">OUTLINE</p>` +
            `<p data-od-name="Below" style="position: absolute; left: 0; top: 900px; margin: 0; color: #000000">Below the fold</p>` +
            `<div data-od-name="Outside" style="position: absolute; left: 370px; top: 700px; width: 40px; height: 40px; background-color: #dddddd"></div>` +
            `<div data-od-name="Pair" style="padding-top: 8px">` +
            `<div data-od-name="A" style="margin-left: 20px; width: 100px; height: 20px; background-color: #dddddd"></div>` +
            `<div data-od-name="B" style="margin-left: 21.5px; width: 100px; height: 20px; background-color: #dddddd"></div>` +
            `</div>` +
            `<button data-od-name="Small" style="display: block; width: 80px; height: 32px; background-color: #222222; color: #ffffff">Go</button>` +
            `<img data-od-name="Missing" src="${MISSING}" style="display: block; width: 40px; height: 40px">`,
          // The planted missing image is said at once too (#128).
          [["unknown-asset", MISSING]],
        );
        const listed = output<{ findings: Finding[]; total: number }>(
          await call("lint", { nodeId: board }),
        );
        const { total } = listed;
        // Each planted problem is a finding of its own: none is alike another.
        assertEqual(
          listed.findings.map(({ nodeIds }) => nodeIds.length),
          listed.findings.map(() => 1),
          "one node per finding",
        );
        const findings = perNode(listed.findings);
        const named = await names();
        const found = findings.map(({ rule, nodeId }) => `${rule} ${named[nodeId]}`);
        assertEqual(
          found,
          [
            "overflow Overflow",
            "contrast Faint",
            "invisible-text Ghost",
            "contrast Below",
            "outside-artboard Below",
            "outside-artboard Outside",
            "alignment B",
            "tap-target Small",
            "missing-image Missing",
          ],
          "the findings",
        );
        assertEqual(total, 9, "the total");
        /** The findings of the node named `name`, with that node's ID. */
        const of = (name: string) => {
          const own = findings.filter(({ nodeId }) => named[nodeId] === name);
          return {
            id: own[0]?.nodeId,
            found: own.map(({ rule, severity, data: each }) => ({ rule, severity, data: each })),
          };
        };
        const ghost = of("Ghost");
        assertEqual(
          ghost.found,
          [
            {
              rule: "invisible-text",
              severity: "warning",
              data: { cause: "transparent", on: ghost.id },
            },
          ],
          "Ghost paints nothing",
        );
        const below = of("Below");
        assertEqual(
          below.found[0],
          {
            rule: "contrast",
            severity: "info",
            data: { undecided: "outside-capture", on: below.id },
          },
          "Below's contrast cannot be decided",
        );
        const data = Object.fromEntries(
          findings
            .filter(({ nodeId }) => !["Ghost", "Below"].includes(named[nodeId] ?? ""))
            .map(({ rule, data: each }) => [rule, each]),
        );
        assertEqual(
          data.overflow?.clippedBy,
          findings[0]?.nodeId,
          "the overflow is cut by its box",
        );
        assertEqual(data["outside-artboard"], { right: 20 }, "how far Outside leaves");
        assertEqual(data.alignment?.offset, 1.5, "how far B misses A");
        assertEqual([data["tap-target"]?.width, data["tap-target"]?.height], [80, 32], "Small");
        assertEqual(data.contrast?.background, "#ffffff", "Faint's background");
      },
    );

    await check(
      "lint leaves a baseline-aligned title and count alone, and still reports a real miss (#207)",
      async () => {
        const board = await artboard(
          "Baselines",
          390,
          400,
          titleRow("Items", "align-items: baseline") +
            titleRow("Self", "", "align-self: baseline;") +
            titleRow("First", "align-items: first baseline") +
            titleRow("Last", "align-items: last baseline") +
            titleRow("Ends", "align-items: flex-end", "", "margin-bottom: 2px") +
            // Two labels alike in a row 2 px taller: the `auto` margin takes the second off the
            // baseline of the first, down to the bottom.
            `<div style="display: flex; align-items: baseline; column-gap: 40px; height: 30px">` +
            `<p data-od-name="Label" style="margin: 0; line-height: 28px">Label</p>` +
            `<p data-od-name="Pushed" style="margin: auto 0 0; line-height: 28px">Label</p></div>`,
        );
        const named = await names();
        const idOf = (name: string) =>
          Object.keys(named).find((id) => named[id] === name) as string;
        const rows = ["Items", "Self", "First", "Last"];
        /** How far the bottom of each baseline row's count is above its title's. */
        const misses = async () => {
          const { nodes } = output<{ nodes: { box: { y: number; height: number } }[] }>(
            await call("get_computed_styles", {
              nodeIds: rows.flatMap((name) => [idOf(`${name} title`), idOf(`${name} count`)]),
            }),
          );
          const bottoms = nodes.map(({ box }) => box.y + box.height);
          return rows.map((_, i) => (bottoms[2 * i] as number) - (bottoms[2 * i + 1] as number));
        };
        // Padding under the count brings its bottom to 1.5 px of the title's, its baseline
        // unmoved: a near miss with any font.
        const measured = await misses();
        for (const [i, name] of rows.entries()) {
          const padding = (measured[i] as number) - 1.5;
          assert(padding >= 0, `${name}: the count is ${measured[i]} px above the title's bottom`);
          output(
            // oxlint-disable-next-line no-await-in-loop -- one command after the other
            await call("set_styles", {
              nodeIds: [idOf(`${name} count`)],
              style: `padding-bottom: ${padding}px`,
            }),
          );
        }
        const now = await misses();
        assert(
          now.every((miss) => Math.abs(miss - 1.5) < 0.1),
          `the bottoms nearly miss on each baseline, by ${now.join(", ")} px`,
        );
        const { findings } = output<{ findings: Finding[] }>(
          await call("lint", { nodeId: board, rules: ["alignment"] }),
        );
        assertEqual(
          perNode(findings).map(({ nodeId, data }) => [named[nodeId], data.edge, data.offset]),
          [
            ["Ends count", "bottom", 2],
            ["Pushed", "top", 2],
          ],
          "the alignment findings",
        );
      },
    );

    await check(
      "contrast reads what Chrome paints: filters, hidden backgrounds, overlays, backdrops, boxes",
      async () => {
        const board = await artboard(
          "Paint",
          390,
          400,
          // Black text inverted to white, on white.
          band(
            `<div style="filter: invert(1)"><p data-od-name="Inverted" style="margin: 0; color: #000000">Inverted</p></div>`,
          ) +
            // White text in a black box that is not painted (`visibility: hidden`).
            band(
              `<div style="background-color: #000000; visibility: hidden"><p data-od-name="Unveiled" style="margin: 0; color: #ffffff; visibility: visible">Unveiled</p></div>`,
            ) +
            // A white veil placed before the text in the document, painted over it.
            band(
              `<div style="position: absolute; left: 0; top: 0; width: 390px; height: 50px; background-color: #ffffff"></div>` +
                `<p data-od-name="Covered" style="margin: 0; color: #000000; background-color: #ffffff">Covered</p>`,
            ) +
            // A backdrop blur spreading a black block beside the text under it.
            band(
              `<div style="position: absolute; left: 0; top: 0; width: 180px; height: 50px; background-color: #000000"></div>` +
                `<div style="position: absolute; left: 0; top: 0; width: 390px; height: 50px; backdrop-filter: blur(40px)"></div>` +
                `<p data-od-name="Blurred" style="position: absolute; left: 184px; top: 0; margin: 0; color: #757575">Blurred</p>`,
            ) +
            // White text placed out of its black box, onto white.
            band(
              `<div style="position: absolute; left: 0; top: 0; width: 100px; height: 16px; background-color: #000000">` +
                `<p data-od-name="Strayed" style="position: absolute; left: 0; top: 24px; margin: 0; color: #ffffff">Strayed</p></div>`,
            ) +
            // Black text on a background of `currentColor`: black on black.
            band(
              `<p data-od-name="Filled" style="margin: 0; color: #000000; background-color: currentColor">Filled</p>`,
            ) +
            // White text on an inset black shadow: readable, but the shadow lies between the box
            // and the glyphs.
            band(
              `<p data-od-name="Inset" style="margin: 0; color: #ffffff; box-shadow: inset 0 0 0 24px #000000">Inset</p>`,
            ) +
            // White on black, readable.
            band(
              `<div style="background-color: #000000"><p data-od-name="Readable" style="margin: 0; color: #ffffff">Readable</p></div>`,
            ),
        );
        const { findings } = output<{ findings: Finding[] }>(
          await call("lint", { nodeId: board, rules: ["contrast"] }),
        );
        const named = await names();
        const found = Object.fromEntries(
          perNode(findings).map(({ nodeId, severity, data }) => [
            named[nodeId],
            `${severity}${detail("contrast", data)}`,
          ]),
        );
        const blurred = found.Blurred;
        // By name: findings alike are grouped (#129), so they do not come in document order.
        assertEqual(
          byName({ ...found, Blurred: blurred === undefined ? "none" : "found" }),
          byName({
            Inverted: "error 1.0:1",
            Unveiled: "error 1.0:1",
            Covered: "error 1.0:1",
            Blurred: "found",
            Strayed: "error 1.0:1",
            Filled: "error 1.0:1",
            Inset: "info undecided inset-shadow",
          }),
          "the contrast findings",
        );
        assert(
          blurred === "info undecided varied-background" || blurred?.startsWith("error "),
          `Blurred fails or cannot be decided: ${blurred}`,
        );
      },
    );

    await check(
      "render_breakpoints: an overflow at 390 wide that 1440 does not have; the document unchanged",
      async () => {
        const cell = `<div style="flex: none; width: 200px; height: 40px; background-color: #dddddd"></div>`;
        const board = await artboard(
          "Responsive",
          1440,
          600,
          `<div data-od-name="Row" style="display: flex; column-gap: 8px">${cell}${cell}${cell}</div>`,
        );
        const before = JSON.stringify(await openedDocument(running));
        const result = await call("render_breakpoints", { artboardId: board, widths: [390, 1440] });
        const { breakpoints } = output<{
          breakpoints: { width: number; height: number; findings: Finding[] }[];
        }>(result);
        const named = await names();
        const overflows = breakpoints.map(({ findings }) =>
          perNode(findings)
            .filter(({ rule }) => rule === "overflow")
            .map(({ nodeId }) => named[nodeId]),
        );
        assertEqual(overflows, [["Row"], []], "overflows at 390 and 1440");
        assertEqual(
          breakpoints.map(({ width, height }) => [width, height]),
          [
            [390, 600],
            [1440, 600],
          ],
          "the widths and heights",
        );
        const images = (result.content as { type: string; data?: string }[]).filter(
          (block) => block.type === "image",
        );
        const sizes = images.map(({ data }) => {
          const png = Buffer.from(data ?? "", "base64");
          return [png.readUInt32BE(16), png.readUInt32BE(20)];
        });
        assertEqual(
          sizes,
          [
            [390, 600],
            [1440, 600],
          ],
          "the screenshots' sizes",
        );
        assertEqual(JSON.stringify(await openedDocument(running)), before, "the document");
      },
    );

    await check(
      "get_accessibility_tree: a heading, a button and a list with their names, tied to their nodes; no hidden node",
      async () => {
        const { src } = output<{ src: string }>(await call("add_image", { source: photo }));
        const board = await artboard(
          "Accessible",
          390,
          844,
          `<h1 data-od-name="Heading">Welcome</h1>` +
            `<button data-od-name="Button">Buy now</button>` +
            `<ul data-od-name="List"><li data-od-name="One">One</li><li data-od-name="Two">Two</li></ul>` +
            `<img data-od-name="Photo" src="${src}" style="width: 64px; height: 48px">` +
            `<p data-od-name="Hidden" data-od-hidden="true">Secret</p>`,
        );
        const { tree } = output<{ tree: Entry }>(
          await call("get_accessibility_tree", { nodeId: board }),
        );
        const named = await names();
        const describe = (entry: Entry): unknown => [
          entry.role,
          entry.name,
          named[entry.nodeId],
          ...(entry.children === undefined ? [] : [entry.children.map(describe)]),
        ];
        assertEqual(
          describe(tree),
          [
            // A plain `div`: Chrome keeps a new artboard's (a flex column, #122) as `generic`.
            "generic",
            "",
            "Accessible",
            [
              ["heading", "Welcome", "Heading"],
              ["button", "Buy now", "Button"],
              [
                "list",
                "",
                "List",
                [
                  ["listitem", "", "One", [["StaticText", "One", "One"]]],
                  ["listitem", "", "Two", [["StaticText", "Two", "Two"]]],
                ],
              ],
            ],
          ],
          "the tree: the image is decorative (empty alt), the hidden node absent",
        );
        const hidden = Object.keys(named).find((id) => named[id] === "Hidden");
        const refused = await call("get_accessibility_tree", { nodeId: hidden ?? "" });
        assertEqual(
          (refused.structuredContent as { error?: { reason: string } }).error?.reason,
          "not-rendered",
          "a hidden node",
        );
      },
    );

    await check("lint on the reference screens finds only what was reviewed as real", async () => {
      const files = readdirSync(screensDir)
        .filter((file) => file.endsWith(".html"))
        .toSorted();
      assertEqual(files, Object.keys(SCREEN_FINDINGS).toSorted(), "the screens");
      const found: Record<string, string[]> = {};
      for (const file of files) {
        const html = readFileSync(join(screensDir, file), "utf8");
        // oxlint-disable-next-line no-await-in-loop -- one screen after the other
        const board = await artboard(file, 1240, 1100, html);
        // oxlint-disable-next-line no-await-in-loop -- one screen after the other
        const { findings } = output<{ findings: Finding[] }>(await call("lint", { nodeId: board }));
        // oxlint-disable-next-line no-await-in-loop -- one screen after the other
        const doc = await openedDocument(running);
        found[file] = findings.flatMap(({ rule, nodeIds, data }) => {
          const labels = nodeIds.map((nodeId) => {
            const node = doc.nodes[nodeId];
            return node?.type === "Text" ? JSON.stringify(node.text) : nodeNameIn(doc, nodeId);
          });
          // Findings alike but for their node are one (#129): its nodes joined.
          const told = rule === "contrast" ? labels : [labels.join(" + ")];
          return told.map((label) => `${rule} ${label}${detail(rule, data)}`);
        });
      }
      assertEqual(found, SCREEN_FINDINGS, "the findings on the reference screens");
    });
  } finally {
    await agent.close();
  }
}
