import {
  type Axis,
  type Gradient,
  type GradientStop,
  type GradientType,
  type LayoutContext,
  MVP_PROPERTIES,
  type Node,
  type NodeId,
  type NodeTag,
  parseFilters,
  parseGradient,
  parseShadows,
  parseTracks,
  parseTransforms,
  resolveToken,
  serializeFilters,
  serializeGradient,
  serializeShadows,
  serializeTracks,
  serializeTransforms,
  type FilterFunction,
  formatHex,
  parseColor,
  type Shadow,
  type SizingMode,
  sizingMode,
  sizingModes,
  type StyleDeclaration,
  type Styles,
  tokenReference,
  tokenReferences,
  type Tokens,
  type TransformFunction,
  validateStyle,
} from "@opendesign/core";

/**
 * What the properties panel shows, derived from `styles` alone (#61):
 * which sections apply to the selection, each field's value across it, and the functions that read
 * a section's state from styles and write it back. Pure: no DOM, no signal.
 */

/** A selected node, as the panel reads it. */
export type SelectedNode = {
  readonly id: NodeId;
  readonly type: Node["type"];
  readonly tag: NodeTag;
  readonly styles: Readonly<Styles>;
  /** How its parent lays it out: what its sizing modes mean. */
  readonly context: LayoutContext;
};

/**
 * A property across the selection. `value` is the stored value; when it is a token reference,
 * `token` names the token and `resolved` is its value (`null` if the token is gone). A value that
 * names tokens as only part of it (`calc(var(--s) * 2)`) is text like any other: `token` is `null`.
 */
export type FieldValue =
  | { readonly kind: "unset" }
  | { readonly kind: "mixed" }
  | {
      readonly kind: "value";
      readonly value: string;
      readonly token: string | null;
      readonly resolved: string | null;
    };

const UNSET: FieldValue = { kind: "unset" };
const MIXED: FieldValue = { kind: "mixed" };

/** The value of `property` on every node of `styles`, or `mixed` when they differ. */
export function readField(
  styles: readonly Readonly<Styles>[],
  property: string,
  tokens: Readonly<Tokens>,
): FieldValue {
  let first: string | undefined;
  for (let i = 0; i < styles.length; i++) {
    const own = styles[i] as Readonly<Styles>;
    const value = Object.hasOwn(own, property) ? own[property] : undefined;
    if (i === 0) first = value;
    else if (value !== first) return MIXED;
  }
  if (first === undefined) return UNSET;
  const token = tokenReference(first) ?? null;
  const resolved = token === null ? null : resolveToken(tokens as Tokens, token);
  return {
    kind: "value",
    value: first,
    token,
    resolved: resolved === null ? null : resolved.ok ? resolved.value : null,
  };
}

/** Whether a field's value names tokens as only part of it: shown and edited as text (#160). */
export function isPartial(field: FieldValue): boolean {
  return field.kind === "value" && field.token === null && tokenReferences(field.value).length > 0;
}

/** The literal a field shows: a token's resolved value, or the value itself. */
export function literalOf(field: FieldValue): string | null {
  if (field.kind !== "value") return null;
  return field.token === null ? field.value : field.resolved;
}

/**
 * The fitting tokens already found, by token collection (its `items`, a new object on each change)
 * and property. Keyed by the items, not the collection: the same tokens with another mode first
 * (`tokensInMode`, a new object on each call) fit the same properties, since a style must hold in
 * every mode.
 */
const FITTING = new WeakMap<Readonly<Tokens["items"]>, Map<string, readonly string[]>>();

/**
 * The tokens `property` may refer to: those whose value it accepts, by name. Found once per
 * property for a given collection: the panel asks on every render of every control.
 */
export function fittingTokens(property: string, tokens: Readonly<Tokens>): readonly string[] {
  let found = FITTING.get(tokens.items);
  if (found === undefined) {
    found = new Map();
    FITTING.set(tokens.items, found);
  }
  let names = found.get(property);
  if (names === undefined) {
    names = Object.keys(tokens.items)
      .toSorted()
      .filter((name) => validateStyle(property, `var(${name})`, tokens as Tokens).ok);
    found.set(property, names);
  }
  return names;
}

/** The panel's sections, in the order they show for a frame or nodes of several types. */
export const SECTIONS = [
  "node",
  "layout",
  "size",
  "appearance",
  "typography",
  "image",
  "transform",
  "effects",
] as const;
export type SectionId = (typeof SECTIONS)[number];

export const SIDES = ["top", "right", "bottom", "left"] as const;
export type Side = (typeof SIDES)[number];
export const CORNERS = ["top-left", "top-right", "bottom-right", "bottom-left"] as const;
export type Corner = (typeof CORNERS)[number];

export const PADDING = SIDES.map((side) => `padding-${side}`) as readonly string[];
export const RADIUS = CORNERS.map((corner) => `border-${corner}-radius`) as readonly string[];
export const BORDER_PARTS = ["width", "style", "color"] as const;
export type BorderPart = (typeof BORDER_PARTS)[number];
export const borderProperty = (side: Side, part: BorderPart) => `border-${side}-${part}`;
export const BORDER = SIDES.flatMap((side) =>
  BORDER_PARTS.map((part) => borderProperty(side, part)),
);

