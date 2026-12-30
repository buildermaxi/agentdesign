// `bun run lint:clock`, part of `lint`: no test compares a time of the wall clock with a limit. A busy
// machine passes the limit, and the test fails for no fault of what it tests (#89, #122).
//
// A duration is what a clock gives less what it gave before, by any name it is then given: a constant, a
// variable, a property, what a function or a method gives, in this file or in the one it comes from. What only
// waits is no limit: a loop, or a function called again and again, that looks at a time set before it. A loop
// over some work, or of so many turns, waits only if it may end before its last one. Nor is the least a wait
// may last a limit: a busy machine only makes it longer.
//
// What is not followed: a duration kept in a list, given to a function, or measured by a script written in a
// string; a clock given another name; a time limit that is a timer; a `while` that works instead of waiting.
// A property is known by its name in its file, and two of the same name are taken for one. A clock that a test
// moves starts from a number: from the real one, it is a real one.
//
// A limit 50 times the time alone may stay, with its reason right above it, and the rule counts:
//   // clock: 242 ms alone, on the slowest machine of CI: 200 files are read from the disk.

import { join } from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import {
  isArrowFunction,
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isBlock,
  isBreakStatement,
  isCallExpression,
  isConditionalExpression,
  isDoStatement,
  isExportAssignment,
  isExportSpecifier,
  isForInStatement,
  isForOfStatement,
  isForStatement,
  isFunctionDeclaration,
  isFunctionExpression,
  isFunctionLikeDeclaration,
  isGetAccessorDeclaration,
  isIdentifier,
  isIfStatement,
  isImportClause,
  isImportSpecifier,
  isNewExpression,
  isNonNullExpression,
  isNumericLiteral,
  isParenthesizedExpression,
  isPrefixUnaryExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isPropertyDeclaration,
  isReturnStatement,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isSourceFile,
  isStatement,
  isSwitchStatement,
  isThrowStatement,
  isVariableDeclaration,
  isWhileStatement,
} from "typescript/unstable/ast/is";
import type { Checker } from "typescript/unstable/async";
import { declarationOf, type Problem, reaching, readSources, walk } from "./check-focused.ts";
import { withSources } from "./typescript.ts";

const CLOCK =
  /^(?:(?:globalThis|window|self)\.)?(?:performance\.now|Date\.now|Bun\.nanoseconds|process\.hrtime\.bigint)$/;
const NAMES_CLOCK = /\b(?:performance|Date)\.now\b|\bnew Date\(\)|\bnanoseconds\b|\bhrtime\b/;
/** What is said above a limit that may stay. */
const REASON = /^\/\/ clock:\s*(.*)$/;
const ALONE = /^([\d_.]+) (ms|s) alone\W+\w.*$/;
/** How many times the time alone a limit of the wall clock must be. */
const TIMES = 50;

const MESSAGE =
  "a time of the wall clock compared with a limit, which a busy machine passes. Compare two sizes with " +
  "`growthRatio` or count CPU time with `cpuMs` (packages/core/tests/helpers.ts), or look for what comes " +
  `too late instead of how late. A limit ${TIMES} times the time alone may stay, with its reason right ` +
  "above it: `// clock: 12 ms alone, <why>`.";

/**
 * What an expression is: a time (`now`), one some time from it (`deadline`), the time since one
 * (`elapsed`), the time to one (`left`), or anything else.
 */
type Kind = "now" | "deadline" | "elapsed" | "left" | "other";
const isTime = (kind: Kind) => kind === "now" || kind === "deadline";
/** The first that says something of a clock. */
const firstOf = (kinds: readonly Kind[]): Kind => kinds.find((kind) => kind !== "other") ?? "other";

/** What was met on the way to a kind. */
type Trail = {
  /** What is being followed: it is nothing more to itself. */
  within: Set<Node>;
  /** Where a time was given a name. */
  times: Node[];
  /** It is not just the milliseconds since a time: another unit, or more or less than them. */
  changed: boolean;
};
const newTrail = (): Trail => ({ within: new Set(), times: [], changed: false });

/** A value given to a name, and by what: `=`, `+=`… */
type Given = { value: Node; by: string };

