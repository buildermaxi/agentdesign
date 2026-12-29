import type { CheckResult } from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import { checkOf } from "../src/checks.ts";
import { DEFAULT_BREAKPOINTS, LINT_RULES } from "../src/lint.ts";

// What is kept of a call that looked at the design, for the person who reviews it. That it holds
// for a real call is tested with a server, in `packages/server/tests/document-work.test.ts`.

const answer = (structuredContent: Record<string, unknown>) => ({ structuredContent });
const NONE: Extract<CheckResult, { state: "done" }> = {
  state: "done",
  findings: null,
  filtered: 0,
  skipped: [],
  notChecked: [],
  fontsLate: false,
};

const failed = (error: object) => ({ isError: true, ...answer({ error }) });

describe("checkOf", () => {
  test("lint: its findings counted, the rules left out, those it could not run", () => {
    const all = answer({ findings: [], total: 0, notChecked: ["missing-font"] });
    expect(checkOf("lint", { nodeId: "n", mode: "dark" }, all)).toEqual({
      tool: "lint",
      nodeIds: ["n"],
      modes: ["dark"],
      widths: [],
      result: { ...NONE, findings: 0, notChecked: ["missing-font"] },
    });
    const one = answer({ findings: [{}], total: 7, filtered: { warning: 2, info: 1 } });
    const asked = { nodeId: "n", rules: ["contrast"], minSeverity: "error" };
    expect(checkOf("lint", asked, one)?.result).toEqual({
      ...NONE,
      findings: 7,
      filtered: 3,
      skipped: LINT_RULES.filter((rule) => rule !== "contrast"),
    });
  });

  test("render_breakpoints: its widths, and the findings of them all", () => {
    const sizes = answer({
      breakpoints: [
        { width: 390, total: 2, filtered: { info: 1 } },
        { width: 768, total: 1, filtered: { info: 1 } },
      ],
    });
    expect(checkOf("render_breakpoints", { artboardId: "b", widths: [390, 768] }, sizes)).toEqual({
      tool: "render_breakpoints",
      nodeIds: ["b"],
      modes: [],
      widths: [390, 768],
      result: { ...NONE, findings: 3, filtered: 2 },
    });
    // Asked for no lint, it found nothing because it looked for nothing.
    const heights = answer({ breakpoints: [{ width: 390, height: 9 }] });
    const plain = checkOf("render_breakpoints", { artboardId: "b", lint: false }, heights);
    expect(plain?.widths).toEqual([...DEFAULT_BREAKPOINTS]);
    expect(plain?.result).toEqual({ ...NONE, skipped: [...LINT_RULES] });
  });

  test("a screenshot, a set of modes and a tree run no rule", () => {
    const late = answer({ diagnostics: [{ reason: "font-downloading", family: "Inter" }] });
    expect(checkOf("screenshot", { nodeId: "n" }, late)?.result).toEqual({
      ...NONE,
      fontsLate: true,
    });
    const modes = answer({ modes: [{ mode: "light" }, { mode: "dark" }] });
    expect(checkOf("render_modes", { nodeId: "n" }, modes)).toMatchObject({
      modes: ["light", "dark"],
      result: NONE,
    });
    expect(checkOf("get_accessibility_tree", { nodeId: "n" }, answer({}))?.result).toEqual(NONE);
  });

  test("one that could not render is unavailable; one refused for what it asked is no check", () => {
    const slow = failed({ kind: "render", reason: "timeout", message: "Too slow." });
    expect(checkOf("lint", { nodeId: "n" }, slow)?.result).toEqual({
      state: "unavailable",
      reason: "timeout",
    });
    const unknown = failed({ kind: "read", reason: "unknown-node", message: "No." });
    expect(checkOf("lint", { nodeId: "n" }, unknown)).toBeUndefined();
    // Refused by the schema: a text alone.
    expect(checkOf("lint", { rules: 3 }, { isError: true })).toBeUndefined();
  });

  test("a tool that looks at nothing is no check, whatever a client sends", () => {
    expect(checkOf("get_tree", { nodeId: "n" }, answer({}))).toBeUndefined();
    expect(checkOf({ name: "lint" }, null, {})).toBeUndefined();
    expect(checkOf("lint", null, {})?.nodeIds).toEqual([]);
    const odd = { nodeId: 3, nodeIds: ["n", null], widths: "wide", mode: {} };
    expect(checkOf("render_breakpoints", odd, answer({ breakpoints: 3 }))).toMatchObject({
      nodeIds: ["n"],
      modes: [],
      widths: [],
    });
  });

  test("keeps no text and no image of what it was given or answered", () => {
    const secret = answer({
      findings: [{ message: "SECRET", data: { text: "SECRET" } }],
      total: 1,
      image: "SECRET",
      diagnostics: [{ reason: "unknown-font", family: "SECRET" }],
    });
    const asked = { nodeId: "n", note: "SECRET", args: { nodeId: "SECRET" } };
    expect(JSON.stringify(checkOf("lint", asked, secret))).not.toContain("SECRET");
  });
});
