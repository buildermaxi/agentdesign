// `bun run lint:focused`, part of `lint`: no test is registered with `.only`. Bun leaves out the others of
// its file and says nothing of them: with a failing test beside a focused one, `check` passed (#21). The
// report `bun run test` reads has the file, which did run. Bun itself refuses `.only` where `CI` is set,
// but not on the machine of who writes it.
//
// Any way to `bun:test` counts: an alias, a namespace, `import()`, a global of a test file, a name another
// file exports. A method that only happens to be called `only` does not.

import { join } from "node:path";
import type { Node, SourceFile } from "typescript/unstable/ast";
import {
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isBindingElement,
  isCallExpression,
  isConditionalExpression,
  isElementAccessExpression,
  isExportDeclaration,
  isExportSpecifier,
  isIdentifier,
  isImportClause,
  isImportDeclaration,
  isImportSpecifier,
  isNamespaceImport,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isObjectBindingPattern,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isVariableDeclaration,
} from "typescript/unstable/ast/is";
import { isIgnored } from "./test.ts";
import { withSources } from "./typescript.ts";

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

/** What `name` is, taken from something of `origin`. */
function member(origin: Origin, name: string | undefined): Origin {
  // `test.each`, `test.concurrent` and the rest register tests too.
  if (origin !== "module") return origin;
  return name !== undefined && REGISTRARS.has(name) ? "registrar" : "other";
}

/** The tests of `sources` (by file name) registered with `.only`. */
export async function checkFocused(sources: Readonly<Record<string, string>>): Promise<Problem[]> {
  const options = { jsx: "preserve", allowJs: true, module: "preserve" };
  return withSources(
    { ...sources, [DECLARED]: DECLARATION },
    options,
    async (parse, { checker }) => {
      /** What the declaration of a name makes it. */
      const declared = async (node: Node, seen: ReadonlySet<Node>): Promise<Origin> => {
        if (seen.has(node)) return "other";
        const next = new Set([...seen, node]);
        if (isImportSpecifier(node) || isExportSpecifier(node)) {
          // Followed to where it is declared, through the files between.
          const symbol = await checker.getSymbolAtLocation(node.name);
          const target = symbol && (await checker.getAliasedSymbol(symbol));
          const at = await target?.declarations[0]?.resolve();
          return at === undefined ? "other" : declared(at, next);
        }
        if (isNamespaceImport(node) || isImportClause(node)) {
          return moduleOf(node) === MODULE ? "module" : "other";
        }
        if (isVariableDeclaration(node) && node.getSourceFile().fileName === `/${DECLARED}`) {
          return "registrar";
        }
        if (isVariableDeclaration(node)) return originOf(node.initializer, next);
        if (isBindingElement(node)) {
          return member(await declared(node.parent.parent, next), keyOf(node));
        }
        return "other";
      };
      const originOf = async (
        node: Node | undefined,
        seen: ReadonlySet<Node> = new Set(),
      ): Promise<Origin> => {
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
          return member(await originOf(node.expression, seen), node.name.text);
        }
        if (isElementAccessExpression(node)) {
          return member(await originOf(node.expression, seen), literal(node.argumentExpression));
        }
        if (!isIdentifier(node)) return "other";
        const symbol = await checker.getSymbolAtLocation(node);
        const declarations = symbol?.declarations ?? [];
        // No file declares it: a global.
        if (declarations.length === 0) return REGISTRARS.has(node.text) ? "registrar" : "other";
        const at = await declarations[0]!.resolve();
        return at === undefined ? "other" : declared(at, seen);
      };

      const problems: Problem[] = [];
      const visitFile = async (file: string, source: SourceFile): Promise<void> => {
        const found: Promise<void>[] = [];
        const report = async (at: Node, origin: Promise<Origin>): Promise<void> => {
          if ((await origin) !== "registrar") return;
          const line = source.text.slice(0, at.getStart(source)).split("\n").length;
          const message =
            "a test registered with `.only`: Bun leaves the others out and passes. Remove it; for one " +
            'test alone, `bun test <file> -t "<name>"`.';
          problems.push({ file, line, message });
        };
        const visit = (node: Node): void => {
          if (isPropertyAccessExpression(node) && node.name.text === "only") {
            found.push(report(node.name, originOf(node.expression)));
          } else if (
            isElementAccessExpression(node) &&
            literal(node.argumentExpression) === "only"
          ) {
            found.push(report(node.argumentExpression, originOf(node.expression)));
          } else if (
            isBindingElement(node) &&
            isObjectBindingPattern(node.parent) &&
            keyOf(node) === "only"
          ) {
            found.push(report(node, declared(node.parent.parent, new Set())));
          }
          node.forEachChild((child) => {
            visit(child);
          });
        };
        visit(source);
        await Promise.all(found);
      };
      // Most files never say `only`.
      const suspects = Object.keys(sources).filter((name) => /\bonly\b/.test(sources[name]!));
      await Promise.all(suspects.map(async (name) => visitFile(name, await parse(name))));
      return problems.toSorted((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    },
  );
}

/** The key a binding element reads: `only` in `{ only }`, `{ only: one }` and `{ "only": one }`. */
function keyOf(node: Node): string | undefined {
  if (!isBindingElement(node)) return undefined;
  const key = node.propertyName ?? node.name;
  if (key === undefined) return undefined;
  return isIdentifier(key) ? key.text : literal(key);
}

/** Every source of the repository, a build's output apart. */
export async function readSources(root: string): Promise<Record<string, string>> {
  const names = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}").scanSync({ cwd: root, dot: true }),
  ]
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