const unwrapped = (node: Node): Node =>
  isParenthesizedExpression(node) ||
  isAwaitExpression(node) ||
  isAsExpression(node) ||
  isSatisfiesExpression(node) ||
  isNonNullExpression(node)
    ? unwrapped(node.expression)
    : node;

/** The last name of what is called: `toBeLessThan` in `expect(a).toBeLessThan`. */
const lastName = (node: Node): string =>
  isPropertyAccessExpression(node) ? node.name.text : isIdentifier(node) ? node.text : "";

const isLoop = (node: Node) =>
  isForStatement(node) ||
  isForOfStatement(node) ||
  isForInStatement(node) ||
  isWhileStatement(node) ||
  isDoStatement(node);

/** The expressions `node`, a function, may give. */
function givenBy(node: Node): Node[] {
  if (!isFunctionLikeDeclaration(node) || node.body === undefined) return [];
  if (!isBlock(node.body)) return [node.body];
  const given: Node[] = [];
  const look = (at: Node): void => {
    if (isReturnStatement(at) && at.expression !== undefined) given.push(at.expression);
    if (!isFunctionLikeDeclaration(at)) at.forEachChild(look);
  };
  look(node.body);
  return given;
}

/** The names a file gives values to after their declaration, and its properties, by name. */
function valuesIn(source: SourceFile) {
  const assigned = new Map<string, (Given & { target: Node })[]>();
  const properties = new Map<string, Given[]>();
  const add = (name: Node | undefined, value: Node | undefined, by = "=") => {
    if (name === undefined || value === undefined || !isIdentifier(name)) return;
    properties.set(name.text, [...(properties.get(name.text) ?? []), { value, by }]);
  };
  walk(source, (node) => {
    if (isBinaryExpression(node)) {
      const { left: target, right: value } = node;
      const by = node.operatorToken.getText();
      if (!/^(?:[-+*/%]|\*\*|\?\?|\|\||&&)?=$/.test(by)) return;
      if (isPropertyAccessExpression(target)) add(target.name, value, by);
      if (!isIdentifier(target)) return;
      assigned.set(target.text, [...(assigned.get(target.text) ?? []), { target, value, by }]);
    }
    if (isPropertyAssignment(node) || isPropertyDeclaration(node)) add(node.name, node.initializer);
    if (isShorthandPropertyAssignment(node)) add(node.name, node.name);
    if (isGetAccessorDeclaration(node)) for (const value of givenBy(node)) add(node.name, value);
  });
  type Known = Pick<Trail, "times" | "changed"> & { kind: Kind };
  return { assigned, properties, known: new Map<string, Known>() };
}

/** What `find` gives while `node` is followed, once. */
async function within(node: Node, trail: Trail, find: () => Promise<Kind>): Promise<Kind> {
  if (trail.within.has(node)) return "other";
  trail.within.add(node);
  const kind = await find();
  trail.within.delete(node);
  return kind;
}