/** The track lists of a grid, and where an item stands in one, a pair of lines per axis. */
export const TRACKS = ["grid-template-columns", "grid-template-rows"] as const;
export const GRID_LINES = [
  "grid-column-start",
  "grid-column-end",
  "grid-row-start",
  "grid-row-end",
] as const;

/** The styles each section has controls for; what no shown section claims is a raw declaration. */
export const SECTION_PROPERTIES: Readonly<Record<SectionId, readonly string[]>> = {
  node: [],
  layout: [
    "display",
    "flex-direction",
    "flex-wrap",
    ...TRACKS,
    "grid-auto-flow",
    "grid-auto-columns",
    "grid-auto-rows",
    "justify-content",
    "align-items",
    "justify-items",
    "align-content",
    "row-gap",
    "column-gap",
    ...PADDING,
    ...GRID_LINES,
    "justify-self",
    "align-self",
  ],
  size: [
    "width",
    "height",
    "min-width",
    "max-width",
    "min-height",
    "max-height",
    "position",
    "top",
    "right",
    "bottom",
    "left",
  ],
  appearance: [
    "background-color",
    "background-image",
    "opacity",
    ...BORDER,
    ...RADIUS,
    "box-shadow",
  ],
  typography: [
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "line-height",
    "letter-spacing",
    "text-align",
    "color",
  ],
  image: ["object-fit", "object-position"],
  transform: ["transform", "transform-origin"],
  effects: ["filter", "backdrop-filter"],
};

/** Whether a grid places `node` in its cells. */
export const inGrid = (node: SelectedNode): boolean => node.context.kind === "grid";

/** Whether `section` applies to `nodes` (a non-empty selection). */
export function sectionApplies(section: SectionId, nodes: readonly SelectedNode[]): boolean {
  if (nodes.length === 0) return false;
  const sets = (property: string) => nodes.some((node) => Object.hasOwn(node.styles, property));
  const claims = () => SECTION_PROPERTIES[section].some(sets);
  switch (section) {
    case "node":
    case "size":
    case "appearance":
    case "transform":
    case "effects":
      return true;
    case "layout":
      // Any item of a grid has a place in it.
      return nodes.some((node) => node.type === "Frame" || inGrid(node)) || claims();
    case "typography":
      return nodes.some((node) => node.type === "Text") || claims();
    case "image":
      return nodes.every((node) => node.type === "Image");
  }
}

/**
 * The sections shown for `nodes`, in order: what a type is selected for comes right after the node
 * (a text's typography, an image's fit).
 */
export function shownSections(nodes: readonly SelectedNode[]): SectionId[] {
  const only = (type: Node["type"]) => nodes.every((node) => node.type === type);
  const first: SectionId | null = only("Text") ? "typography" : only("Image") ? "image" : null;
  const order =
    first === null
      ? SECTIONS
      : (["node", first, ...SECTIONS.filter((one) => one !== "node" && one !== first)] as const);
  return order.filter((section) => sectionApplies(section, nodes));
}

/**
 * The properties some selected node sets that no shown section has a control for, sorted: they
 * are listed as raw declarations, so nothing a node carries is invisible.
 */
export function rawProperties(nodes: readonly SelectedNode[]): string[] {
  const claimed = new Set(shownSections(nodes).flatMap((section) => SECTION_PROPERTIES[section]));
  const found = new Set<string>();
  for (const node of nodes) {
    for (const property of Object.keys(node.styles))
      if (!claimed.has(property)) found.add(property);
  }
  return [...found].toSorted();
}

/** Every property the panel shows for `nodes`: in a section's control or as a raw declaration. */
export function shownProperties(nodes: readonly SelectedNode[]): Set<string> {
  const shown = new Set(rawProperties(nodes));
  for (const section of shownSections(nodes)) {
    for (const property of SECTION_PROPERTIES[section]) shown.add(property);
  }
  return shown;
}

/** Each property's declaration: what one edit writes to every selected node. */
export function declarations(values: Readonly<Record<string, string | null>>): StyleDeclaration[] {
  return Object.entries(values).map(([property, value]) => ({ property, value }));
}

/** The literal value of token `name` in the first mode of `tokens` (or in `mode`), aliases followed. */
export function resolvedValue(tokens: Readonly<Tokens>, name: string, mode?: string): string {
  const resolved = resolveToken(tokens as Tokens, name, mode);
  return resolved.ok ? resolved.value : "";
}

// --- Section state, read from styles and written back -------------------------------------------

/** Four values, each `null` when unset: the sides of the padding, the corners of the radius. */
export type Quad = readonly [string | null, string | null, string | null, string | null];

/** How a padding or a radius is edited: one value, two (vertical and horizontal), or four. */
export type QuadMode = "one" | "two" | "four";

/** The mode that shows `quad` with no loss: four when nothing simpler does. */
export function quadMode(quad: Quad): QuadMode {
  const [a, b, c, d] = quad;
  if (a === b && a === c && a === d) return "one";
  if (a === c && b === d) return "two";
  return "four";
}

