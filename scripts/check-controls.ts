// `bun run lint:controls`, part of `lint`: no control of the editor keeps the browser's default
// look. `renderer.css` has no reset, on purpose (the canvas is in the same page), so a raw
// `<button>`, `<input>`, `<select>` or `<textarea>` looks bevelled unless a class of its own draws
// its box: a border and a background, in a rule that always applies. The shared components do
// (`packages/ui/src/controls.tsx`); checkboxes keep the native look.
//
// The markup is read with TypeScript's own parser. Its API is marked unstable: the lockfile pins
// the version, and the tests beside this file say if an update breaks it.

import { join } from "node:path";
import type { Expression, JsxAttribute, Node } from "typescript/unstable/ast";
import {
  isConditionalExpression,
  isJsxAttribute,
  isJsxExpression,
  isJsxOpeningElement,
  isJsxSelfClosingElement,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isStringLiteral,
  isTemplateExpression,
} from "typescript/unstable/ast/is";
import { API } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

const CONTROLS = "packages/ui/src/controls.tsx";
const STYLESHEET = "packages/ui/src/renderer.css";

/** What to use in place of each raw control. */
const COMPONENTS: Readonly<Record<string, string>> = {
  button: `use <Button> (${CONTROLS})`,
  input: `use <TextInput> (${CONTROLS})`,
  select: `use <Select> (${CONTROLS})`,
  textarea: `add a shared component for it to ${CONTROLS}`,
};

export type Problem = { file: string; line: number; message: string };

/** A rule that always applies to an element with all of `classes`, and what it draws of its box. */
type BoxRule = { classes: string[]; border: boolean; background: boolean };

/**
 * The rules of `css` whose selector is made of classes alone (`.a`, `.a.b`). A state (`:hover`), an
 * ancestor, an attribute or an at-rule makes a rule apply only sometimes: it counts for nothing.
 */
export function boxRules(css: string): BoxRule[] {
  const text = css
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const rules: BoxRule[] = [];
  let at = 0;
  for (let open = text.indexOf("{"); open !== -1; open = text.indexOf("{", at)) {
    const prelude = text.slice(at, open).split(";").at(-1)!.trim();
    let depth = 1;
    let end = open + 1;
    let body = "";
    for (; end < text.length && depth > 0; end++) {
      const char = text[end]!;
      if (char === "{") {
        // A nested rule's selector is not a declaration.
        if (depth === 1) body = body.slice(0, body.lastIndexOf(";") + 1);
        depth++;
      } else if (char === "}") depth--;
      else if (depth === 1) body += char;
    }
    at = end;
    if (prelude.startsWith("@")) continue;
    const properties = new Set(body.split(";").map((one) => one.split(":")[0]!.trim()));
    const border = properties.has("border") || properties.has("border-style");
    const background = properties.has("background") || properties.has("background-color");
    // Emptied from the inside out: a comma left separates selectors, never what `:is()` lists.
    let list = prelude;
    while (/\([^()]*\)/.test(list)) list = list.replaceAll(/\([^()]*\)/g, "");
    for (const selector of list.split(",")) {
      if (!/^(\.[\w-]+)+$/.test(selector.trim())) continue;
      rules.push({ classes: selector.trim().slice(1).split("."), border, background });
    }
  }
  return rules;
}

/**
 * The classes `value` always gives, for each way a condition can go; none for what only running
 * the code would tell.
 */
function classesOf(value: Expression | JsxAttribute["initializer"]): string[][] {
  if (value === undefined) return [[]];
  if (isJsxExpression(value)) return classesOf(value.expression);
  if (isParenthesizedExpression(value)) return classesOf(value.expression);
  if (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value)) return [words(value.text)];
  if (isConditionalExpression(value)) {
    return [...classesOf(value.whenTrue), ...classesOf(value.whenFalse)];
  }
  if (isTemplateExpression(value)) {
    // A word next to a substitution is not known: `od-${kind}` is dropped, `od-a ${more}` gives one.
    const text = value.head.text + value.templateSpans.map((s) => `\0${s.literal.text}`).join("");
    return [words(text).filter((word) => !word.includes("\0"))];
  }
  return [[]];
}