/** Follows the names of a project's files to a clock. */
function follow(checker: Checker) {
  const files = new Map<SourceFile, ReturnType<typeof valuesIn>>();
  const valuesOf = (node: Node) => {
    const source = node.getSourceFile();
    const values = files.get(source) ?? valuesIn(source);
    files.set(source, values);
    return values;
  };

  /** What declares the name `node`, in the file that does. */
  async function declaring(node: Node): Promise<Node | undefined> {
    const symbol = isShorthandPropertyAssignment(node.parent)
      ? await checker.getShorthandAssignmentValueSymbol(node.parent)
      : await checker.getSymbolAtLocation(node);
    const at = await declarationOf(symbol);
    if (
      symbol === undefined ||
      at === undefined ||
      !(isImportSpecifier(at) || isImportClause(at) || isExportSpecifier(at))
    ) {
      return at;
    }
    return declarationOf(await checker.getAliasedSymbol(symbol));
  }

  async function anyOf(nodes: readonly Node[], trail: Trail): Promise<Kind> {
    const kinds: Kind[] = [];
    // oxlint-disable-next-line no-await-in-loop -- they share what was seen
    for (const node of nodes) kinds.push(await kindOf(node, trail));
    return firstOf(kinds);
  }

  /** The kind of a name or a property that was given `values`. */
  async function ofValues(values: readonly Given[], trail: Trail): Promise<Kind> {
    const kinds: Kind[] = [];
    let changed = false;
    for (const { value, by } of values) {
      // oxlint-disable-next-line no-await-in-loop -- they share what was seen
      const kind = await kindOf(value, trail);
      kinds.push(kind);
      // `ms *= 1000` counts in something else; `total += ms` does not.
      if (/^(?:[*/%]|\*\*)=$/.test(by) || (/^[-+]=$/.test(by) && kind !== "elapsed"))
        changed = true;
    }
    const kind = firstOf(kinds);
    if (changed && kind !== "other") trail.changed = true;
    return kind;
  }

  /**
   * The kind of a property of `from`, known by its name in the file of `at` and in the one `from` comes from:
   * the types of a library are not read. One that is being looked for is nothing more to itself, so the files
   * are read one after the other.
   */
  async function ofProperty(
    name: string,
    at: Node,
    from: Node | undefined,
    trail: Trail,
  ): Promise<Kind> {
    const kinds: Kind[] = [];
    const origin = from && (await originOf(from));
    for (const values of new Set([valuesOf(at), valuesOf(origin ?? at)])) {
      let known = values.known.get(name);
      if (known === undefined) {
        const given = values.properties.get(name) ?? [];
        values.known.set(name, { kind: "other", times: [], changed: false });
        const its: Trail = { ...newTrail(), within: trail.within };
        // oxlint-disable-next-line no-await-in-loop -- see above
        const kind = await ofValues(given, its);
        if (isTime(kind)) its.times.push(...given.map(({ value }) => value));
        known = { kind, times: its.times, changed: its.changed };
        values.known.set(name, known);
      }
      kinds.push(known.kind);
      trail.times.push(...known.times);
      if (known.changed) trail.changed = true;
    }
    return firstOf(kinds);
  }

  /** Where `wrapped`, an object, comes from: the function that gives it, or what declares it. */
  async function originOf(
    wrapped: Node,
    seen: ReadonlySet<Node> = new Set(),
  ): Promise<Node | undefined> {
    const node = unwrapped(wrapped);
    if (seen.has(node)) return undefined;
    const next = new Set([...seen, node]);
    if (isCallExpression(node) || isNewExpression(node)) return originOf(node.expression, next);
    if (!isIdentifier(node) && !isPropertyAccessExpression(node)) return node;
    const at = await declaring(isIdentifier(node) ? node : node.name);
    if (at === undefined) return isIdentifier(node) ? undefined : originOf(node.expression, next);
    if (isBindingElement(at)) {
      const whole = at.parent.parent;
      return isVariableDeclaration(whole) && whole.initializer !== undefined
        ? originOf(whole.initializer, next)
        : at;
    }
    return isVariableDeclaration(at) && at.initializer !== undefined
      ? originOf(at.initializer, next)
      : at;
  }

  async function ofName(node: Node, name: string, trail: Trail): Promise<Kind> {
    const at = await declaring(node);
    if (at === undefined) return "other";
    if (isBindingElement(at)) {
      const key = at.propertyName ?? at.name;
      const whole = at.parent.parent;
      const from = isVariableDeclaration(whole) ? whole.initializer : undefined;
      return key !== undefined && isIdentifier(key)
        ? ofProperty(key.text, at, from, trail)
        : "other";
    }
    if (!isVariableDeclaration(at)) return "other";
    const kind = await within(at, trail, async () => {
      const values: Given[] = at.initializer ? [{ value: at.initializer, by: "=" }] : [];
      for (const given of valuesOf(at).assigned.get(name) ?? []) {
        // oxlint-disable-next-line no-await-in-loop -- few names are given a value again
        if ((await declaring(given.target)) === at) values.push(given);
      }
      return ofValues(values, trail);
    });
    if (isTime(kind)) trail.times.push(at);
    return kind;
  }

  /** The kind of what `wrapped`, a function or the name of one, gives. */
  async function ofGiven(wrapped: Node, trail: Trail): Promise<Kind> {
    const node = unwrapped(wrapped);
    if (isFunctionLikeDeclaration(node)) {
      return within(node, trail, () => anyOf(givenBy(node), trail));
    }
    const name = isPropertyAccessExpression(node) ? node.name : node;
    if (!isIdentifier(name)) return "other";
    const at = await declaring(name);
    if (at === undefined || at === node.parent) return "other";
    if (isFunctionLikeDeclaration(at)) return ofGiven(at, trail);
    if (isExportAssignment(at)) return ofGiven(at.expression, trail);
    const made = isShorthandPropertyAssignment(at)
      ? at.name
      : isVariableDeclaration(at) || isPropertyAssignment(at) || isPropertyDeclaration(at)
        ? at.initializer
        : undefined;
    return made === undefined ? "other" : within(at, trail, () => ofGiven(made, trail));
  }

  /** Whether each of `nodes` is a duration, or the name being given one: `best` in `best = Math.min(best, ms)`. */
  async function areDurations(nodes: readonly Node[], trail: Trail): Promise<boolean> {
    for (const node of nodes) {
      // oxlint-disable-next-line no-await-in-loop -- they share what was seen
      const at = isIdentifier(node) ? await declaring(node) : undefined;
      if (at !== undefined && trail.within.has(at)) continue;
      // oxlint-disable-next-line no-await-in-loop -- they share what was seen
      if ((await kindOf(node, trail)) !== "elapsed") return false;
    }
    return true;
  }

  async function ofCall(node: Node, trail: Trail): Promise<Kind> {
    if (!isCallExpression(node)) return "other";
    const called = unwrapped(node.expression);
    const text = called.getText();
    if (CLOCK.test(text)) {
      if (/nanoseconds|hrtime/.test(text)) trail.changed = true;
      return "now";
    }
    if (/^(?:Math\.\w+|Number)$/.test(text)) {
      // Rounded, or the worst of some, it is still a time in milliseconds.
      const isKept = /^(?:Number|Math\.(?:round|floor|ceil|trunc|max))$/.test(text);
      if (!isKept && !(text === "Math.min" && (await areDurations(node.arguments, trail)))) {
        trail.changed = true;
      }
      return anyOf(node.arguments, trail);
    }
    if (isPropertyAccessExpression(called)) {
      const name = called.name.text;
      if (name === "getTime" || name === "valueOf") return kindOf(called.expression, trail);
      const [then] = node.arguments;
      if (name === "then" && then !== undefined) return ofGiven(then, trail);
    }
    return ofGiven(called, trail);
  }

  async function kindOf(wrapped: Node, trail: Trail): Promise<Kind> {
    const node = unwrapped(wrapped);
    if (isIdentifier(node)) return ofName(node, node.text, trail);
    if (isCallExpression(node)) return ofCall(node, trail);
    if (isPropertyAccessExpression(node)) {
      return ofProperty(node.name.text, node, node.expression, trail);
    }
    if (isPrefixUnaryExpression(node)) return kindOf(node.operand, trail);
    if (isConditionalExpression(node)) return anyOf([node.whenTrue, node.whenFalse], trail);
    if (isNewExpression(node) && node.expression.getText() === "Date") {
      const [of] = node.arguments ?? [];
      return of === undefined ? "now" : kindOf(of, trail);
    }
    if (!isBinaryExpression(node)) return "other";
    const operator = node.operatorToken.getText();
    const [left, right] = [await kindOf(node.left, trail), await kindOf(node.right, trail)];
    if (operator === "??" || operator === "||") return firstOf([left, right]);
    const durations = [left, right].filter((kind) => kind === "elapsed").length;
    if (durations > 0 && !(operator === "+" && durations === 2)) trail.changed = true;
    if (operator === "-") {
      if (isTime(left) && isTime(right)) {
        if (left === "deadline" || right === "deadline") trail.changed = true;
        return left === "deadline" && right === "now" ? "left" : "elapsed";
      }
      if (isTime(left)) return "deadline";
      return left === "other" && right === "elapsed" ? "left" : left;
    }
    // The same clock, from another start.
    if (operator === "+" && /\btimeOrigin$/.test(node.left.getText())) return right;
    if (operator === "+" && (isTime(left) || isTime(right))) return "deadline";
    if (operator === "+" || operator === "*") return firstOf([left, right]);
    // One duration by another is a ratio, of a machine as busy for both.
    return operator === "/" && right === "other" ? left : "other";
  }

  /** The number `node` is, or `undefined`. */
  async function numberOf(wrapped: Node): Promise<number | undefined> {
    const node = unwrapped(wrapped);
    if (isNumericLiteral(node)) return Number(node.text.replaceAll("_", ""));
    if (isIdentifier(node)) {
      const at = await declaring(node);
      // A variable may be given another number before it is a limit.
      const isConstant = at !== undefined && /^const\b/.test(at.parent.getText());
      return isConstant && isVariableDeclaration(at) && at.initializer !== undefined
        ? numberOf(at.initializer)
        : undefined;
    }
    if (!isBinaryExpression(node)) return undefined;
    const [a, b] = [await numberOf(node.left), await numberOf(node.right)];
    if (a === undefined || b === undefined) return undefined;
    const by = { "+": a + b, "-": a - b, "*": a * b, "/": a / b } as Record<string, number>;
    return by[node.operatorToken.getText()];
  }

  return { kindOf, numberOf };
}

