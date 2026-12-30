// `bun run lint:focused`, part of `lint`: no test is registered with `.only`. Bun leaves out the others of
// its file and says nothing of them: with a failing test beside a focused one, `check` passed (#21). The
// report `bun run test` reads has the file, which did run. Bun itself refuses `.only` where `CI` is set,
// but not on the machine of who writes it.
//
// Any way to `bun:test` counts: an alias, a namespace, `import()`, a global of a test file, a name another
// file exports. A method that only happens to be called `only` does not. What is not followed: a variable
// given its value after its declaration, and a function's parameter.

import { join, posix } from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import {
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isExportAssignment,
  isExportDeclaration,
  isExportSpecifier,
  isIdentifier,
  isImportClause,
  isImportDeclaration,
  isImportSpecifier,
  isNamespaceExport,
  isNamespaceImport,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isSatisfiesExpression,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableDeclaration,
} from "typescript/unstable/ast/is";
import type { Checker, Symbol } from "typescript/unstable/async";
import { isIgnored } from "./test.ts";
import { withSources } from "./typescript.ts";

type Sources = Readonly<Record<string, string>>;

const MODULE = "bun:test";
/** What registers tests, in `bun:test` and as a global of a test file. */
const REGISTRARS = new Set(["test", "it", "describe", "xtest", "xit", "xdescribe"]);

/** What stands for `bun:test`: a name taken from it, through other files too, is declared here. */
const DECLARED = "bun-test.d.ts";
const DECLARATION = `declare module "${MODULE}" {
${[...REGISTRARS].map((name) => `  export const ${name}: any;`).join("\n")}
}`;

export type Problem = { file: string; line: number; message: string };

/** What an expression is: `bun:test` itself, what registers tests in it, or anything else. */
type Origin = "module" | "registrar" | "other";

/** The text of a string literal, or `undefined`. */
const literal = (node: Node | undefined): string | undefined =>
  node !== undefined && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;

/** The module an import or an export around `node` names. */
function moduleOf(node: Node): string | undefined {
  if (isImportDeclaration(node) || isExportDeclaration(node)) return literal(node.moduleSpecifier);
  return node.parent === undefined ? undefined : moduleOf(node.parent);
}

/** The key a binding element reads: `only` in `{ only }`, `{ only: one }` and `{ "only": one }`. */
function keyOf(node: Node): string | undefined {
  if (!isBindingElement(node)) return undefined;
  const key = node.propertyName ?? node.name;
  if (key === undefined) return undefined;
  return isIdentifier(key) ? key.text : literal(key);
}

/** What `name` is, taken from something of `origin`. */
function member(origin: Origin, name: string | undefined): Origin {
  // `test.each`, `test.concurrent` and the rest register tests too.
  if (origin !== "module") return origin;
  return name !== undefined && REGISTRARS.has(name) ? "registrar" : "other";
}

/** What declares `symbol`. */
export const declarationOf = async (symbol: Symbol | undefined): Promise<Node | undefined> =>
  symbol?.declarations[0]?.resolve();

