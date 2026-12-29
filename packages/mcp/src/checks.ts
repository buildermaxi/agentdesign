import {
  type CheckResult,
  type CheckTool,
  isCheckTool,
  MAX_CHECK_TERMS,
  MAX_WORK_NODES,
} from "@opendesign/core";
import { DEFAULT_BREAKPOINTS, LINT_RULES } from "./lint.ts";

/** What a call that looked at the design found, in counts and names alone: no text, no image. */
export type CallCheck = {
  tool: CheckTool;
  /** What it was asked to look at. */
  nodeIds: string[];
  modes: string[];
  widths: number[];
  result: CheckResult;
};

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const fieldsOf = (value: unknown): Fields => (isFields(value) ? value : {});
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown, max = MAX_CHECK_TERMS): string[] =>
  listOf(value)
    .filter((each): each is string => typeof each === "string")
    .slice(0, max);
const count = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0);

/**
 * What a call of `tool` with `args` checked, from its result's structured content; `undefined` for a
 * tool that checks nothing, and for a call refused for what it asked. One that could not render says
 * so (`unavailable`): the board was not looked at, which is not the same as nothing found.
 */
export function checkOf(
  tool: unknown,
  args: unknown,
  result: Readonly<Record<string, unknown>>,
): CallCheck | undefined {
  if (!isCheckTool(tool)) return undefined;
  const asked = fieldsOf(args);
  const output = fieldsOf(result.structuredContent);
  const nodeIds = [
    ...strings([asked.nodeId, asked.artboardId]),
    ...strings(asked.nodeIds, MAX_WORK_NODES),
  ];
  const about = {
    tool,
    nodeIds,
    modes: strings([asked.mode]),
    widths: tool === "render_breakpoints" ? widthsOf(asked.widths ?? DEFAULT_BREAKPOINTS) : [],
  };
  if (result.isError === true) {
    const error = fieldsOf(output.error);
    if (error.kind !== "render" || typeof error.reason !== "string") return undefined;
    return { ...about, result: { state: "unavailable", reason: error.reason } };
  }
  const listed =
    tool === "lint" ? [output] : tool === "render_breakpoints" ? listOf(output.breakpoints) : [];
  const linted = listed.map(fieldsOf).filter(({ total }) => typeof total === "number");
  const ran = asked.rules === undefined ? LINT_RULES : strings(asked.rules);
  const sum = (of: (one: Fields) => number) => linted.reduce((all, one) => all + of(one), 0);
  return {
    ...about,
    ...(tool === "render_modes"
      ? { modes: strings(listOf(output.modes).map((each) => fieldsOf(each).mode)) }
      : {}),
    result: {
      state: "done",
      findings: linted.length === 0 ? null : sum(({ total }) => count(total)),
      filtered: sum(({ filtered }) =>
        Object.values(fieldsOf(filtered)).reduce((all: number, each) => all + count(each), 0),
      ),
      skipped:
        tool === "lint"
          ? LINT_RULES.filter((rule) => !ran.includes(rule))
          : tool === "render_breakpoints" && asked.lint === false
            ? [...LINT_RULES]
            : [],
      notChecked: strings(output.notChecked),
      fontsLate: listOf(output.diagnostics).some(
        (each) => fieldsOf(each).reason === "font-downloading",
      ),
    },
  };
}

const widthsOf = (value: unknown): number[] =>
  listOf(value)
    .filter((each): each is number => Number.isSafeInteger(each) && (each as number) >= 0)
    .slice(0, MAX_CHECK_TERMS);
