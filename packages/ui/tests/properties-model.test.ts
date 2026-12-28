import { describe, expect, test } from "bun:test";
import {
  createDocument,
  GRADIENT_TYPES,
  type GradientType,
  layoutContext,
  MVP_PROPERTIES,
  type NodeTag,
  parseGradient,
  parseColor,
  serializeGradient,
  type Styles,
  type Tokens,
  tokensInMode,
  validateDeclaration,
} from "@opendesign/core";
import { CSS_EXAMPLES, seededRandom } from "@opendesign/core/testing";
import {
  addStop,
  alignmentCell,
  alignmentValues,
  fittingTokens,
  gapFields,
  gradientAngle,
  literalOf,
  locate,
  mostUsedColors,
  NEW_GRADIENT,
  PADDING,
  quadFields,
  quadFits,
  quadFromFields,
  quadTargets,
  quadMode,
  rawProperties,
  readContainer,
  readField,
  readNumeric,
  readPart,
  readSection,
  readSizing,
  removeStop,
  reshapeGradient,
  retypeGradient,
  scrubPart,
  scrubValue,
  SECTION_PROPERTIES,
  SECTIONS,
  type SelectedNode,
  sharedContainer,
  shownProperties,
  shownSections,
  TRACKS,
  unsetText,
  unsetValue,
  writeSection,
} from "../src/properties-model.ts";

const TOKENS: Tokens = {
  modes: ["default"],
  items: {
    "--brand": { type: "color", values: { default: "#3366ff" } },
    "--space": { type: "dimension", values: { default: "8px" } },
    "--half": { type: "dimension", values: { default: "50%" } },
    "--shadow": { type: "shadow", values: { default: "0 1px 2px red" } },
    "--sunset": { type: "gradient", values: { default: "linear-gradient(red,blue)" } },
  },
};

/** The canonical accepted values of `property`, from `core`'s examples. */
function examples(property: string): string[] {
  return (CSS_EXAMPLES[property]?.accepted ?? []).map(([, canonical]) => canonical);
}

function node(
  styles: Styles,
  type: SelectedNode["type"] = "Frame",
  tag: NodeTag = type === "Image" ? "img" : type === "Svg" ? "svg" : "div",
  parent: Styles | null = {},
): SelectedNode {
  return {
    id: "n",
    type,
    tag,
    styles,
    context: layoutContext({ tag, styles }, parent, TOKENS),
  };
}

const gradientOf = (value: string) => parseGradient(value)!;
const angleOf = (value: string) => gradientAngle(gradientOf(value));
const retyped = (value: string, type: GradientType) =>
  serializeGradient(retypeGradient(gradientOf(value), type));
/** A radial gradient of `size`, in `shape`. */
const reshaped = (size: string, shape: string | null) =>
  serializeGradient(reshapeGradient(gradientOf(`radial-gradient(${size},red,blue)`), shape));
/** A linear gradient of `stops`, with one more. */
const withStop = (stops: string) => {
  const gradient = gradientOf(`linear-gradient(${stops})`);
  return serializeGradient({ ...gradient, stops: addStop(gradient.stops) });
};
/** Where item `index` of the list `shown` is in `latest`, a letter per item. */
const found = (shown: string, index: number, latest: string) =>
  locate(shown.split(""), latest.split(""), index);
const readImage = (value: string) =>
  readSection("appearance", { "background-image": value }).gradient;
/** A grid line, then a part of a value, `delta` pixels into a scrub. */
const lineAt = (start: string | null, delta: number, big = false) =>
  scrubValue("grid-column-start", readNumeric(start), delta, big);
const partAt = (value: string, unit: string, delta: number, min?: number) =>
  scrubPart(readPart(value, unit)!, delta, false, min);

