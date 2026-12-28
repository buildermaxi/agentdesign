import { describe, expect, test } from "bun:test";
import {
  type Gradient,
  GRADIENT_TYPES,
  parseFilters,
  parseGradient,
  parseShadows,
  parseTracks,
  parseTransforms,
  serializeFilters,
  serializeGradient,
  serializeShadows,
  serializeTracks,
  serializeTransforms,
  validateDeclaration,
} from "../src/index.ts";
import { CSS_EXAMPLES, cssValueVariants, seededRandom } from "../src/testing.ts";

/** Every canonical value `core` accepts for `property`: its examples and their accepted variants. */
function acceptedValues(property: string): string[] {
  const values = new Set<string>();
  for (const [, canonical] of CSS_EXAMPLES[property]?.accepted ?? []) values.add(canonical);
  for (const [one, value] of cssValueVariants(seededRandom(7), 400)) {
    if (one !== property) continue;
    const checked = validateDeclaration(property, value);
    if (checked.ok) values.add(checked.value);
  }
  return [...values];
}

const EXTRA_SHADOWS = [
  "0 1px 2px rgba(0,0,0,.5)",
  "red 1px 2px",
  "1px 2px 3px 4px red inset,inset 0 0 1px blue",
  "inset red 0 0 calc(1px + 2px)",
  "0 0 calc(1px + 2px) oklch(70% 0.1 200)",
  "1px 1px",
  "none",
];

describe("box-shadow as a list", () => {
  test("reading then writing gives back every value `core` accepts, exactly", () => {
    const values = [...acceptedValues("box-shadow"), ...EXTRA_SHADOWS];
    expect(values.length).toBeGreaterThan(20);
    for (const value of values) {
      const canonical = validateDeclaration("box-shadow", value);
      expect(canonical.ok).toBe(true);
      if (!canonical.ok) continue;
      const list = parseShadows(canonical.value);
      expect(list).not.toBeNull();
      expect(serializeShadows(list!)).toBe(canonical.value);
    }
  });

  test("reads each part, in the order written", () => {
    expect(parseShadows("red 1px 2px 3px,inset 0 0 0 1px #000")).toEqual([
      {
        inset: false,
        x: "1px",
        y: "2px",
        blur: "3px",
        spread: null,
        color: "red",
        order: ["color", "lengths"],
      },
      {
        inset: true,
        x: "0",
        y: "0",
        blur: "0",
        spread: "1px",
        color: "#000",
        order: ["inset", "lengths", "color"],
      },
    ]);
    expect(parseShadows("none")).toEqual([]);
  });

  test("an edited shadow is still accepted; a part added goes where CSS writes it", () => {
    const [shadow] = parseShadows("red 1px 2px")!;
    const edited = serializeShadows([{ ...shadow!, inset: true, spread: "4px" }]);
    expect(edited).toBe("inset red 1px 2px 0 4px");
    expect(validateDeclaration("box-shadow", edited).ok).toBe(true);
    const plain = serializeShadows([
      { ...shadow!, color: null },
      { ...shadow!, order: [] },
    ]);
    expect(plain).toBe("1px 2px,1px 2px red");
    expect(serializeShadows([])).toBe("none");
  });

  test("a token reference or an unreadable value is no list", () => {
    for (const value of ["var(--shadow)", "1px", "1px 2px red blue", "inset inset 1px 2px", ""]) {
      expect(parseShadows(value)).toBeNull();
    }
  });
});

describe("filter as a list", () => {
  test("reading then writing gives back every value `core` accepts, exactly", () => {
    for (const property of ["filter", "backdrop-filter"]) {
      const values = acceptedValues(property);
      expect(values.length).toBeGreaterThan(5);
      for (const value of values) {
        const list = parseFilters(value);
        expect(list).not.toBeNull();
        expect(serializeFilters(list!)).toBe(value);
      }
    }
  });

  test("reads each function with its arguments", () => {
    expect(parseFilters("blur(4px) drop-shadow(0 1px 2px red)")).toEqual([
      { name: "blur", args: "4px" },
      { name: "drop-shadow", args: "0 1px 2px red" },
    ]);
    expect(parseFilters("none")).toEqual([]);
    expect(parseFilters("var(--x)")).toBeNull();
    for (const value of ["blur(var(--x))", "var(x)", "var(--x, blur(2px))", "blur(var(x))"]) {
      expect(parseFilters(value)).toBeNull();
    }
    expect(serializeFilters([])).toBe("none");
  });
});