/** `small` is less than `large`: what a comparison says. */
type Order = { small: Node; large: Node };

/** What `node`, a comparison or a matcher of one, says when it holds, or `null`. */
function orderOf(node: Node): (Order & { matcher: boolean; holds: boolean }) | null {
  if (isBinaryExpression(node)) {
    const operator = node.operatorToken.getText();
    const { left, right } = node;
    if (operator === "<" || operator === "<=") {
      return { small: left, large: right, matcher: false, holds: true };
    }
    if (operator === ">" || operator === ">=") {
      return { small: right, large: left, matcher: false, holds: true };
    }
    return null;
  }
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) return null;
  const { expected, not, name } = matcherOf(node.expression);
  const [limit] = node.arguments;
  if (expected === undefined || limit === undefined) return null;
  const sides = name.startsWith("toBeLessThan")
    ? { small: expected, large: limit }
    : name.startsWith("toBeGreaterThan")
      ? { small: limit, large: expected }
      : // Around it: over it is as wrong as under it.
        /^toBe(?:CloseTo|Within)$/.test(name) && !not
        ? { small: expected, large: limit }
        : null;
  return sides === null ? null : { ...sides, matcher: true, holds: !not };
}

/** What `expect(…).not.name` is about. */
function matcherOf(node: Node): { expected: Node | undefined; not: boolean; name: string } {
  const name = lastName(node);
  let not = false;
  let at = isPropertyAccessExpression(node) ? node.expression : node;
  while (isPropertyAccessExpression(at)) {
    if (at.name.text === "not") not = !not;
    at = at.expression;
  }
  const expected =
    isCallExpression(at) && lastName(at.expression) === "expect" ? at.arguments[0] : undefined;
  return { expected, not, name };
}