describe("section state", () => {
  test("500 random styles per section: state from styles, then styles from state, gives the same styles", () => {
    const rng = seededRandom(61);
    const pick = <T>(items: readonly T[]) => items[Math.floor(rng() * items.length)] as T;
    let structured = 0;
    for (const section of SECTIONS) {
      const properties = SECTION_PROPERTIES[section];
      for (let i = 0; i < 500; i++) {
        const styles: Styles = {};
        for (const property of properties) {
          const roll = rng();
          if (roll < 0.4) continue;
          const fitting = fittingTokens(property, TOKENS);
          if (roll < 0.5 && fitting.length > 0) styles[property] = `var(${pick(fitting)})`;
          else {
            const values = examples(property);
            if (values.length > 0) styles[property] = pick(values);
          }
        }
        // Properties of other sections are not the section's: they stay out of what it writes.
        styles["margin-top"] = "4px";
        const own = Object.fromEntries(
          Object.entries(styles).filter(([property]) => properties.includes(property)),
        );
        const state = readSection(section, styles);
        if (
          [state.shadows, state.gradient, state.transform].some((one) => one?.kind === "list") ||
          [...Object.values(state.filters), ...Object.values(state.tracks)].some(
            (one) => one.kind === "list",
          )
        ) {
          structured++;
        }
        expect(writeSection(section, state)).toEqual(own);
      }
    }
    expect(structured).toBeGreaterThan(1000);
  });

  test("every example of a list property reads as a list", () => {
    for (const value of examples("box-shadow")) {
      expect(readSection("appearance", { "box-shadow": value }).shadows?.kind).toBe("list");
    }
    for (const property of ["filter", "backdrop-filter"]) {
      for (const value of examples(property)) {
        expect(readSection("effects", { [property]: value }).filters[property]?.kind).toBe("list");
      }
    }
    for (const value of examples("transform")) {
      expect(readSection("transform", { transform: value }).transform?.kind).toBe("list");
    }
    for (const property of TRACKS) {
      for (const value of examples(property)) {
        expect(readSection("layout", { [property]: value }).tracks[property]?.kind).toBe("list");
      }
    }
    expect(readSection("appearance", { "box-shadow": "var(--shadow)" }).shadows).toEqual({
      kind: "raw",
      value: "var(--shadow)",
    });
  });

  test("a background image is the one gradient it is; an image or several layers are text", () => {
    expect(readImage("none")).toEqual({ kind: "list", items: [] });
    for (const value of examples("background-image")) {
      const one = /^[a-z]+-gradient\(/.test(value) || value === "none";
      expect([value, readImage(value)?.kind]).toEqual([value, one ? "list" : "raw"]);
    }
    for (const value of [
      "var(--sunset)",
      "linear-gradient(var(--brand),red)",
      "linear-gradient(red,blue),linear-gradient(red,blue)",
    ]) {
      expect(readImage(value)).toEqual({ kind: "raw", value });
    }
  });

  test("a value with a token as only part of it is text: no token, no list, no color (#160)", () => {
    for (const [property, value] of [
      ["width", "calc(var(--space)*2)"],
      ["background-color", "rgb(0 0 0/var(--space))"],
    ] as const) {
      const field = readField([{ [property]: value }], property, TOKENS);
      expect(field).toEqual({ kind: "value", value, token: null, resolved: null });
      expect(parseColor(literalOf(field) as string)).toBeNull();
    }
    const shadow = "0 1px 2px var(--brand)";
    expect(readSection("appearance", { "box-shadow": shadow }).shadows).toEqual({
      kind: "raw",
      value: shadow,
    });
    expect(readSection("effects", { filter: "blur(var(--space))" }).filters.filter).toEqual({
      kind: "raw",
      value: "blur(var(--space))",
    });
    expect(mostUsedColors([{ styles: { color: "rgb(0 0 0/var(--space))" } }], 8)).toEqual([]);
  });

  test("an item is found again in a list that changed, or is not guessed", () => {
    // One length: item for item. Items added or taken away on one side of it: it is followed.
    expect([found("abc", 1, "axc"), found("abc", 1, "bc"), found("abc", 1, "ab")]).toEqual([
      1, 0, 1,
    ]);
    expect([found("abc", 1, "xabc"), found("abc", 1, "abcx"), found("aa", 0, "aaa")]).toEqual([
      2, 1, 0,
    ]);
    // Changed itself, with more after it.
    expect(found("abc", 1, "axcd")).toBe(1);
    // Gone, or changed on both sides.
    expect([found("abc", 1, "ac"), found("abc", 0, "bc"), found("abcd", 1, "xbx")]).toEqual([
      null,
      null,
      null,
    ]);
    expect([found("ab", 1, "a"), found("ab", 2, "ab")]).toEqual([null, null]);
  });

  test("a padding or a radius shows in the simplest mode that loses nothing", () => {
    expect(quadMode(["8px", "8px", "8px", "8px"])).toBe("one");
    expect(quadMode(["8px", "4px", "8px", "4px"])).toBe("two");
    expect(quadMode(["8px", "4px", "8px", null])).toBe("four");
    // Unset everywhere is one value, unset.
    expect(quadMode([null, null, null, null])).toBe("one");
    expect(quadMode([null, "4px", null, "4px"])).toBe("two");
    expect(quadFields(["8px", "4px", "8px", "4px"], "two")).toEqual(["8px", "4px"]);
    expect(quadFromFields(["8px", "4px"], "two")).toEqual(["8px", "4px", "8px", "4px"]);
    expect(quadFromFields(["1px"], "one")).toEqual(["1px", "1px", "1px", "1px"]);
    expect(quadFromFields([null], "one")).toEqual([null, null, null, null]);
    for (const quad of [
      ["1px", "1px", "1px", "1px"],
      ["1px", "2px", "1px", "2px"],
      ["1px", null, "3px", "4px"],
      [null, null, null, null],
      [null, "2px", null, "2px"],
    ] as const) {
      const mode = quadMode(quad);
      expect(quadFromFields(quadFields(quad, mode), mode)).toEqual([...quad]);
    }
  });

  test("a quad's field writes only the values it stands for", () => {
    expect(quadTargets(PADDING, "one", 0)).toEqual([...PADDING]);
    expect(quadTargets(PADDING, "two", 0)).toEqual(["padding-top", "padding-bottom"]);
    expect(quadTargets(PADDING, "two", 1)).toEqual(["padding-right", "padding-left"]);
    expect(quadTargets(PADDING, "four", 2)).toEqual(["padding-bottom"]);
  });
});

describe("fields", () => {
  test("unset, the same value on every node, mixed, or a token with its resolved value", () => {
    expect(readField([{}, {}], "width", TOKENS)).toEqual({ kind: "unset" });
    expect(readField([{ width: "1px" }, { width: "1px" }], "width", TOKENS)).toEqual({
      kind: "value",
      value: "1px",
      token: null,
      resolved: null,
    });
    expect(readField([{ width: "1px" }, {}], "width", TOKENS)).toEqual({ kind: "mixed" });
    expect(readField([{ color: "var(--brand)" }], "color", TOKENS)).toEqual({
      kind: "value",
      value: "var(--brand)",
      token: "--brand",
      resolved: "#3366ff",
    });
    expect(readField([{ color: "var(--gone)" }], "color", TOKENS)).toMatchObject({
      token: "--gone",
      resolved: null,
    });
  });

  test("the tokens a property may use are those its grammar accepts", () => {
    expect(fittingTokens("color", TOKENS)).toEqual(["--brand"]);
    expect(fittingTokens("width", TOKENS)).toEqual(["--half", "--space"]);
    // A border width takes no percentage.
    expect(fittingTokens("border-top-width", TOKENS)).toEqual(["--space"]);
    expect(fittingTokens("box-shadow", TOKENS)).toEqual(["--shadow"]);
  });

  test("the fitting tokens are computed once per property and token collection", () => {
    expect(fittingTokens("width", TOKENS)).toBe(fittingTokens("width", TOKENS));
    const copy = { ...TOKENS, items: { ...TOKENS.items } };
    expect(fittingTokens("width", copy)).not.toBe(fittingTokens("width", TOKENS));
    expect(fittingTokens("width", copy)).toEqual(fittingTokens("width", TOKENS));
  });

  test("the tokens in another mode share the collection's fitting tokens: only the order differs", () => {
    const themed: Tokens = {
      modes: ["light", "dark"],
      items: Object.fromEntries(
        Object.entries(TOKENS.items).map(([name, token]) => [
          name,
          {
            type: token.type,
            values: { light: token.values.default!, dark: token.values.default! },
          },
        ]),
      ),
    };
    // The panel takes the tokens in the canvas mode on every render: a new object each time.
    expect(fittingTokens("width", tokensInMode(themed, "dark"))).toBe(
      fittingTokens("width", tokensInMode(themed, "dark")),
    );
  });
});

describe("sections", () => {
  test("each applies only where it makes sense", () => {
    expect(shownSections([])).toEqual([]);
    expect(shownSections([node({})])).toEqual([
      "node",
      "layout",
      "size",
      "appearance",
      "transform",
      "effects",
    ]);
    // What a type is selected for comes right after the node.
    expect(shownSections([node({}, "Text", "p")])).toEqual([
      "node",
      "typography",
      "size",
      "appearance",
      "transform",
      "effects",
    ]);
    expect(shownSections([node({}, "Image")])).toEqual([
      "node",
      "image",
      "size",
      "appearance",
      "transform",
      "effects",
    ]);
    // Nodes of several types: the order of a frame.
    expect(shownSections([node({}, "Text", "p"), node({})])).toEqual([
      "node",
      "layout",
      "size",
      "appearance",
      "typography",
      "transform",
      "effects",
    ]);
    expect(shownSections([node({ "font-size": "12px" })])).toContain("typography");
    expect(shownSections([node({}, "Image"), node({})])).not.toContain("image");
    // An item of a grid, whatever it is, has a place in it.
    const item = node({}, "Text", "p", { display: "grid" });
    expect(shownSections([item])).toContain("layout");
    expect(shownSections([node({}, "Text", "p", { display: "flex" })])).not.toContain("layout");
  });

  test("what no shown section claims is a raw declaration", () => {
    const styles = {
      "margin-top": "4px",
      "object-fit": "cover",
      "font-size": "12px",
      width: "1px",
    };
    expect(rawProperties([node(styles, "Svg")])).toEqual(["margin-top", "object-fit"]);
    expect(rawProperties([node(styles, "Image")])).toEqual(["margin-top"]);
  });

  test("every supported property a node sets shows somewhere, on every type of node (acceptance)", () => {
    const types = [
      ["Frame", "div"],
      ["Text", "p"],
      ["Image", "img"],
      ["Svg", "svg"],
    ] as const;
    const missing: string[] = [];
    for (const property of MVP_PROPERTIES) {
      const [value] = examples(property);
      expect(value).toBeDefined();
      expect(validateDeclaration(property, value!).ok).toBe(true);
      for (const [type, tag] of types) {
        const shown = shownProperties([node({ [property]: value! }, type, tag)]);
        if (!shown.has(property)) missing.push(`${type} ${property}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

const container = (styles: Styles) => readContainer(styles, TOKENS)!;

const gaps = (...styles: Styles[]) =>
  gapFields(
    styles.map((one) => node(one)),
    TOKENS,
  ).map(({ properties, axis }) => `${properties.join("+")}:${axis}`);

const pad = (value: string): Styles =>
  Object.fromEntries(PADDING.map((property, i) => [property, value.split(" ")[i]!]));

const fits = (mode: "one" | "two" | "four", ...values: string[]) =>
  quadFits(values.map(pad), PADDING, mode);

describe("layout", () => {
  const PLACES = [0, 1, 2] as const;
  test("a cell of the alignment grid round-trips, in every direction a container can have", () => {
    const containers = ["row", "column", "row-reverse", "column-reverse"].flatMap((direction) =>
      ["nowrap", "wrap", "wrap-reverse"].map((wrap) =>
        container({ display: "flex", "flex-direction": direction, "flex-wrap": wrap }),
      ),
    );
    for (const one of [...containers, container({ display: "grid" })]) {
      for (const x of PLACES) {
        for (const y of PLACES) {
          const values = alignmentValues(one, x, y);
          expect(alignmentCell(one, values["justify-content"], values["align-items"])).toEqual({
            x,
            y,
          });
        }
      }
    }
  });

  test("what the grid of cells shows for values it does not write", () => {
    const row = container({ display: "flex" });
    expect(alignmentCell(row, "normal", "normal")).toEqual({ x: 0, y: "all" });
    expect(alignmentCell(row, "space-between", "flex-end")).toEqual({ x: "all", y: 2 });
    // No stretching along the main axis: CSS packs the children at its start.
    expect(alignmentCell(row, "stretch", "stretch")).toEqual({ x: 0, y: "all" });
    expect(alignmentCell(row, "center", "baseline")).toEqual({ x: 1, y: null });
    const reversed = container({ display: "flex", "flex-direction": "row-reverse" });
    expect(alignmentCell(reversed, "normal", "center")).toEqual({ x: 2, y: 1 });
    expect(alignmentCell(reversed, "flex-start", "center")).toEqual({ x: 2, y: 1 });
    expect(alignmentCell(reversed, "left", "center")).toEqual({ x: 0, y: 1 });
    // Left and right say nothing of a column's main axis: CSS packs the children at its start.
    for (const direction of ["column", "column-reverse"]) {
      const column = container({ display: "flex", "flex-direction": direction });
      expect(alignmentCell(column, "left", "center")).toEqual({ x: 1, y: 0 });
      expect(alignmentCell(column, "right", "center")).toEqual({ x: 1, y: 0 });
    }
    expect(alignmentCell(container({ display: "grid" }), "normal", "end")).toEqual({
      x: "all",
      y: 2,
    });
  });

  test("the container of a selection: shared only by nodes laid out the same way", () => {
    const row = node({ display: "flex" });
    expect(sharedContainer([row, node({ display: "inline-flex" })], TOKENS)).toEqual({
      kind: "flex",
      axis: "x",
      reversed: false,
      wraps: false,
      wrapReversed: false,
    });
    expect(
      sharedContainer([row, node({ display: "flex", "flex-direction": "column" })], TOKENS),
    ).toBeNull();
    expect(sharedContainer([row, node({})], TOKENS)).toBeNull();
    expect(sharedContainer([], TOKENS)).toBeNull();
  });

  test("the gap fields: the main axis alone on one line, both where both count or differ", () => {
    const both = ["column-gap:x", "row-gap:y"];
    expect(gaps({})).toEqual([]);
    expect(gaps({ "row-gap": "4px" })).toEqual(both);
    // The one field writes both, as a `gap` shorthand does: the gap stays when the direction turns.
    expect(gaps({ display: "flex" })).toEqual(["column-gap+row-gap:null"]);
    expect(gaps({ display: "flex", "column-gap": "4px" })).toEqual(["column-gap+row-gap:null"]);
    expect(gaps({ display: "flex", "flex-direction": "column" })).toEqual([
      "row-gap+column-gap:null",
    ]);
    expect(gaps({ display: "flex", "row-gap": "4px", "column-gap": "4px" })).toEqual([
      "column-gap+row-gap:null",
    ]);
    expect(gaps({ display: "flex", "row-gap": "4px", "column-gap": "8px" })).toEqual(both);
    expect(gaps({ display: "flex", "flex-wrap": "wrap" })).toEqual(both);
    expect(gaps({ display: "grid" })).toEqual(both);
    expect(gaps({ display: "flex" }, { display: "flex", "flex-direction": "column" })).toEqual(
      both,
    );
    expect(gaps({ display: "flex" }, {})).toEqual(both);
  });

  test("a simple padding or radius shows only where it hides no node's difference", () => {
    expect(fits("two", "1px 2px 1px 2px", "3px 3px 3px 3px")).toBe(true);
    expect(fits("two", "1px 2px 1px 2px", "1px 2px 1px 3px")).toBe(false);
    expect(fits("one", "1px 1px 1px 1px", "2px 2px 2px 2px")).toBe(true);
    expect(fits("one", "1px 2px 1px 2px")).toBe(false);
    expect(fits("four", "1px 2px 3px 4px")).toBe(true);
  });
});

describe("what applies when a property is unset", () => {
  test("the canvas's value, CSS's own off the canvas, nothing for what may be inherited", () => {
    expect(unsetValue("font-weight", () => "700")).toBe("700");
    expect(unsetValue("font-weight", () => null)).toBe("");
    expect(unsetValue("opacity", () => null)).toBe("1");
    expect(unsetValue("text-align", () => "start")).toBe("left");
    // Chrome gives these as laid out: the style is `auto`.
    expect(unsetValue("width", () => "312.5px")).toBe("auto");
    expect(unsetValue("top", () => "0px")).toBe("auto");
  });

  test("shown as a person reads it", () => {
    expect(unsetText("opacity", "1")).toBe("100%");
    expect(unsetText("opacity", "0.5")).toBe("50%");
    expect(unsetText("color", "rgb(255, 0, 0)")).toBe("#ff0000");
    expect(unsetText("background-color", "rgba(0, 0, 0, 0)")).toBe("none");
    expect(unsetText("padding-top", "0px")).toBe("0");
    expect(unsetText("column-gap", "normal")).toBe("0");
    expect(unsetText("line-height", "normal")).toBe("normal");
  });
});

describe("sizing", () => {
  test("reads each axis's mode and the modes every node offers", () => {
    const flex = { display: "flex" };
    const fill = node({ "flex-grow": "1", "flex-basis": "0" }, "Frame", "div", flex);
    const fixed = node({ width: "10px" }, "Frame", "div", flex);
    expect(readSizing([fill], "x", TOKENS)).toEqual({
      mode: "fill",
      modes: ["fixed", "fill", "hug"],
    });
    expect(readSizing([fill, fixed], "x", TOKENS).mode).toBe("mixed");
    const artboard = node({ width: "100px" }, "Frame", "div", null);
    expect(readSizing([artboard, fixed], "x", TOKENS).modes).toEqual(["fixed", "hug"]);
    const inline = node({}, "Frame", "span");
    expect(readSizing([inline], "x", TOKENS)).toEqual({ mode: null, modes: [] });
  });
});

describe("scrubbing", () => {
  test("steps in the value's unit, stops at 0 where CSS does, Shift ×10", () => {
    expect(readNumeric("12px")).toEqual({ value: 12, unit: "px" });
    expect(readNumeric("calc(1px + 2px)")).toBeNull();
    expect(readNumeric(".5")).toEqual({ value: 0.5, unit: "" });
    expect(scrubValue("width", { value: 12, unit: "px" }, 3, false)).toBe("15px");
    expect(scrubValue("width", { value: 12, unit: "px" }, 3, true)).toBe("42px");
    expect(scrubValue("padding-top", { value: 2, unit: "px" }, -10, false)).toBe("0px");
    expect(scrubValue("top", { value: 2, unit: "px" }, -10, false)).toBe("-8px");
    expect(scrubValue("width", null, 5, false)).toBe("5px");
    expect(scrubValue("opacity", { value: 0.5, unit: "" }, 10, false)).toBe("0.6");
    expect(scrubValue("opacity", { value: 0.5, unit: "" }, 100, false)).toBe("1");
    // Unset, the opacity is 1: a scrub starts there.
    expect(scrubValue("opacity", null, -3, false)).toBe("0.97");
    // A percentage opacity steps by 1% and stops at 100%.
    expect(scrubValue("opacity", { value: 50, unit: "%" }, 10, false)).toBe("60%");
    expect(scrubValue("opacity", { value: 50, unit: "%" }, 100, false)).toBe("100%");
    // A unitless 0 of a length scrubs in pixels; a unitless line height stays unitless.
    expect(scrubValue("width", { value: 0, unit: "" }, 5, false)).toBe("5px");
    expect(scrubValue("top", { value: 0, unit: "" }, -2, false)).toBe("-2px");
    expect(scrubValue("line-height", { value: 1.5, unit: "" }, 2, false)).toBe("1.6");
    expect(scrubValue("font-size", { value: 1, unit: "rem" }, 2, false)).toBe("1.1rem");
    expect(scrubValue("width", { value: 50, unit: "%" }, -60, false)).toBe("0%");
  });

  test("a grid line is a whole number that never crosses 0, ten pixels each", () => {
    expect([lineAt("2", 4), lineAt("2", 10), lineAt("2", 10, true)]).toEqual(["2", "3", "12"]);
    expect([lineAt("2", -300), lineAt("-2", 300), lineAt("-2", -10)]).toEqual(["1", "-1", "-3"]);
    // Unset, it counts from the first line.
    expect([lineAt(null, 0), lineAt(null, 20)]).toEqual(["1", "3"]);
    // An end at the first line would add a track before the grid.
    for (const end of ["grid-column-end", "grid-row-end"]) {
      expect(scrubValue(end, null, 1, false)).toBe("2");
      expect(scrubValue(end, { value: 2, unit: "" }, -20, false)).toBe("1");
    }
    expect(scrubValue("grid-auto-rows", { value: 4, unit: "px" }, -10, false)).toBe("0px");
  });

  test("a part of a value scrubs in its own unit, a bare 0 in the one it takes", () => {
    expect(partAt("45deg", "deg", -50)).toBe("-5deg");
    expect(partAt("0", "deg", 5)).toBe("5deg");
    expect(partAt("0.25turn", "deg", 5)).toBe("0.3turn");
    expect(partAt("1rad", "deg", 2)).toBe("1.1rad");
    expect(partAt("1.1", "", 2)).toBe("1.2");
    expect(partAt("1fr", "px", 2)).toBe("1.1fr");
    expect(partAt("10px", "px", -20, 0)).toBe("0px");
    for (const value of [null, "10px,20px", "minmax(0,1fr)", "10% 30%", "auto"]) {
      expect(readPart(value, "px")).toBeNull();
    }
  });
});

describe("gradients", () => {
  const all = examples("background-image").filter((value) => parseGradient(value) !== null);

  test("another type keeps every color, and gives a gradient `core` accepts", () => {
    expect(all.length).toBeGreaterThan(5);
    for (const value of [...all, serializeGradient(NEW_GRADIENT)]) {
      const gradient = gradientOf(value);
      for (const type of GRADIENT_TYPES) {
        const next = retypeGradient(gradient, type);
        const colors = (one: typeof next) => one.stops.flatMap(({ color }) => color ?? []);
        expect(colors(next)).toEqual(colors(gradient));
        const written = serializeGradient(next);
        expect(validateDeclaration("background-image", written)).toEqual({
          ok: true,
          value: written,
        });
      }
      expect(retypeGradient(gradient, gradient.type)).toBe(gradient);
    }
  });

  test("another type keeps what it has a place for", () => {
    expect(retyped("linear-gradient(45deg,red 10px,20%,blue 50% 60%)", "conic")).toBe(
      "conic-gradient(from 45deg,red,20%,blue 50% 60%)",
    );
    expect(retyped("linear-gradient(to right,red,10px,blue)", "conic")).toBe(
      "conic-gradient(red,blue)",
    );
    expect(retyped("conic-gradient(from 45deg at left,red 0deg 90deg,blue .5turn)", "linear")).toBe(
      "linear-gradient(45deg,red 0% 25%,blue 50%)",
    );
    expect(retyped("conic-gradient(at left,red,blue)", "radial")).toBe(
      "radial-gradient(at left,red,blue)",
    );
    // Of two positions, the one that stands there is kept.
    expect(retyped("linear-gradient(red 25% 80px,blue)", "conic")).toBe(
      "conic-gradient(red 25%,blue)",
    );
    expect(retyped("linear-gradient(red calc(1px + 10% - 2px),blue)", "conic")).toBe(
      "conic-gradient(red,blue)",
    );
    // Lengths, and what is computed, stand in both.
    const line = "red 10px,blue calc(50% + min(1px,2px))";
    expect(retyped(`linear-gradient(${line})`, "radial")).toBe(`radial-gradient(${line})`);
    expect(retyped(`linear-gradient(${line})`, "conic")).toBe("conic-gradient(red,blue)");
  });

  test("a shape drops a size it does not take", () => {
    expect(reshaped("20px 30%", "circle")).toBe("radial-gradient(circle,red,blue)");
    expect(reshaped("20px 30%", "ellipse")).toBe("radial-gradient(ellipse 20px 30%,red,blue)");
    expect(reshaped("20px", "circle")).toBe("radial-gradient(circle 20px,red,blue)");
    expect(reshaped("20px", "ellipse")).toBe("radial-gradient(ellipse,red,blue)");
    expect(reshaped("closest-side", "circle")).toBe(
      "radial-gradient(circle closest-side,red,blue)",
    );
    expect(reshaped("circle 20px", null)).toBe("radial-gradient(20px,red,blue)");
    // A computed size counts as the one or the two it is.
    const radius = "calc(10px + 2px)";
    expect(reshaped(radius, "circle")).toBe(`radial-gradient(circle ${radius},red,blue)`);
    expect(reshaped(radius, "ellipse")).toBe("radial-gradient(ellipse,red,blue)");
    expect(reshaped(`${radius} 30%`, "ellipse")).toBe(
      `radial-gradient(ellipse ${radius} 30%,red,blue)`,
    );
    expect(reshaped(`${radius} 30%`, "circle")).toBe("radial-gradient(circle,red,blue)");
  });

  test("a stop added stands between the last two, halfway in place and in color", () => {
    expect(withStop("#ffffff 0%,#000000 100%")).toBe(
      "linear-gradient(#ffffff 0%,#808080 50%,#000000 100%)",
    );
    expect(withStop("red,blue")).toBe("linear-gradient(red,#800080 50%,blue)");
    expect(withStop("red 10px 20px,blue 40px 80px")).toBe(
      "linear-gradient(red 10px 20px,#800080 30px,blue 40px 80px)",
    );
    // After a midpoint, which stays between the same two.
    expect(withStop("red,20%,blue")).toBe("linear-gradient(red,20%,#800080 60%,blue)");
    // Nothing to halve: evenly spread, and the last color.
    expect(withStop("red 10px,blue 100%")).toBe("linear-gradient(red 10px,#800080,blue 100%)");
    expect(withStop("red,currentcolor")).toBe("linear-gradient(red,currentcolor 50%,currentcolor)");
    expect(withStop("red")).toBe("linear-gradient(red,red)");
  });

  test("a stop removed takes the midpoint that stood by it", () => {
    const { stops } = gradientOf("linear-gradient(red,10%,blue,20%,green)");
    const without = (index: number) =>
      serializeGradient({ ...NEW_GRADIENT, angle: null, stops: removeStop(stops, index) });
    expect([0, 1, 2, 4].map(without)).toEqual([
      "linear-gradient(blue,20%,green)",
      "linear-gradient(red,blue,20%,green)",
      "linear-gradient(red,10%,green)",
      "linear-gradient(red,10%,blue)",
    ]);
  });

  test("the angle a scrub starts from: a side's, CSS's own when unsaid, none for a corner", () => {
    expect(angleOf("linear-gradient(to right,red,blue)")).toEqual({ value: 90, unit: "deg" });
    expect(angleOf("linear-gradient(red,blue)")).toEqual({ value: 180, unit: "deg" });
    expect(angleOf("linear-gradient(0,red,blue)")).toEqual({ value: 0, unit: "deg" });
    expect(angleOf("conic-gradient(red,blue)")).toEqual({ value: 0, unit: "deg" });
    expect(angleOf("conic-gradient(from .5turn,red,blue)")).toEqual({ value: 0.5, unit: "turn" });
    expect(angleOf("linear-gradient(to top right,red,blue)")).toBeNull();
    expect(angleOf("linear-gradient(calc(10deg*2),red,blue)")).toBeNull();
  });
});

describe("colors", () => {
  test("the most used colors, counted once per node, tokens and currentcolor left out", () => {
    const doc = createDocument();
    const nodes: { styles: Styles }[] = [
      { styles: { color: "red", "background-color": "red" } },
      { styles: { color: "blue", "border-top-color": "red" } },
      { styles: { color: "var(--brand)", "background-color": "blue" } },
      { styles: { color: "currentcolor", width: "red" } },
    ];
    expect(doc.tokens.items).toEqual({});
    expect(mostUsedColors(nodes, 8)).toEqual(["blue", "red"]);
    expect(mostUsedColors(nodes, 1)).toEqual(["blue"]);
  });
});
