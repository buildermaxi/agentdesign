import { type BoundedCache, boundedCache } from "./bounded-cache.ts";
import { splitTop } from "./css-parse.ts";
import { readDeclaration, type Shorthand, SHORTHAND_LONGHANDS, type Styles } from "./css-styles.ts";
import { tokenReferences, type Tokens } from "./tokens.ts";

/**
 * Stored styles written short (#197), for what an agent reads: `export_html`, and `get_node` with
 * `compact`. The document keeps longhands only.
 */

/** A shorthand's value for its longhands' (in `SHORTHAND_LONGHANDS` order), if it can hold them. */
type Writer = (values: readonly string[]) => string | undefined;

/** One value per side, corner or axis, the repeated ones left out as in CSS. */
const sides: Writer = (values) => {
  // A token on one side only stays on its longhand, where it is seen.
  const equal = values.every((value) => value === values[0]);
  if (!equal && values.some((value) => tokenReferences(value).length > 0)) return undefined;
  const written = [...values];
  if (written.length === 4 && written[3] === written[1]) written.pop();
  if (written.length === 3 && written[2] === written[0]) written.pop();
  if (written.length === 2 && written[1] === written[0]) written.pop();
  return written.join(" ");
};

/**
 * Two facing sides of a box, only when equal: `padding-inline: 1px 2px` would name by the writing
 * direction what is stored by side, and turn over in a right-to-left page.
 */
const facing: Writer = ([start, end]) => (start === end ? start : undefined);

const radii: Writer = (corners) => {
  if (corners.every((corner) => splitTop(corner, /\s/).length === 1)) return sides(corners);
  if (sides(corners) === undefined) return undefined;
  const pairs = corners.map((corner) => splitTop(corner, /\s/));
  const horizontal = sides(pairs.map(([x]) => x as string));
  return `${horizontal} / ${sides(pairs.map(([x, y = x]) => y as string))}`;
};

/**
 * One value per part, those at the initial value the shorthand sets back left out: `border: 0` for
 * `0`, `none` and `currentcolor`. `bare` stands for them all.
 */
const parts =
  (initial: readonly string[], bare: string): Writer =>
  (values) =>
    values.filter((value, i) => value !== initial[i]).join(" ") || bare;

const line = parts(["medium", "none", "currentcolor"], "none");

const border: Writer = (values) => {
  const top = values.slice(0, 3);
  return values.every((value, i) => value === top[i % 3]) ? line(top) : undefined;
};

const gridLines: Writer = ([start, end]) => (end === "auto" ? start : `${start} / ${end}`);

const flex: Writer = ([grow, shrink, basis]) =>
  shrink === "1" && basis === "0%" ? grow : `${grow} ${shrink} ${basis}`;

const font: Writer = ([style, weight, size, height, family, numeric]) => {
  if (numeric !== "normal") return undefined;
  const before = [style, weight].filter((value) => value !== "normal");
  return [...before, height === "normal" ? size : `${size}/${height}`, family].join(" ");
};

const background: Writer = (values) => {
  const color = values.at(-1) as string;
  const lists = values.slice(0, -1).map((value) => splitTop(value, /,/));
  const count = (lists[0] as string[]).length;
  if (lists.some((list) => list.length !== count)) return undefined;
  const layers = Array.from({ length: count }, (_, i) => {
    const [image, position, size, repeat, origin, clip] = lists.map((list) => list[i] as string);
    const written: string[] = [];
    if (image !== "none") written.push(image as string);
    if (size !== "auto") written.push(`${position} / ${size}`);
    else if (position !== "0% 0%") written.push(position as string);
    if (repeat !== "repeat") written.push(repeat as string);
    if (origin === clip) written.push(origin as string);
    else if (origin !== "padding-box" || clip !== "border-box") written.push(`${origin} ${clip}`);
    if (i === count - 1 && color !== "transparent") written.push(color);
    return written.join(" ") || "none";
  });
  return layers.join(", ");
};

/**
 * The shorthands written, the widest first: a longhand goes to the first that takes it. `part` is
 * the wider shorthand another one is a part of: when the node sets all of that one and it could not
 * be written, the rest stays in longhands rather than half short, half long.
 */