/** Whether the test wants `node`, a condition, to hold: `null` when it does not say. */
function wanted(node: Node): boolean | null {
  const { parent } = node;
  if (parent === undefined) return null;
  if (isParenthesizedExpression(parent)) return wanted(parent);
  if (isPrefixUnaryExpression(parent)) {
    const outer = wanted(parent);
    return outer === null ? null : !outer;
  }
  if (isBinaryExpression(parent) && /^(?:&&|\|\|)$/.test(parent.operatorToken.getText())) {
    return wanted(parent);
  }
  if (isIfStatement(parent) && parent.expression === node) {
    return throws(parent.thenStatement) ? false : null;
  }
  if (!isCallExpression(parent) || parent.arguments[0] !== node) return null;
  const name = lastName(parent.expression);
  if (/^(?:assert|ok)$/.test(name)) return true;
  const call = parent.parent?.parent;
  if (name !== "expect" || call === undefined) return null;
  // `expect(a < b).toBe(true)`, with a `.not` or without.
  let top: Node = parent.parent;
  while (isPropertyAccessExpression(top.parent)) top = top.parent;
  const { not, name: matcher } = matcherOf(top);
  const value = isCallExpression(top.parent) ? top.parent.arguments[0]?.getText() : undefined;
  const isTrue = matcher.startsWith("toBeTru") || value === "true";
  const isFalse = matcher.startsWith("toBeFals") || value === "false";
  return isTrue ? !not : isFalse ? not : null;
}

/** Whether `node`, what an `if` does, ends the test. */
function throws(node: Node): boolean {
  let found = false;
  walk(node, (at) => {
    if (isThrowStatement(at)) found = true;
    if (isCallExpression(at) && /^(?:fail|reject|unreachable)$/.test(lastName(at.expression))) {
      found = true;
    }
  });
  return found;
}