/** The four values of `properties` in `styles`. */
export function readQuad(styles: Readonly<Styles>, properties: readonly string[]): Quad {
  return properties.map((property) =>
    Object.hasOwn(styles, property) ? (styles[property] as string) : null,
  ) as unknown as Quad;
}

/** `quad` written to `properties`: an unset value is a removal. */
export function writeQuad(
  properties: readonly string[],
  quad: Quad,
): Record<string, string | null> {
  return Object.fromEntries(properties.map((property, i) => [property, quad[i] ?? null]));
}

/** The values of a padding or radius control in `mode`, from the quad: what its fields show. */
export function quadFields(quad: Quad, mode: QuadMode): (string | null)[] {
  if (mode === "one") return [quad[0]];
  if (mode === "two") return [quad[0], quad[1]];
  return [...quad];
}

/**
 * The properties field `index` of a control in `mode` stands for, of the four `properties`: the
 * only ones an edit of that field writes, so a side it does not show is never touched.
 */
export function quadTargets(
  properties: readonly string[],
  mode: QuadMode,
  index: number,
): string[] {
  if (mode === "one") return [...properties];
  if (mode === "two") return properties.filter((_, i) => i % 2 === index);
  const one = properties[index];
  return one === undefined ? [] : [one];
}

/** Whether `mode` shows the four `properties` of every node of `styles` with no loss. */
export function quadFits(
  styles: readonly Readonly<Styles>[],
  properties: readonly string[],
  mode: QuadMode,
): boolean {
  if (mode === "four") return true;
  return styles.every((own) => {
    const simplest = quadMode(readQuad(own, properties));
    return simplest === "one" || simplest === mode;
  });
}

/** The quad a control in `mode` writes for its field values. */
export function quadFromFields(fields: readonly (string | null)[], mode: QuadMode): Quad {
  if (mode === "one")
    return [fields[0] ?? null, fields[0] ?? null, fields[0] ?? null, fields[0] ?? null];
  if (mode === "two") {
    const [vertical = null, horizontal = null] = fields;
    return [vertical, horizontal, vertical, horizontal];
  }
  const [a = null, b = null, c = null, d = null] = fields;
  return [a, b, c, d];
}

/** A list control's state: the items, or the raw value when it is no literal list (it names a token). */
export type ListState<T> =
  | { readonly kind: "none" }
  | { readonly kind: "list"; readonly items: readonly T[] }
  | { readonly kind: "raw"; readonly value: string };

function readList<T>(
  styles: Readonly<Styles>,
  property: string,
  parse: (value: string) => readonly T[] | null,
): ListState<T> {
  const value = Object.hasOwn(styles, property) ? styles[property] : undefined;
  if (value === undefined) return { kind: "none" };
  const items = parse(value);
  return items === null ? { kind: "raw", value } : { kind: "list", items };
}

export const readShadowList = (styles: Readonly<Styles>): ListState<Shadow> =>
  readList(styles, "box-shadow", parseShadows);

export const readFilterList = (
  styles: Readonly<Styles>,
  property: "filter" | "backdrop-filter",
): ListState<FilterFunction> => readList(styles, property, parseFilters);

export const readTransformList = (styles: Readonly<Styles>): ListState<TransformFunction> =>
  readList(styles, "transform", parseTransforms);

export const readTrackList = (
  styles: Readonly<Styles>,
  property: (typeof TRACKS)[number],
): ListState<string> => readList(styles, property, parseTracks);

/** `background-image` as the one gradient it is, or none: anything else (an image, layers) is raw. */
export const readGradient = (styles: Readonly<Styles>): ListState<Gradient> =>
  readList(styles, "background-image", (value) => {
    if (value === "none") return [];
    const gradient = parseGradient(value);
    return gradient === null ? null : [gradient];
  });

export const writeGradient = ([gradient]: readonly Gradient[]): string =>
  gradient === undefined ? "none" : serializeGradient(gradient);

/**
 * Where item `index` of `shown`, the list an edit was started on, is in `latest`, the list as it is
 * when the edit commits. Lists of one length are taken item for item. In another, the item and all
 * that stands on one side of it are unchanged; or it changed itself, but the list only grew after
 * it. Else `null`: the item went, or which one it is now is a guess.
 */
export function locate<T>(shown: readonly T[], latest: readonly T[], index: number): number | null {
  if (index >= shown.length) return null;
  if (shown.length === latest.length) return index;
  const same = (a: readonly T[], b: readonly T[]) => JSON.stringify(a) === JSON.stringify(b);
  if (same(shown.slice(0, index + 1), latest.slice(0, index + 1))) return index;
  const moved = index + latest.length - shown.length;
  if (moved >= 0 && same(shown.slice(index), latest.slice(moved))) return moved;
  const grew = latest.length > shown.length;
  return grew && same(shown.slice(0, index), latest.slice(0, index)) ? index : null;
}

