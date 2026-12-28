import { describe, expect, test } from "bun:test";
import { validateDeclaration } from "@opendesign/core";
import { CSS_EXAMPLES, cssValueVariants, seededRandom } from "@opendesign/core/testing";

/** Every example of the CSS subset, accepted or not, and variants of their case and spacing. */
function declarations(): [string, string][] {
  const all: [string, string][] = [];
  for (const [property, { accepted, rejected }] of Object.entries(CSS_EXAMPLES)) {
    for (const [value] of [...accepted, ...rejected]) all.push([property, value]);
  }
  all.push(...cssValueVariants(seededRandom(66), 3));
  all.push(["padding", "4px"], ["color", "nope"], ["width", "1px"], ["width", "x".repeat(2_000)]);
  return all;
}

describe("validateDeclaration's cache (#66)", () => {
  test("a second call gives the same result as the first", () => {
    const pairs = declarations();
    const first = pairs.map(([property, value]) => validateDeclaration(property, value));
    const second = pairs.map(([property, value]) => validateDeclaration(property, value));
    expect(second).toEqual(first);
  });

  test("a cached result cannot be changed by a caller", () => {
    const valid = validateDeclaration("width", "10PX");
    const invalid = validateDeclaration("width", "red");
    expect(Object.isFrozen(valid)).toBe(true);
    expect(Object.isFrozen(invalid)).toBe(true);
    if (!invalid.ok) expect(Object.isFrozen(invalid.diagnostic)).toBe(true);
    expect(validateDeclaration("width", "10PX")).toEqual({ ok: true, value: "10px" });
  });

  test("a property and a value never mix up with another split of the same characters", () => {
    expect(validateDeclaration("width", "1px").ok).toBe(true);
    // Same characters end to end as `width` + `1px`, split elsewhere.
    expect(validateDeclaration("width1", "px").ok).toBe(false);
    expect(validateDeclaration("widt", "h1px").ok).toBe(false);
  });
});