/** Whether `condition` asks something, `i < 99 && !done()`, and not only for a count, `i < size()`. */
function asks(condition: Node): boolean {
  const node = isAwaitExpression(condition) ? condition : unwrapped(condition);
  if (isAwaitExpression(node) || isCallExpression(node)) return true;
  if (isPrefixUnaryExpression(node)) return asks(node.operand);
  if (!isBinaryExpression(node)) return false;
  return !/^[<>]=?$/.test(node.operatorToken.getText()) && (asks(node.left) || asks(node.right));
}

/**
 * Whether `loop` waits for something to look at `node`, instead of working through a list or a count: these
 * wait only when they may end before their last turn.
 */
function mayWait(loop: Node, node: Node): boolean {
  // `for await (…)`: each turn is waited for.
  if (isForOfStatement(loop) && loop.awaitModifier !== undefined) return true;
  if (!isForOfStatement(loop) && !isForInStatement(loop)) {
    if (!isForStatement(loop) || loop.incrementor === undefined) return true;
    // `for (…; Date.now() < end; …)`
    const { condition } = loop;
    if (condition !== undefined && (isIn(node, condition) || asks(condition))) return true;
  }
  let ends = false;
  const look = (at: Node, inner: boolean): void => {
    if (isReturnStatement(at)) ends = true;
    if (isBreakStatement(at) && (!inner || at.label !== undefined)) ends = true;
    if (isFunctionLikeDeclaration(at)) return;
    const isInner = inner || isLoop(at) || isSwitchStatement(at);
    at.forEachChild((child) => look(child, isInner));
  };
  if (isLoop(loop)) look((loop as Node & { statement: Node }).statement, false);
  return ends;
}

const isIn = (node: Node, around: Node) =>
  node.getSourceFile() === around.getSourceFile() &&
  node.pos >= around.pos &&
  node.end <= around.end;

/**
 * Whether `node` is where something waits: in a loop or a function that calls itself, with one of `times`
 * set before it, or in what a wait asks again and again.
 */
function waits(node: Node, times: readonly Node[]): boolean {
  const setBefore = (around: Node) => {
    const first = isForStatement(around) ? around.initializer : undefined;
    return times.some((time) => !isIn(time, around) || (first !== undefined && isIn(time, first)));
  };
  for (let at = node; at.parent !== undefined; at = at.parent) {
    if (isLoop(at) && setBefore(at) && mayWait(at, node)) return true;
    if (!isFunctionLikeDeclaration(at)) continue;
    const name = isFunctionDeclaration(at)
      ? at.name?.text
      : isVariableDeclaration(at.parent) && isIdentifier(at.parent.name)
        ? at.parent.name.text
        : undefined;
    if (name !== undefined && setBefore(at)) {
      let again = false;
      if (at.body !== undefined) {
        walk(at.body, (inside) => {
          if (isIdentifier(inside) && inside.text === name) again = true;
        });
      }
      if (again) return true;
    }
    const asked = isArrowFunction(at) || isFunctionExpression(at) ? at.parent : undefined;
    if (asked !== undefined && isCallExpression(asked) && asked.arguments.includes(at as never)) {
      const asker = lastName(asked.expression);
      if (/^(?:until|wait|poll|hold)/i.test(asker)) return true;
      if (asker === "setInterval" && setBefore(at)) return true;
    }
  }
  return false;
}

const lineOf = (source: SourceFile, at: number) => source.text.slice(0, at).split("\n").length;

/** The reasons written in `source`: where each is, and the line of what it is right above. */
function reasonsIn(source: SourceFile) {
  const lines = source.text.split("\n").map((line) => line.trim());
  return lines.flatMap((line, i) => {
    const said = REASON.exec(line)?.[1];
    if (said === undefined) return [];
    let below = i + 1;
    while (lines[below]?.startsWith("//") === true) below++;
    return [{ said, line: i + 1, below: below + 1, used: false }];
  });
}

/** Whether `file` is of a test: the rule is about no other. */
const isTests = (file: string, text: string) =>
  /(?:^|\/)tests\/|[._](?:test|spec)\.[cm]?[jt]sx?$/.test(file) || text.includes("bun:test");