/** The track Add writes: a share of the room, with a least size where the grid repeats to fit. */
export function newTrack(tracks: readonly string[]): string {
  // Beside `repeat(auto-fill, …)`, CSS wants every track to have a length to count with.
  return tracks.some((track) => /^repeat\(auto-fi(?:ll|t),/.test(track)) ? "minmax(0,1fr)" : "1fr";
}

function writeList<T>(state: ListState<T>, serialize: (items: readonly T[]) => string) {
  return state.kind === "none" ? null : state.kind === "raw" ? state.value : serialize(state.items);
}

/** A section's state: what its controls show, read from one node's styles. */
export type SectionState = {
  /** The properties shown one value each. */
  fields: Readonly<Record<string, string | null>>;
  /** Padding, radius: four values. */
  quads: Readonly<Record<string, Quad>>;
  tracks: Readonly<Record<string, ListState<string>>>;
  gradient: ListState<Gradient> | null;
  shadows: ListState<Shadow> | null;
  transform: ListState<TransformFunction> | null;
  filters: Readonly<Record<string, ListState<FilterFunction>>>;
};

const SINGLE_FIELDS: Readonly<Record<SectionId, readonly string[]>> = {
  ...SECTION_PROPERTIES,
  layout: SECTION_PROPERTIES.layout.filter(
    (property) => !PADDING.includes(property) && !(TRACKS as readonly string[]).includes(property),
  ),
  appearance: ["background-color", "opacity", ...BORDER],
  transform: ["transform-origin"],
  effects: [],
};

/** Reads `section`'s state from `styles`. */
export function readSection(section: SectionId, styles: Readonly<Styles>): SectionState {
  const fields: Record<string, string | null> = {};
  for (const property of SINGLE_FIELDS[section]) {
    fields[property] = Object.hasOwn(styles, property) ? (styles[property] as string) : null;
  }
  const quads: Record<string, Quad> = {};
  if (section === "layout") quads.padding = readQuad(styles, PADDING);
  if (section === "appearance") quads.radius = readQuad(styles, RADIUS);
  const tracks: Record<string, ListState<string>> = {};
  if (section === "layout") {
    for (const property of TRACKS) tracks[property] = readTrackList(styles, property);
  }
  const filters: Record<string, ListState<FilterFunction>> = {};
  if (section === "effects") {
    filters.filter = readFilterList(styles, "filter");
    filters["backdrop-filter"] = readFilterList(styles, "backdrop-filter");
  }
  return {
    fields,
    quads,
    tracks,
    gradient: section === "appearance" ? readGradient(styles) : null,
    shadows: section === "appearance" ? readShadowList(styles) : null,
    transform: section === "transform" ? readTransformList(styles) : null,
    filters,
  };
}

/** Writes `state` back as the styles of its section: the properties it sets, and only those. */
export function writeSection(section: SectionId, state: SectionState): Styles {
  const out: Record<string, string | null> = { ...state.fields };
  if (state.quads.padding !== undefined)
    Object.assign(out, writeQuad(PADDING, state.quads.padding));
  if (state.quads.radius !== undefined) Object.assign(out, writeQuad(RADIUS, state.quads.radius));
  if (state.shadows !== null) out["box-shadow"] = writeList(state.shadows, serializeShadows);
  if (state.gradient !== null) out["background-image"] = writeList(state.gradient, writeGradient);
  if (state.transform !== null) out.transform = writeList(state.transform, serializeTransforms);
  for (const [property, list] of Object.entries(state.tracks)) {
    out[property] = writeList(list, serializeTracks);
  }
  for (const [property, list] of Object.entries(state.filters)) {
    out[property] = writeList(list, serializeFilters);
  }
  const styles: Styles = {};
  for (const property of SECTION_PROPERTIES[section]) {
    const value = out[property];
    if (value !== null && value !== undefined) styles[property] = value;
  }
  return styles;
}

// --- What applies when a property is unset ------------------------------------------------------

/**
 * What CSS gives a property no style sets: what a field shows for a node the canvas does not hold.
 * Nothing for a property that inherits (the Typography ones): only the canvas knows.
 */
const INITIAL: Readonly<Record<string, string>> = {
  "flex-direction": "row",
  "flex-wrap": "nowrap",
  "justify-content": "normal",
  "align-items": "normal",
  "align-content": "normal",
  "grid-auto-flow": "row",
  "grid-auto-columns": "auto",
  "grid-auto-rows": "auto",
  "justify-items": "normal",
  ...Object.fromEntries(GRID_LINES.map((property) => [property, "auto"])),
  "justify-self": "auto",
  "align-self": "auto",
  "row-gap": "normal",
  "column-gap": "normal",
  ...Object.fromEntries(PADDING.map((property) => [property, "0px"])),
  width: "auto",
  height: "auto",
  "min-width": "auto",
  "min-height": "auto",
  "max-width": "none",
  "max-height": "none",
  position: "static",
  ...Object.fromEntries(SIDES.map((side) => [side, "auto"])),
  "background-color": "rgba(0, 0, 0, 0)",
  opacity: "1",
  ...Object.fromEntries(
    SIDES.flatMap((side) => [
      [borderProperty(side, "width"), "0px"],
      [borderProperty(side, "style"), "none"],
    ]),
  ),
  ...Object.fromEntries(RADIUS.map((property) => [property, "0px"])),
  "object-fit": "fill",
  "object-position": "50% 50%",
  "transform-origin": "50% 50%",
};

/** Chrome computes these as laid out, in pixels that change with what is around the node. */
const LAID_OUT: ReadonlySet<string> = new Set(["width", "height", ...SIDES, "transform-origin"]);

/**
 * The value of `property` that applies to a node that does not set it: inherited, the browser's for
 * its tag or CSS's own, as the canvas computes it (`computed`, `null` for a node it does not hold).
 * Empty when neither says. `computed` is called only for a value that is used: reading one of
 * `LAID_OUT` would make Chrome lay the canvas out.
 */
export function unsetValue(property: string, computed: () => string | null): string {
  const value = (LAID_OUT.has(property) ? null : computed()) || (INITIAL[property] ?? "");
  // The panel's buttons say left and right: the editor lays text out from left to right.
  if (property === "text-align") return { start: "left", end: "right" }[value] ?? value;
  return value;
}

/** An unset value as a field shows it: an opacity in percent, a color in hexadecimal, a bare 0. */
export function unsetText(property: string, value: string): string {
  if (property === "opacity" && /^[\d.]+$/.test(value)) {
    return `${Number((Number(value) * 100).toFixed(2))}%`;
  }
  if (COLOR_PROPERTIES.has(property)) {
    const color = parseColor(value);
    if (color === null) return value;
    return color.a === 0 ? "none" : formatHex(color);
  }
  if (value === "0px" || (value === "normal" && property.endsWith("-gap"))) return "0";
  return value;
}

// --- Layout -------------------------------------------------------------------------------------

/** How a flex or grid container lays its children out: what its alignment and gaps mean. */
export type Container =
  | { readonly kind: "grid" }
  | {
      readonly kind: "flex";
      /** The main axis. */
      readonly axis: Axis;
      /** From the end: `row-reverse`, `column-reverse`. */
      readonly reversed: boolean;
      readonly wraps: boolean;
      /** The lines stack from the end: `wrap-reverse`. */
      readonly wrapReversed: boolean;
    };

/** `styles` as a container, `null` when they make none. */
export function readContainer(
  styles: Readonly<Styles>,
  tokens: Readonly<Tokens>,
): Container | null {
  const value = (property: string) => literalOf(readField([styles], property, tokens));
  const display = value("display");
  if (display === "grid" || display === "inline-grid") return { kind: "grid" };
  if (display !== "flex" && display !== "inline-flex") return null;
  const direction = value("flex-direction") ?? "row";
  const wrap = value("flex-wrap") ?? "nowrap";
  return {
    kind: "flex",
    axis: direction.startsWith("column") ? "y" : "x",
    reversed: direction.endsWith("-reverse"),
    wraps: wrap !== "nowrap",
    wrapReversed: wrap === "wrap-reverse",
  };
}

/** The container every node of `nodes` is, `null` when one is none or they differ. */
export function sharedContainer(
  nodes: readonly SelectedNode[],
  tokens: Readonly<Tokens>,
): Container | null {
  let shared: Container | null = null;
  for (const [i, node] of nodes.entries()) {
    const own = readContainer(node.styles, tokens);
    if (own === null) return null;
    if (i > 0 && JSON.stringify(own) !== JSON.stringify(shared)) return null;
    shared = own;
  }
  return shared;
}

/**
 * Where children go on one axis of the 3×3 grid: its start, middle or end as seen on the canvas,
 * `all` when they take the whole axis (stretched, or spread out), `null` for what the grid does not
 * say (`baseline`).
 */
export type Place = 0 | 1 | 2 | "all" | null;
export type AlignmentCell = { readonly x: Place; readonly y: Place };

const flip = (place: Place, reversed: boolean): Place =>
  reversed && (place === 0 || place === 2) ? ((2 - place) as Place) : place;

function placeOf(value: string, reversed: boolean, normal: Place): Place {
  switch (value) {
    case "normal":
      return normal;
    case "flex-start":
      return flip(0, reversed);
    case "flex-end":
      return flip(2, reversed);
    case "start":
    case "left":
      return 0;
    case "center":
      return 1;
    case "end":
    case "right":
      return 2;
    case "stretch":
    case "space-between":
    case "space-around":
    case "space-evenly":
      return "all";
    default:
      return null;
  }
}

/** Where `justify-content` and `align-items` put the children of `container`. */
export function alignmentCell(container: Container, justify: string, align: string): AlignmentCell {
  if (container.kind === "grid") {
    return { x: placeOf(justify, false, "all"), y: placeOf(align, false, "all") };
  }
  const start = flip(0, container.reversed);
  const sideways = justify === "left" || justify === "right";
  const along =
    // A flex container does not stretch along its main axis: `stretch` there is its start.
    justify === "stretch"
      ? start
      : // Down a column, `left` and `right` are `start`: the top, even in `column-reverse`.
        placeOf(sideways && container.axis === "y" ? "start" : justify, container.reversed, start);
  const across = placeOf(align, container.wrapReversed, "all");
  return container.axis === "x" ? { x: along, y: across } : { x: across, y: along };
}

/** The declarations that put the children of `container` at a cell of the grid. */
export function alignmentValues(
  container: Container,
  x: 0 | 1 | 2,
  y: 0 | 1 | 2,
): { "justify-content": string; "align-items": string } {
  if (container.kind === "grid") {
    const names = ["start", "center", "end"] as const;
    return { "justify-content": names[x], "align-items": names[y] };
  }
  const names = ["flex-start", "center", "flex-end"] as const;
  const name = (place: 0 | 1 | 2, reversed: boolean) => names[flip(place, reversed) as 0 | 1 | 2];
  const [main, cross] = container.axis === "x" ? [x, y] : [y, x];
  return {
    "justify-content": name(main, container.reversed),
    "align-items": name(cross, container.wrapReversed),
  };
}

/** A gap field: the properties it writes, the one it shows first, and which way it goes if said. */
export type GapField = { readonly properties: readonly string[]; readonly axis: Axis | null };

/**
 * The gap fields of `nodes`. A flex container on one line has gaps along its main axis only: one
 * field, which writes the other gap too, as a `gap` shorthand does: the gap stays when the
 * direction turns. Both show when both count (a grid, a container that wraps, containers of
 * different kinds) or when the one that does not count holds another value.
 */
export function gapFields(
  nodes: readonly SelectedNode[],
  tokens: Readonly<Tokens>,
): readonly GapField[] {
  const containers = nodes.map((node) => readContainer(node.styles, tokens));
  const set = (property: string) => nodes.some((node) => Object.hasOwn(node.styles, property));
  if (!containers.some((one) => one !== null) && !set("column-gap") && !set("row-gap")) return [];
  const both: readonly GapField[] = [
    { properties: ["column-gap"], axis: "x" },
    { properties: ["row-gap"], axis: "y" },
  ];
  const [first] = containers;
  if (first?.kind !== "flex") return both;
  const single = containers.every(
    (one) => one?.kind === "flex" && !one.wraps && one.axis === first.axis,
  );
  if (!single) return both;
  const [main, cross] =
    first.axis === "x"
      ? (["column-gap", "row-gap"] as const)
      : (["row-gap", "column-gap"] as const);
  const same = !set(cross) || nodes.every(({ styles }) => styles[main] === styles[cross]);
  return same ? [{ properties: [main, cross], axis: null }] : both;
}

// --- Size ---------------------------------------------------------------------------------------

/** A node's sizing mode on `axis` across the selection, and the modes all of them offer. */
export function readSizing(
  nodes: readonly SelectedNode[],
  axis: Axis,
  tokens: Readonly<Tokens>,
): { mode: SizingMode | "mixed" | null; modes: SizingMode[] } {
  let mode: SizingMode | "mixed" | null = null;
  let modes: SizingMode[] | null = null;
  for (const node of nodes) {
    const offered = sizingModes(node.context, axis);
    modes = modes === null ? [...offered] : modes.filter((one) => offered.includes(one));
    const own =
      offered.length === 0 ? null : sizingMode(node, node.context, axis, tokens as Tokens);
    mode = mode === null ? own : mode === own ? mode : "mixed";
  }
  return { mode, modes: modes ?? [] };
}

// --- Gradients ----------------------------------------------------------------------------------

/** What Add writes: from white to black, down. */
export const NEW_GRADIENT: Gradient = {
  type: "linear",
  angle: "180deg",
  shape: null,
  size: null,
  position: null,
  interpolation: null,
  order: ["angle"],
  stops: [
    { color: "#ffffff", position: "0%" },
    { color: "#000000", position: "100%" },
  ],
};

/** The angle of each side a linear gradient may go to. A corner's depends on the box. */
const SIDE_ANGLES: Readonly<Record<string, string>> = {
  "to top": "0deg",
  "to right": "90deg",
  "to bottom": "180deg",
  "to left": "270deg",
};

/**
 * The angle a gradient is drawn at, as a number: its own, a side's, or CSS's when it says none.
 * `null` for a corner or a `calc()`, whose angle is not known here.
 */
export function gradientAngle({ type, angle }: Gradient): Numeric | null {
  if (angle === null) return { value: type === "linear" ? 180 : 0, unit: "deg" };
  return withUnit(readNumeric(SIDE_ANGLES[angle] ?? angle), "deg");
}

/** How many degrees are in one of each unit. */
const DEGREES: Readonly<Record<string, number>> = {
  deg: 1,
  grad: 0.9,
  rad: 180 / Math.PI,
  turn: 360,
};

/** A stop's position as a share of the turn or of the line, `null` when it is no angle nor one. */
function turnShare(position: string): string | null {
  const own = readNumeric(position);
  if (own === null) return null;
  if (own.unit === "%" || (own.unit === "" && own.value === 0)) return position;
  const degrees = DEGREES[own.unit];
  return degrees === undefined ? null : `${Number(((own.value * degrees) / 3.6).toFixed(2))}%`;
}

/**
 * `gradient` drawn as another type, with its colors: what the new type has no place for goes. A
 * conic gradient's stops are angles where the others' are lengths: angles become percentages, and a
 * length or a `calc()` goes, its stop left to be spread evenly if it had no other position.
 */
export function retypeGradient(gradient: Gradient, type: GradientType): Gradient {
  if (type === gradient.type) return gradient;
  const stops =
    type !== "conic" && gradient.type !== "conic"
      ? gradient.stops
      : gradient.stops.map(({ color, position }) => {
          const parts = components(position).flatMap((part) => turnShare(part) ?? []);
          return { color, position: parts.length === 0 ? null : parts.join(" ") };
        });
  // `to right` is a linear gradient's alone.
  const angle = gradient.angle?.startsWith("to ") === true ? null : gradient.angle;
  return { ...gradient, type, angle, stops: settleStops(stops) };
}

/** The values side by side in a part of a gradient: `calc(1px + 2px) 30%` is two. */
function components(text: string | null): string[] {
  const found: string[] = [];
  let depth = 0;
  for (const piece of text?.split(" ") ?? []) {
    if (depth === 0) found.push(piece);
    else found.push(`${found.pop()} ${piece}`);
    for (const char of piece) depth += char === "(" ? 1 : char === ")" ? -1 : 0;
  }
  return found;
}

const isExtent = (size: string) => /^(?:closest|farthest)-/.test(size);

/** Whether a radial gradient that says no shape is a circle: one size is a radius. */
export const roundGradient = ({ size }: Gradient): boolean =>
  size !== null && !isExtent(size) && components(size).length === 1;

/**
 * Why a radial gradient cannot have both `shape` and `size`, `null` when it can: a browser drops the
 * whole gradient for it, which `core` does not check.
 */
export function sizeProblem(shape: string | null, size: string | null): string | null {
  if (shape === null || size === null || isExtent(size)) return null;
  const count = components(size).length;
  if (shape === "circle" && count !== 1) return "A circle has one size, its radius: `20px`.";
  if (shape === "ellipse" && count !== 2) {
    return "An ellipse has two sizes, its horizontal and vertical radii: `20px 30%`.";
  }
  return null;
}

/** A radial gradient in another shape, without a size that shape does not take. */
export function reshapeGradient(gradient: Gradient, shape: string | null): Gradient {
  const { size } = gradient;
  return { ...gradient, shape, size: sizeProblem(shape, size) === null ? size : null };
}

/** `stops` without its entry `index`, nor a midpoint that no longer stands between two colors. */
export function removeStop(stops: readonly GradientStop[], index: number): GradientStop[] {
  return settleStops(stops.filter((_, i) => i !== index));
}

function settleStops(stops: readonly GradientStop[]): GradientStop[] {
  const kept: GradientStop[] = [];
  for (const stop of stops) {
    const midpoint = stop.color === null;
    if (midpoint && (stop.position === null || (kept.at(-1)?.color ?? null) === null)) continue;
    kept.push(stop);
  }
  if (kept.at(-1)?.color === null) kept.pop();
  return kept;
}

/**
 * `stops` with one more between the last two, halfway in place and in color: it shows at once where
 * it is. With no halfway to tell (a length and a percentage), it is left to be spread evenly, and
 * with no color to mix (`currentcolor`) it takes the last one.
 */
export function addStop(stops: readonly GradientStop[]): GradientStop[] {
  const last = stops.at(-1);
  const before = stops.at(-2);
  if (last === undefined || before === undefined) {
    return [...stops, { color: last?.color ?? "#000000", position: null }];
  }
  const from = components(before.position).at(-1) ?? (stops.length === 2 ? "0%" : null);
  const colored = stops.slice(0, -1).findLast(({ color }) => color !== null);
  const added = {
    color: mixed(colored?.color ?? null, last.color) ?? last.color,
    position: halfway(from, components(last.position)[0] ?? "100%"),
  };
  return [...stops.slice(0, -1), added, last];
}

/** The position between two in one unit, `null` when there is none to tell. */
function halfway(from: string | null, to: string): string | null {
  const end = readNumeric(to);
  const start = withUnit(readNumeric(from), end?.unit ?? "");
  const until = withUnit(end, start?.unit ?? "");
  if (start === null || until === null || start.unit !== until.unit) return null;
  return `${Number(((start.value + until.value) / 2).toFixed(2))}${start.unit}`;
}

/** The sRGB color between two, as a gradient mixes them: each counts for its alpha. */
function mixed(one: string | null, other: string | null): string | null {
  const a = one === null ? null : parseColor(one);
  const b = other === null ? null : parseColor(other);
  if (a === null || b === null) return null;
  const share = a.a + b.a === 0 ? 0.5 : a.a / (a.a + b.a);
  const channel = (key: "r" | "g" | "b") => a[key] * share + b[key] * (1 - share);
  return formatHex({
    r: channel("r"),
    g: channel("g"),
    b: channel("b"),
    a: (a.a + b.a) / 2,
  });
}

// --- Scrubbing ----------------------------------------------------------------------------------

/** A number with its unit, as a scrub reads it: `12px`, `1.5`, `50%`. */
export type Numeric = { value: number; unit: string };

const NUMERIC = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/;

/** The number of a literal value, `null` for anything else (a keyword, `calc()`, a token). */
export function readNumeric(value: string | null): Numeric | null {
  if (value === null) return null;
  const match = NUMERIC.exec(value.trim());
  return match === null ? null : { value: Number(match[1]), unit: match[2] ?? "" };
}

/** `value` in `unit` when it was written as a bare `0`, which stands for any. */
function withUnit(value: Numeric | null, unit: string): Numeric | null {
  return value?.unit === "" && value.value === 0 ? { value: 0, unit } : value;
}

/**
 * The number of one part of a value (a stop's position, a function's argument), as a scrub reads it:
 * a bare `0` in `unit`, the one the part takes. `null` when it is no plain number.
 */
export function readPart(value: string | null, unit: string): Numeric | null {
  return withUnit(readNumeric(value), unit);
}

/** Properties a scrub stops at 0: CSS refuses a negative value there. */
const NON_NEGATIVE: ReadonlySet<string> = new Set([
  ...PADDING,
  ...RADIUS,
  ...SIDES.map((side) => borderProperty(side, "width")),
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "row-gap",
  "column-gap",
  "grid-auto-columns",
  "grid-auto-rows",
  "font-size",
  "line-height",
  "opacity",
]);

/** The lines of a grid: whole numbers, counted from 1, or from the end from -1. There is no 0. */
const LINES: ReadonlySet<string> = new Set(GRID_LINES);

/** The scrubbed properties a bare number is valid for. */
const UNITLESS: ReadonlySet<string> = new Set([
  "opacity",
  "line-height",
  "font-weight",
  ...GRID_LINES,
]);

/** How much one pixel of pointer travel changes a property, before Shift (×10). */
export function scrubStep(property: string, unit: string): number {
  if (property === "opacity") return unit === "%" ? 1 : 0.01;
  if (LINES.has(property)) return 0.1;
  if (unit === "em" || unit === "rem" || unit === "fr" || unit === "rad") return 0.05;
  if (unit === "turn") return 0.01;
  if (unit === "" && property !== "font-weight") return 0.05;
  return 1;
}

/**
 * The value a scrub that started at `start` gives after `delta` pointer pixels: in its unit (`px`
 * for a length that had none, unset or a bare `0`), rounded to its step, never below 0 where CSS
 * refuses it, and never above 1 (or 100%) for `opacity`, which starts at 1 when unset.
 */
export function scrubValue(property: string, start: Numeric | null, delta: number, big: boolean) {
  const unitless = UNITLESS.has(property);
  const from =
    start === null
      ? { value: UNSET_START[property] ?? 0, unit: unitless ? "" : "px" }
      : // A length written as a bare `0` scrubs in pixels: any other bare number is invalid there.
        start.unit === "" && !unitless
        ? { value: start.value, unit: "px" }
        : start;
  const step = scrubStep(property, from.unit);
  let value = from.value + scrubbed(delta, step, big);
  if (NON_NEGATIVE.has(property)) value = Math.max(0, value);
  if (property === "opacity") value = Math.min(from.unit === "%" ? 100 : 1, value);
  if (LINES.has(property)) {
    value = Math.round(from.value < 0 ? Math.min(-1, value) : Math.max(1, value));
  }
  return writeNumeric(value, from.unit, step);
}

/**
 * Where an unset value scrubs from, when not 0: an opaque node, and the first cell of a grid (an
 * item that ends at line 1 would add a track before it).
 */
const UNSET_START: Readonly<Record<string, number>> = {
  opacity: 1,
  "grid-column-start": 1,
  "grid-column-end": 2,
  "grid-row-start": 1,
  "grid-row-end": 2,
};

/**
 * The same for one part of a value, which starts at a number in its unit: a gradient's angle, a
 * stop's position, a track, a function's argument. `min` is the least it may be.
 */
export function scrubPart(start: Numeric, delta: number, big: boolean, min = -Infinity): string {
  const step = scrubStep("", start.unit);
  return writeNumeric(Math.max(min, start.value + scrubbed(delta, step, big)), start.unit, step);
}

const scrubbed = (delta: number, step: number, big: boolean) =>
  Math.round(delta) * step * (big ? 10 : 1);

function writeNumeric(value: number, unit: string, step: number): string {
  const rounded = Number(value.toFixed(step < 1 ? 2 : 0));
  return `${rounded === 0 ? 0 : rounded}${unit}`;
}

// --- Colors -------------------------------------------------------------------------------------

/** The properties that hold one color. */
export const COLOR_PROPERTIES: ReadonlySet<string> = new Set([
  "background-color",
  "color",
  ...SIDES.map((side) => borderProperty(side, "color")),
  "outline-color",
  "text-decoration-color",
  "-webkit-text-stroke-color",
]);

/**
 * The colors the document uses most, most used first, at most `limit`: each literal value of a
 * color property, counted once per node that sets it.
 */
export function mostUsedColors(
  nodes: Iterable<{ styles: Readonly<Styles> }>,
  limit: number,
): string[] {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    const seen = new Set<string>();
    for (const [property, value] of Object.entries(node.styles)) {
      if (!COLOR_PROPERTIES.has(property) || tokenReferences(value).length > 0) continue;
      if (value === "currentcolor" || seen.has(value)) continue;
      seen.add(value);
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }
  return [...counts]
    .toSorted(([a, ca], [b, cb]) => cb - ca || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, limit)
    .map(([value]) => value);
}

/** Every property of the supported list: the acceptance test walks it. */
export const SUPPORTED_PROPERTIES: readonly string[] = MVP_PROPERTIES;
