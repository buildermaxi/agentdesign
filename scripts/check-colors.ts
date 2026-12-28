// `bun run lint:colors`, part of `lint`: every color of `renderer.css` is a role of its palette
// (`--od-ui-*`), which has a light and a dark value for each. A raw color anywhere else would look
// the same in both appearances, so it is refused, unless it is meant to: in a rule that says why
// with a comment `/* Fixed colors: … */` (a design's own look, a color picker's gradients).

import { join } from "node:path";

const STYLESHEET = "packages/ui/src/renderer.css";
const ROLE = "--od-ui-";
const DARK = /^@media\s*\(\s*prefers-color-scheme:\s*dark\s*\)$/;

export type Problem = { line: number; message: string };
/** A declaration, the preludes of the blocks it is in, outermost first, and if its rule is marked. */
type Declaration = {
  property: string;
  value: string;
  line: number;
  blocks: string[];
  fixed: boolean;
};
/** The roles of the palette in each appearance, by name without their prefix. */
export type Palette = { light: Map<string, string>; dark: Map<string, string> };

/** Every declaration of `css`, in order. What is in a string is left out of its value. */
function declarations(css: string): Declaration[] {
  const found: Declaration[] = [];
  const blocks: { prelude: string; fixed: boolean }[] = [];
  let line = 1;
  let text = "";
  let start = 1;
  const end = () => {
    const colon = text.indexOf(":");
    if (colon !== -1 && blocks.length > 0) {
      found.push({
        property: text.slice(0, colon).trim(),
        value: text.slice(colon + 1).trim(),
        line: start,
        blocks: blocks.map(({ prelude }) => prelude),
        fixed: blocks.at(-1)!.fixed,
      });
    }
    text = "";
  };
  for (const [token] of css.matchAll(
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|[^{};"'/]+|\//g,
  )) {
    if (token.startsWith("/*")) {
      const rule = blocks.at(-1);
      if (rule !== undefined && /^\/\*\s*Fixed colors:\s*[^\s*]/.test(token)) rule.fixed = true;
    } else if (token === "{") {
      blocks.push({ prelude: text.replaceAll(/\s+/g, " ").trim(), fixed: false });
      text = "";
    } else if (token === ";") end();
    else if (token === "}") {
      end();
      blocks.pop();
    } else {
      if (text.trim() === "") start = line + /^\s*/.exec(token)![0].split("\n").length - 1;
      text += /^["']/.test(token) ? '""' : token;
    }
    line += token.split("\n").length - 1;
  }
  return found;
}

/** The raw colors a value writes: hexadecimal, a color function, a CSS name. */
function rawColors(value: string): string[] {
  const functions = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|light-dark)\(/gi;
  const hex = /#[0-9a-f]{3,8}\b/gi;
  // A whole word: `--od-red` and `red-ish` name no color.
  const words = value.match(/(?<![\w#-])[a-z]+(?![\w(-])/gi) ?? [];
  return [
    ...(value.match(hex) ?? []),
    ...(value.match(functions) ?? []).map((call) => `${call}…)`),
    ...words.filter((word) => {
      const name = word.toLowerCase();
      return name !== "transparent" && name !== "currentcolor" && Bun.color(name, "css") !== null;
    }),
  ];
}

/** The palette of `css`: the roles one rule declares, and again in its dark media query. */
export function readPalette(css: string): Palette {
  const palette: Palette = { light: new Map(), dark: new Map() };
  for (const { property, value, blocks } of declarations(css)) {
    if (!property.startsWith(ROLE)) continue;
    const side = blocks.length > 1 && DARK.test(blocks.at(-1)!) ? palette.dark : palette.light;
    side.set(property.slice(ROLE.length), value);
  }
  return palette;
}

/** What breaks the rules above in `css`. */
export function checkColors(css: string): Problem[] {
  const problems: Problem[] = [];
  const palette = readPalette(css);
  /** The rule that holds the palette: the first that declares a role. */
  let home: string | undefined;
  for (const { property, value, line, blocks, fixed } of declarations(css)) {
    const say = (message: string) => problems.push({ line, message });
    if (property.startsWith(ROLE)) {
      home ??= blocks[0];
      const inHome = blocks[0] === home && blocks.slice(1).every((prelude) => DARK.test(prelude));
      if (!inHome) say(`\`${property}\` is declared outside the palette's rule.`);
      const name = property.slice(ROLE.length);
      for (const side of ["light", "dark"] as const) {
        if (!palette[side].has(name)) say(`\`${property}\` has no ${side} value.`);
      }
      continue;
    }
    for (const [, name] of value.matchAll(/var\(\s*--od-ui-([\w-]+)/g)) {
      if (!palette.light.has(name!)) say(`\`${ROLE}${name}\` is no role of the palette.`);
    }
    if (fixed) continue;
    for (const color of rawColors(value)) {
      say(
        `\`${property}\` has the raw color \`${color}\`, the same in both appearances: use a role ` +
          `of the palette (\`${ROLE}…\`), or say in the rule why it never changes ` +
          "(`/* Fixed colors: … */`).",
      );
    }
  }
  return problems;
}

if (import.meta.main) {
  const problems = checkColors(await Bun.file(join(import.meta.dir, "..", STYLESHEET)).text());
  for (const { line, message } of problems) console.error(`${STYLESHEET}:${line}: ${message}`);
  if (problems.length > 0) process.exit(1);
}