function words(text: string): string[] {
  return text.split(/\s+/).filter((word) => word !== "");
}

/** What is wrong with a control of `classes`, if anything. */
function complaint(classes: readonly string[], rules: readonly BoxRule[]): string | null {
  if (classes.length === 0) return "has no class that is sure to apply";
  const named = classes.map((name) => `\`${name}\``).join(", ");
  const matching = rules.filter((rule) => rule.classes.every((name) => classes.includes(name)));
  if (matching.length === 0) return `has ${named}, with no rule of its own in ${STYLESHEET}`;
  const missing = [
    ...(matching.some((rule) => rule.border) ? [] : ["border"]),
    ...(matching.some((rule) => rule.background) ? [] : ["background"]),
  ];
  return missing.length === 0 ? null : `has ${named}, which sets no ${missing.join(" and no ")}`;
}

/** The raw controls of `sources` (TSX, by file name) that `css` leaves with the browser's look. */
export async function checkControls(
  sources: Readonly<Record<string, string>>,
  css: string,
): Promise<Problem[]> {
  const rules = boxRules(css);
  const problems: Problem[] = [];
  const names = Object.keys(sources);
  const config = {
    files: names.map((name) => `/${name}`),
    compilerOptions: { jsx: "preserve", noLib: true, noResolve: true, types: [] },
  };
  const files = Object.fromEntries(names.map((name) => [`/${name}`, sources[name]!]));
  const fs = createVirtualFileSystem({ ...files, "/tsconfig.json": JSON.stringify(config) });
  const api = new API({ cwd: "/", fs });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: ["/tsconfig.json"] });
    const program = snapshot.getProject("/tsconfig.json")?.program;
    const parsed = await Promise.all(names.map((name) => program?.getSourceFile(`/${name}`)));
    for (const [i, source] of parsed.entries()) {
      const file = names[i]!;
      if (source === undefined) throw new Error(`${file} could not be parsed.`);
      const visit = (node: Node): void => {
        if (isJsxOpeningElement(node) || isJsxSelfClosingElement(node)) {
          const tag = node.tagName.getText(source);
          const use = Object.hasOwn(COMPONENTS, tag) ? COMPONENTS[tag] : undefined;
          // A spread may replace what is written before it: only what follows the last one is sure.
          const all = [...node.attributes.properties];
          const sure = all.slice(all.findLastIndex((one) => !isJsxAttribute(one)) + 1);
          const attribute = (...wanted: string[]) =>
            sure.filter(isJsxAttribute).find((one) => wanted.includes(one.name.getText(source)))
              ?.initializer;
          const checkbox =
            tag === "input" &&
            classesOf(attribute("type")).every((type) => type.join(" ") === "checkbox");
          if (use !== undefined && !checkbox) {
            const found = classesOf(attribute("class", "className"))
              .map((classes) => complaint(classes, rules))
              .find((one) => one !== null);
            if (found !== undefined) {
              const line = source.text.slice(0, node.getStart(source)).split("\n").length;
              const message =
                `<${tag}> ${found}: it shows the browser's default look. Rather ${use}, or a ` +
                "class whose own rule sets a border and a background.";
              problems.push({ file, line, message });
            }
          }
        }
        node.forEachChild((child) => {
          visit(child);
        });
      };
      visit(source);
    }
  } finally {
    await api.close();
  }
  return problems;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const names = [...new Bun.Glob("packages/ui/src/**/*.tsx").scanSync(root)].toSorted();
  if (names.length === 0) throw new Error("No .tsx file found in packages/ui/src.");
  const read = (name: string) => Bun.file(join(root, name)).text();
  const texts = await Promise.all(names.map(read));
  const sources = Object.fromEntries(names.map((name, i) => [name, texts[i]!]));
  const problems = await checkControls(sources, await read(STYLESHEET));
  for (const { file, line, message } of problems) console.error(`${file}:${line}: ${message}`);
  if (problems.length > 0) process.exit(1);
}