describe("transform as a list", () => {
  const EXTRA = [
    "translate(10px)",
    "matrix(1,0,0,1,10,20)",
    "skew(1deg,2deg) skewx(0)",
    "rotate(calc(10deg*2)) scaley(50%)",
    "translate(calc(50% - 1rem),-50%)",
  ];

  test("reading then writing gives back every value `core` accepts, exactly", () => {
    const values = [...acceptedValues("transform"), ...EXTRA];
    expect(values.length).toBeGreaterThan(20);
    for (const value of values) {
      expect(validateDeclaration("transform", value)).toMatchObject({ ok: true, value });
      const list = parseTransforms(value);
      expect(list).not.toBeNull();
      expect(serializeTransforms(list!)).toBe(value);
    }
  });

  test("reads each function with its arguments; a token or an unreadable value is no list", () => {
    expect(parseTransforms("translatex(-50%) matrix(1,0,0,1,0,0)")).toEqual([
      { name: "translatex", args: "-50%" },
      { name: "matrix", args: "1,0,0,1,0,0" },
    ]);
    expect(parseTransforms("none")).toEqual([]);
    expect(serializeTransforms([])).toBe("none");
    for (const value of ["var(--t)", "translate(var(--x),0)", "10px", ""]) {
      expect(parseTransforms(value)).toBeNull();
    }
  });
});

describe("grid tracks as a list", () => {
  test("reading then writing gives back every value `core` accepts, exactly", () => {
    for (const property of ["grid-template-columns", "grid-template-rows"]) {
      const values = [...acceptedValues(property), "auto", "0", "calc(10px + 1%) 1fr"];
      expect(values.length).toBeGreaterThan(8);
      for (const value of values) {
        expect(validateDeclaration(property, value)).toMatchObject({ ok: true, value });
        const tracks = parseTracks(value);
        expect(tracks).not.toBeNull();
        expect(serializeTracks(tracks!)).toBe(value);
      }
    }
  });

  test("one entry per track, a repeat whole; a token, a subgrid or an unreadable value is no list", () => {
    expect(parseTracks("200px repeat(2,minmax(0,1fr) 10px) auto")).toEqual([
      "200px",
      "repeat(2,minmax(0,1fr) 10px)",
      "auto",
    ]);
    expect(parseTracks("none")).toEqual([]);
    expect(serializeTracks([])).toBe("none");
    for (const value of ["var(--w) 1fr", "subgrid", "[a] 1fr", "1fr,2fr", ""]) {
      expect(parseTracks(value)).toBeNull();
    }
  });
});

const EXTRA_GRADIENTS = [
  "linear-gradient(red)",
  "linear-gradient(0,red,blue)",
  "linear-gradient(to top right in oklab,red,blue)",
  "linear-gradient(calc(10deg*2),red,color-mix(in srgb,red,blue) 20px)",
  "radial-gradient(circle 20px at 10px 20px,red,blue)",
  "radial-gradient(20px circle,red,blue)",
  "radial-gradient(closest-corner,red,blue)",
  "radial-gradient(at top,oklch(70% 0.1 200),currentcolor -20%)",
  "radial-gradient(in hsl shorter hue circle at left,red,blue)",
  "radial-gradient(calc(1px + 2px) min(1px,2%),red,blue)",
  "conic-gradient(at center,red,20%,blue)",
  "conic-gradient(in oklab from 10deg at left top,red 0,blue)",
];

