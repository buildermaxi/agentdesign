import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type DefaultTreeAdapterTypes, parseFragment, serialize } from "parse5";
import { compile } from "tailwindcss";

/**
 * What the tests of the exported code need (#6): the component rendered to HTML, and its classes
 * compiled by Tailwind itself. Also for `packages/server/tests/smoke/code.ts`, which puts both in Chrome.
 */

type Child = string | Rendered | null;
type Rendered = { html: string };
type Props = Record<string, unknown> | null;

/** SVG attributes React writes in camel case: the others keep their name (`viewBox`). */
const HYPHENATED =
  /^(?:(?:fill|stroke|stop|flood)[A-Z]|clip(?:Path|Rule)$|colorInterpolationFilters$)/;
const hyphens = (name: string) => name.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const escape = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

/** An element as React renders it on a server, for the names and values our code writes. */
function createElement(tag: string, props: Props, ...children: Child[]): Rendered {
  let html = `<${tag}`;
  for (const [name, value] of Object.entries(props ?? {})) {
    if (name === "style") {
      const style = Object.entries(value as Record<string, unknown>).map(([property, each]) => {
        if (typeof each !== "string") throw new Error(`${property} is no string.`);
        return `${hyphens(property)}: ${each}`;
      });
      html += ` style="${escape(style.join("; "))}"`;
      continue;
    }
    if (typeof value !== "string") throw new Error(`${name} is no string.`);
    if (name.includes("-") || name === "class") throw new Error(`React takes no \`${name}\`.`);
    const written = name === "className" ? "class" : HYPHENATED.test(name) ? hyphens(name) : name;
    html += ` ${written}="${escape(value)}"`;
  }
  const content = children.map((child) =>
    typeof child === "string" ? escape(child) : (child?.html ?? ""),
  );
  html += `>${content.join("")}`;
  return { html: tag === "img" || tag === "br" ? html : `${html}</${tag}>` };
}

const transpiler = new Bun.Transpiler({
  loader: "tsx",
  tsconfig: { compilerOptions: { jsx: "react", jsxFactory: "createElement" } },
});

/** The HTML the module's one component renders, and its name. */
export function renderComponent(code: string): { name: string; html: string } {
  const name = /^export function ([A-Z][A-Za-z0-9]*)\(\) \{\n/.exec(code)?.[1];
  if (name === undefined) throw new Error(`No component in ${code}`);
  const script = transpiler.transformSync(code).replace("export function", "return function");
  const component = new Function("createElement", script)(createElement) as () => Rendered | null;
  return { name, html: component()?.html ?? "" };
}

type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** Every element of `html` in document order, and `html` written again after `change`. */
export function rewriteHtml(html: string, change: (element: Element) => boolean | void): string {
  const root = parseFragment(html);
  const visit = (parent: ParentNode) => {
    parent.childNodes = parent.childNodes.filter((child) => {
      if (!("tagName" in child)) return true;
      if (change(child) === false) return false;
      visit(child);
      return true;
    });
  };
  visit(root);
  return serialize(root);
}

/** The classes of `html`, each once. */
export function classesOf(html: string): string[] {
  const classes = new Set<string>();
  rewriteHtml(html, ({ attrs }) => {
    const value = attrs.find(({ name }) => name === "class")?.value ?? "";
    for (const name of value.split(" ")) if (name !== "") classes.add(name);
  });
  return [...classes];
}

const TAILWIND = join(import.meta.dir, "../node_modules/tailwindcss");
const THEME = '@layer theme, base, components, utilities;@import "theme.css" layer(theme);';
const UTILITIES = '@import "utilities.css" layer(utilities);';
const PREFLIGHT = '@import "preflight.css" layer(base);';

/** The CSS Tailwind makes for `classes`, with its reset or without. */
export async function compileTailwind(
  classes: readonly string[],
  { preflight = true } = {},
): Promise<string> {
  const compiler = await compile(THEME + (preflight ? PREFLIGHT : "") + UTILITIES, {
    base: TAILWIND,
    loadStylesheet: async (id, base) => {
      const path = join(TAILWIND, id);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  });
  return compiler.build([...classes]);
}