/** The limits of the wall clock in the tests of `sources` (by file name). */
export async function checkClock(sources: Readonly<Record<string, string>>): Promise<Problem[]> {
  const reached = reaching(sources, (text) => NAMES_CLOCK.test(text));
  const suspects = Object.keys(sources).filter(
    (name) =>
      isTests(name, sources[name]!) && (reached.has(name) || sources[name]!.includes("// clock:")),
  );
  const options = { jsx: "preserve", allowJs: true, module: "preserve" };
  const problems = await withSources(sources, options, async (parse, { checker }) => {
    const names = follow(checker);
    const found: Problem[] = [];
    // oxlint-disable-next-line no-await-in-loop -- see `ofProperty`
    for (const file of suspects) found.push(...(await inFile(file, await parse(file), names)));
    return found;
  });
  return problems.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

async function inFile(
  file: string,
  source: SourceFile,
  { kindOf, numberOf }: ReturnType<typeof follow>,
): Promise<Problem[]> {
  const reasons = reasonsIn(source);
  const compared: Node[] = [];
  walk(source, (node) => {
    if (orderOf(node) !== null) compared.push(node);
  });

  /** Why the limit of `node` may not stay, or `null`. */
  async function refused(node: Node): Promise<string | null> {
    const { small, large, matcher, holds } = orderOf(node)!;
    const trail = newTrail();
    const [less, more] = [await kindOf(small, trail), await kindOf(large, trail)];
    const most =
      (less === "elapsed" && more === "other") ||
      (less === "other" && more === "left") ||
      (less === "now" && more === "deadline");
    const least =
      (less === "other" && more === "elapsed") ||
      (less === "left" && more === "other") ||
      (less === "deadline" && more === "now");
    if (!most && !least) return null;
    const want = matcher ? holds : wanted(node);
    if (want !== null && (want ? least : most)) return null;
    const asserted = matcher || (want !== null && !isIfStatement(conditionOf(node).parent));
    if (!asserted && waits(node, trail.times)) return null;

    let top: Node = node;
    while (!isStatement(top) && !isSourceFile(top.parent)) top = top.parent;
    const line = lineOf(source, top.getStart(source));
    const reason = reasons.find(({ below }) => below === line);
    if (reason === undefined) return MESSAGE;
    reason.used = true;
    const alone = ALONE.exec(reason.said);
    if (alone === null) return "say it as `// clock: 12 ms alone, <why>`.";
    const limit =
      less === "elapsed" || more === "elapsed"
        ? await numberOf(less === "elapsed" ? large : small)
        : undefined;
    if (limit === undefined || trail.changed) {
      return "the limit cannot be counted: compare a duration in ms with a number, or a constant of one.";
    }
    const ms = Number(alone[1]!.replaceAll("_", "")) * (alone[2] === "s" ? 1000 : 1);
    if (limit >= TIMES * ms) return null;
    return `${limit} ms is not ${TIMES} times ${ms} ms, the time alone. ${MESSAGE}`;
  }

  const found: Problem[] = [];
  for (const node of compared) {
    // oxlint-disable-next-line no-await-in-loop -- see `ofProperty`
    const message = await refused(node);
    if (message !== null)
      found.push({ file, line: lineOf(source, node.getStart(source)), message });
  }
  const unused = reasons
    .filter(({ used }) => !used)
    .map(({ line }) => ({
      file,
      line,
      message: "a reason for a limit of the wall clock, and none is right below it.",
    }));
  return [...found, ...unused];
}

/** The whole condition `node` is part of. */
function conditionOf(node: Node): Node {
  const { parent } = node;
  const isPart =
    isParenthesizedExpression(parent) ||
    isPrefixUnaryExpression(parent) ||
    (isBinaryExpression(parent) && /^(?:&&|\|\|)$/.test(parent.operatorToken.getText()));
  return isPart ? conditionOf(parent) : node;
}

if (import.meta.main) {
  const sources = await readSources(join(import.meta.dir, ".."));
  if (Object.keys(sources).length === 0) throw new Error("No source found.");
  const problems = await checkClock(sources);
  for (const { file, line, message } of problems) console.error(`${file}:${line}: ${message}`);
  if (problems.length > 0) process.exit(1);
}