/** Every single gradient `core` accepts, among the examples, their variants and the ones above. */
const gradients = () =>
  [...acceptedValues("background-image"), ...EXTRA_GRADIENTS].filter(
    (value) => /^(?:linear|radial|conic)-gradient\(/.test(value) && !/\),[a-z]/.test(value),
  );

describe("a gradient by its parts", () => {
  test("reading then writing gives back every gradient `core` accepts, exactly", () => {
    const values = gradients();
    expect(values.length).toBeGreaterThan(100);
    for (const value of values) {
      expect(validateDeclaration("background-image", value)).toMatchObject({ ok: true, value });
      const gradient = parseGradient(value);
      expect(gradient === null ? `unread: ${value}` : serializeGradient(gradient)).toBe(value);
    }
  });

  test("reads each part, whatever the order", () => {
    const none = { angle: null, shape: null, size: null, position: null, interpolation: null };
    expect(parseGradient("linear-gradient(to top right,red 10% 30%,40%,blue)")).toEqual({
      ...none,
      type: "linear",
      angle: "to top right",
      order: ["angle"],
      stops: [
        { color: "red", position: "10% 30%" },
        { color: null, position: "40%" },
        { color: "blue", position: null },
      ],
    });
    expect(
      parseGradient("radial-gradient(in oklch longer hue 20px 30% at left 10px top,red,blue)"),
    ).toEqual({
      ...none,
      type: "radial",
      size: "20px 30%",
      position: "left 10px top",
      interpolation: "oklch longer hue",
      order: ["interpolation", "size", "position"],
      stops: [
        { color: "red", position: null },
        { color: "blue", position: null },
      ],
    });
    expect(parseGradient("conic-gradient(from 90deg at 10% 20%,red,blue)")).toMatchObject({
      type: "conic",
      angle: "90deg",
      position: "10% 20%",
    });
  });

  test("a part set, changed or taken away leaves a gradient `core` accepts, with the others", () => {
    const parts = {
      angle: "30deg",
      shape: "circle",
      size: "farthest-side",
      position: "left 10px top 20%",
      interpolation: "oklch longer hue",
    } as const;
    const problems: string[] = [];
    for (const value of gradients()) {
      const gradient = parseGradient(value) as Gradient;
      for (const part of Object.keys(parts) as (keyof typeof parts)[]) {
        for (const next of [parts[part], null]) {
          // A circle has one size, an ellipse two: not any pair of the two goes together.
          const size = part === "shape" && next !== null ? { size: null } : {};
          const edited = serializeGradient({ ...gradient, ...size, [part]: next });
          if (part === "shape" && next === null && gradient.size !== null) continue;
          if (validateDeclaration("background-image", edited).ok) {
            const read = parseGradient(edited);
            if (read !== null && serializeGradient(read) === edited) continue;
          }
          problems.push(`${value}: ${part} ${next}: ${edited}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test("a part of another type is left out", () => {
    const gradient = parseGradient("radial-gradient(circle 20px at left in oklab,red,blue)")!;
    expect(GRADIENT_TYPES.map((type) => serializeGradient({ ...gradient, type }))).toEqual([
      "linear-gradient(in oklab,red,blue)",
      "radial-gradient(circle 20px at left in oklab,red,blue)",
      "conic-gradient(at left in oklab,red,blue)",
    ]);
  });

  test("what is not one literal gradient is none", () => {
    for (const value of [
      "none",
      "var(--sunset)",
      "linear-gradient(var(--a),blue)",
      "linear-gradient(red,blue),linear-gradient(blue,red)",
      "linear-gradient(red,blue) url(x)",
      "repeating-linear-gradient(red,blue 10px)",
      "linear-gradient(45deg)",
      "linear-gradient(circle,red,blue)",
      "linear-gradient(red 1px 2px 3px,blue)",
      "conic-gradient(from,red,blue)",
      "conic-gradient(to right,red,blue)",
      "linear-gradient(from 45deg,red,blue)",
      "blur(2px)",
      "",
    ]) {
      expect(parseGradient(value)).toBeNull();
    }
  });
});