/** Follows the names of a project's files to `bun:test`. */
function follow(checker: Checker) {
  /** What the declaration of a name makes it. */
  async function declared(node: Node, seen: ReadonlySet<Node>): Promise<Origin> {
    if (seen.has(node)) return "other";
    const next = new Set([...seen, node]);
    if (isNamespaceImport(node) || isNamespaceExport(node) || isImportClause(node)) {
      if (moduleOf(node) === MODULE) return "module";
    }
    if (isImportSpecifier(node) || isExportSpecifier(node) || isImportClause(node)) {
      const symbol = node.name && (await checker.getSymbolAtLocation(node.name));
      const at = await declarationOf(symbol && (await checker.getAliasedSymbol(symbol)));
      return at === undefined ? "other" : declared(at, next);
    }
    if (isVariableDeclaration(node)) {
      if (node.getSourceFile().fileName === `/${DECLARED}`) return "registrar";
      return originOf(node.initializer, next);
    }
    if (isBindingElement(node)) {
      return member(await declared(node.parent.parent, next), keyOf(node));
    }
    if (isPropertyAssignment(node)) return originOf(node.initializer, next);
    if (isExportAssignment(node)) return originOf(node.expression, next);
    if (isShorthandPropertyAssignment(node)) {
      const symbol = await checker.getShorthandAssignmentValueSymbol(node);
      const at = await declarationOf(symbol);
      return at === undefined ? "other" : declared(at, next);
    }
    return "other";
  }

  /** What `name`, taken from `from`, is: `from` may be another file, or an object that has it. */
  async function taken(
    from: Node,
    name: Node,
    text: string | undefined,
    seen: ReadonlySet<Node>,
  ): Promise<Origin> {
    const origin = await originOf(from, seen);
    if (origin !== "other") return member(origin, text);
    const at = await declarationOf(await checker.getSymbolAtLocation(name));
    return at === undefined ? "other" : declared(at, seen);
  }

  async function originOf(
    node: Node | undefined,
    seen: ReadonlySet<Node> = new Set(),
  ): Promise<Origin> {
    if (node === undefined) return "other";
    if (
      isParenthesizedExpression(node) ||
      isAwaitExpression(node) ||
      isAsExpression(node) ||
      isSatisfiesExpression(node) ||
      isNonNullExpression(node)
    ) {
      return originOf(node.expression, seen);
    }
    if (isConditionalExpression(node)) {
      const yes = await originOf(node.whenTrue, seen);
      return yes === "other" ? originOf(node.whenFalse, seen) : yes;
    }
    if (isBinaryExpression(node)) {
      const right = await originOf(node.right, seen);
      return right === "other" ? originOf(node.left, seen) : right;
    }
    if (isCallExpression(node)) {
      // `import("bun:test")`, `require("bun:test")`; else `test.each(…)`, `test.skipIf(…)`.
      const called = node.expression.getText();
      if (called === "import" || called === "require") {
        return literal(node.arguments[0]) === MODULE ? "module" : "other";
      }
      return originOf(node.expression, seen);
    }
    if (isPropertyAccessExpression(node)) {
      return taken(node.expression, node.name, node.name.text, seen);
    }
    if (isElementAccessExpression(node)) {
      const key = node.argumentExpression;
      return taken(node.expression, key, await textOf(key), seen);
    }
    if (!isIdentifier(node)) return "other";
    const symbol = await checker.getSymbolAtLocation(node);
    // No file declares it: a global.
    if (symbol === undefined || symbol.declarations.length === 0) {
      return REGISTRARS.has(node.text) ? "registrar" : "other";
    }
    const at = await declarationOf(symbol);
    return at === undefined ? "other" : declared(at, seen);
  }

  /** The text of a string, or of a name declared as one. */
  async function textOf(node: Node | undefined): Promise<string | undefined> {
    if (node === undefined || !isIdentifier(node)) return literal(node);
    const at = await declarationOf(await checker.getSymbolAtLocation(node));
    return at !== undefined && isVariableDeclaration(at) ? literal(at.initializer) : undefined;
  }

  return { originOf, declared, textOf };
}

/** Calls `visit` with each node of `source`. */
export function walk(source: Node, visit: (node: Node) => void): void {
  const each = (node: Node): void => {
    visit(node);
    node.forEachChild((child) => {
      each(child);
    });
  };
  each(source);
}

/** Whether `source` has a name of a global of a test file, the key of something else apart (`a.test`). */
function namesGlobal(source: SourceFile): boolean {
  let found = false;
  walk(source, (node) => {
    if (!isIdentifier(node) || !REGISTRARS.has(node.text)) return;
    if (!(isPropertyAccessExpression(node.parent) && node.parent.name === node)) found = true;
  });
  return found;
}

/** What `use` gives for each of `names`, files of `sources`, parsed. */
function inFiles<T>(
  sources: Sources,
  names: readonly string[],
  use: (file: string, source: SourceFile, names: ReturnType<typeof follow>) => Promise<T>,
): Promise<T[]> {
  const options = { jsx: "preserve", allowJs: true, module: "preserve" };
  return withSources({ ...sources, [DECLARED]: DECLARATION }, options, (parse, { checker }) => {
    const followed = follow(checker);
    return Promise.all(names.map(async (name) => use(name, await parse(name), followed)));
  });
}