const WRITERS: readonly { shorthand: Shorthand; write: Writer; part?: Shorthand }[] = [
  { shorthand: "margin", write: sides },
  { shorthand: "padding", write: sides },
  { shorthand: "inset", write: sides },
  ...(["margin", "padding", "inset"] as const).flatMap((box) => [
    { shorthand: `${box}-inline` as const, write: facing, part: box },
    { shorthand: `${box}-block` as const, write: facing, part: box },
  ]),
  { shorthand: "gap", write: sides },
  { shorthand: "overflow", write: sides },
  { shorthand: "border", write: border },
  { shorthand: "border-width", write: sides },
  { shorthand: "border-style", write: sides },
  { shorthand: "border-color", write: sides },
  { shorthand: "border-top", write: line, part: "border" },
  { shorthand: "border-right", write: line, part: "border" },
  { shorthand: "border-bottom", write: line, part: "border" },
  { shorthand: "border-left", write: line, part: "border" },
  { shorthand: "border-radius", write: radii },
  { shorthand: "outline", write: line },
  { shorthand: "flex", write: flex },
  { shorthand: "flex-flow", write: parts(["row", "nowrap"], "row") },
  { shorthand: "grid-column", write: gridLines },
  { shorthand: "grid-row", write: gridLines },
  { shorthand: "place-items", write: sides },
  { shorthand: "place-content", write: sides },
  { shorthand: "place-self", write: sides },
  { shorthand: "background", write: background },
  {
    shorthand: "text-decoration",
    write: parts(["none", "solid", "currentcolor", "auto"], "none"),
  },
  { shorthand: "font", write: font },
  { shorthand: "-webkit-text-stroke", write: parts(["0", "currentcolor"], "0") },
];

/** `stylesCompactor` for the styles of one node. */
export function compactStyles(styles: Readonly<Styles>, tokens: Tokens): Styles {
  return stylesCompactor(tokens)(styles);
}

/**
 * What writes a node's styles, stored longhands, with a shorthand in place of those it says
 * exactly: they are all there, and reading the shorthand back (`readDeclaration`, what every write
 * runs) gives the same values. A longhand no shorthand takes stays as it is. Never a document's
 * styles: for reading only.
 *
 * For one read of a document, then dropped: it remembers what it answered for values with a token,
 * and `tokens` may change in place between two reads.
 */
export function stylesCompactor(tokens: Tokens): (styles: Readonly<Styles>) => Styles {
  const withTokens = boundedCache<string | undefined>(20_000, 600);
  return (styles) => compactWith(styles, tokens, withTokens);
}

function compactWith(
  styles: Readonly<Styles>,
  tokens: Tokens,
  withTokens: BoundedCache<string | undefined>,
): Styles {
  const compact: Styles = { ...styles };
  for (const { shorthand, write, part } of WRITERS) {
    const longhands = SHORTHAND_LONGHANDS[shorthand];
    if (!hasAll(compact, longhands)) continue;
    if (part !== undefined && hasAll(styles, SHORTHAND_LONGHANDS[part])) continue;
    const values = longhands.map((longhand) => compact[longhand] as string);
    const written = shorthandFor(shorthand, write, values, tokens, withTokens);
    if (written === undefined) continue;
    for (const longhand of longhands) delete compact[longhand];
    compact[shorthand] = written;
  }
  return compact;
}

const hasAll = (styles: Readonly<Styles>, longhands: readonly string[]) =>
  longhands.every((longhand) => Object.hasOwn(styles, longhand));

/** What `shorthandFor` answers without a token: an export repeats its values node after node. */
const written = boundedCache<string | undefined>(20_000, 600);

function shorthandFor(
  shorthand: Shorthand,
  write: Writer,
  values: readonly string[],
  tokens: Tokens,
  withTokens: BoundedCache<string | undefined>,
): string | undefined {
  const compute = () => {
    const value = write(values);
    return value !== undefined && readsBack(shorthand, value, values, tokens) ? value : undefined;
  };
  // A token's type decides how a shorthand reads it, and depends on the document.
  const cache = values.some((value) => tokenReferences(value).length > 0) ? withTokens : written;
  return cache.get(JSON.stringify([shorthand, ...values]), compute);
}

/** Whether `shorthand: value` sets exactly `values`, with nothing to say about it. */
function readsBack(
  shorthand: Shorthand,
  value: string,
  values: readonly string[],
  tokens: Tokens,
): boolean {
  const read = readDeclaration({ property: shorthand, value }, tokens);
  return (
    read.diagnostics.length === 0 &&
    SHORTHAND_LONGHANDS[shorthand].every((longhand, i) => read.longhands[longhand] === values[i])
  );
}