/** The tests of `sources` (by file name) registered with `.only`. */
export async function checkFocused(sources: Sources): Promise<Problem[]> {
  // Most files never say `only`.
  const suspects = Object.keys(sources).filter((name) => /\bonly\b/.test(sources[name]!));
  const problems = await inFiles(sources, suspects, async (file, source, names) => {
    const found: Promise<Problem[]>[] = [];
    const report = async (
      at: Node,
      origin: () => Promise<Origin>,
      key?: Node,
    ): Promise<Problem[]> => {
      if (key !== undefined && (await names.textOf(key)) !== "only") return [];
      if ((await origin()) !== "registrar") return [];
      const line = source.text.slice(0, at.getStart(source)).split("\n").length;
      const message =
        "a test registered with `.only`: Bun leaves the others out and passes. Remove it; for one " +
        'test alone, `bun test <file> -t "<name>"`.';
      return [{ file, line, message }];
    };
    walk(source, (node) => {
      if (isPropertyAccessExpression(node) && node.name.text === "only") {
        found.push(report(node.name, () => names.originOf(node.expression)));
      } else if (isElementAccessExpression(node)) {
        const key = node.argumentExpression;
        if (literal(key) === "only" || isIdentifier(key)) {
          found.push(report(key, () => names.originOf(node.expression), key));
        }
      } else if (
        isBindingElement(node) &&
        isObjectBindingPattern(node.parent) &&
        keyOf(node) === "only"
      ) {
        found.push(report(node, () => names.declared(node.parent.parent, new Set())));
      }
    });
    return (await Promise.all(found)).flat();
  });
  return problems.flat().toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

/** The files of `sources` whose text `has` something, or that import one of them by its path. */
export function reaching(sources: Sources, has: (text: string) => boolean): Set<string> {
  const imports = Object.entries(sources).map(([name, text]) => {
    const paths = [...text.matchAll(/["'](\.\.?(?:\/[^"'\n]*)?)["']/g)].map(([, path]) =>
      importable(posix.join(posix.dirname(name), path!)),
    );
    return { name, paths };
  });
  const reached = new Set(Object.keys(sources).filter((name) => has(sources[name]!)));
  // A set gives what is added while it is read.
  for (const from of reached) {
    const file = importable(from);
    for (const { name, paths } of imports) if (paths.includes(file)) reached.add(name);
  }
  return reached;
}
/** What the paths to a file have in common: no extension, and the folder alone for its index. */
const importable = (file: string) =>
  posix.join(file.replace(/\.[cm]?[jt]sx?$/, "").replace(/(^|\/)index$/, "$1"), ".");

/**
 * The files of `sources` that register tests, `except` those not asked about: one that only gives them to
 * others does not.
 */
export async function filesWithTests(
  sources: Sources,
  except: (file: string) => boolean = () => false,
): Promise<string[]> {
  const candidates = Object.keys(sources).filter((name) => !except(name));
  const reached = reaching(sources, (text) => text.includes(MODULE));
  const suspects = candidates.filter(
    // By import, or a global of a test file.
    (name) => reached.has(name) || /\b(?:test|it|describe)\s*[.(]/.test(sources[name]!),
  );
  const found = await inFiles(sources, suspects, async (file, source, names) => {
    // Most only have `/a/.test(b)`: to ask the checker of each of their calls is most of the time.
    if (!reached.has(file) && !namesGlobal(source)) return [];
    const calls: Promise<Origin>[] = [];
    walk(source, (node) => {
      // Not `import("bun:test")`, which is the module.
      if (isCallExpression(node)) calls.push(names.originOf(node.expression));
    });
    return (await Promise.all(calls)).includes("registrar") ? [file] : [];
  });
  return found.flat().toSorted();
}

/** Every source of the repository, a build's output apart. */
export async function readSources(root: string): Promise<Record<string, string>> {
  const glob = new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}");
  const names = [...glob.scanSync({ cwd: root, dot: true })]
    .map((name) => name.replaceAll("\\", "/"))
    .filter((name) => !isIgnored(name) && !/^(dist|out)\//.test(name));
  const texts = await Promise.all(names.map((name) => Bun.file(join(root, name)).text()));
  return Object.fromEntries(names.map((name, i) => [name, texts[i]!]));
}

if (import.meta.main) {
  const sources = await readSources(join(import.meta.dir, ".."));
  if (Object.keys(sources).length === 0) throw new Error("No source found.");
  const problems = await checkFocused(sources);
  for (const { file, line, message } of problems) console.error(`${file}:${line}: ${message}`);
  if (problems.length > 0) process.exit(1);
}
