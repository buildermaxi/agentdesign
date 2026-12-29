/** @jsxImportSource preact */
import {
  type Axis,
  type ChosenImage,
  type CommandName,
  type FilterFunction,
  layoutContext,
  type LayoutNode,
  resizeDeclarations,
  serializeFilters,
  serializeShadows,
  serializeTracks,
  serializeTransforms,
  type Shadow,
  sizingDeclarations,
  type SizingMode,
  type StyleDeclaration,
  type Styles,
  TAGS,
  type TextRange,
  type Tokens,
  tokensInMode,
  type TransformFunction,
} from "@opendesign/core";
import { type Signal, useSignal } from "@preact/signals";
import {
  ALargeSmall,
  ArrowDown,
  ArrowDownLeft,
  ArrowDownRight,
  ArrowLeft,
  ArrowRight,
  ArrowRightToLine,
  ArrowUp,
  ArrowUpLeft,
  ArrowUpRight,
  CodeXml,
  CornerUpLeft,
  Ellipsis,
  EyeOff,
  Frame,
  Image as ImageIcon,
  Italic,
  Layers,
  Lock,
  type LucideIcon,
  MoveHorizontal,
  MoveVertical,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Scaling,
  Scan,
  Settings2,
  Spline,
  TextAlignCenter,
  TextAlignEnd,
  TextAlignJustify,
  TextAlignStart,
  Type,
  WrapText,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useContext, useEffect, useMemo, useRef } from "preact/hooks";
import { AlignmentGrid } from "./alignment-grid.tsx";
import { Dropdown } from "./dropdown.tsx";
import { Message, useMessage } from "./field-message.tsx";
import {
  type FontEntry,
  fontEntries,
  fontStack,
  sharesFamily,
  shownFamily,
  weightsFor,
} from "./font-list.ts";
import { FontPicker } from "./font-picker.tsx";
import { GradientControl } from "./gradient-control.tsx";
import { Icon } from "./icon.tsx";
import { ListControl, RemoveButton } from "./list-control.tsx";
import { MenuButton } from "./menu-button.tsx";
import type { ComputedStyle } from "./metrics.ts";
import {
  BoundField,
  Cell,
  ColorControl,
  type Ctx,
  effective,
  fieldOf,
  keywords,
  type Kind,
  nodeIds,
  PartField,
  placeholderOf,
  type Report,
  runAll,
  ScrubLabel,
  setAll,
  swatchProps,
  TokenButton,
  useSteady,
  ValueControl,
} from "./panel-fields.tsx";
import type { PanelHost } from "./panel-host.ts";
import { FoldedSections, Section, Writable, Writing } from "./panel-section.tsx";
import type { NodeFields } from "./panel-store.ts";
import {
  alignmentCell,
  alignmentValues,
  BORDER,
  borderProperty,
  gapFields,
  GRID_LINES,
  inGrid,
  isPartial,
  type ListState,
  literalOf,
  newTrack,
  PADDING,
  quadFits,
  type QuadMode,
  quadTargets,
  RADIUS,
  rawProperties,
  readContainer,
  readField,
  readFilterList,
  readPart,
  readShadowList,
  readSizing,
  readTrackList,
  readTransformList,
  type SectionId,
  type SelectedNode,
  sharedContainer,
  shownSections,
  type Side,
  SIDES,
  TRACKS,
} from "./properties-model.ts";
import { SelectionScope, TextField } from "./text-field.tsx";
import { PageSection } from "./page-section.tsx";

/**
 * The properties panel (#61): what the selection is made of, in
 * sections that show only when they apply. Every value is
 * derived from `styles`, or is the one the canvas shows where they set none, muted. Every control
 * writes through a registered command as the human (`setStyles` with `atomic`, so an edit is all or
 * nothing), and a refusal shows the command's own message next to the control. What no section has
 * a control for is listed as raw declarations, which close it. With nothing selected it is the page.
 */
export function Properties(props: { host: PanelHost; folded: Signal<ReadonlySet<string>> }) {
  const { host } = props;
  // Controls read the tokens as the canvas shows them: in its mode.
  const tokens = tokensInMode(host.store.tokens.value, host.shownMode.value);
  const nodes: SelectedNode[] = [];
  const fields: NodeFields[] = [];
  const followed = new Set<string>();
  for (const id of host.selection.value) {
    const own = host.store.fields(id)?.value;
    const styles = host.store.styles(id)?.value;
    if (own === undefined || styles === undefined) continue;
    followAncestors(host, id, followed);
    const parent = host.store.parentOf(id);
    const parentStyles = parent === undefined ? undefined : host.store.styles(parent)?.value;
    const node: LayoutNode = { tag: own.tag, styles };
    nodes.push({
      id,
      type: own.type,
      tag: own.tag,
      styles,
      context: layoutContext(node, parentStyles ?? null, tokens as Tokens),
    });
    fields.push(own);
  }
  const dragging = useSignal(false);
  const computed = new Map<string, ComputedStyle | null>();
  const ctx: Ctx = {
    host,
    nodes,
    tokens,
    dragging,
    computed(id) {
      let style = computed.get(id);
      if (style === undefined) {
        style = host.computed(id);
        computed.set(id, style);
      }
      return style;
    },
  };
  return (
    <FoldedSections.Provider value={props.folded}>
      <Writable.Provider value={host.writable}>
        <div class="od-properties" data-count={nodes.length} onKeyDown={keepButtonKeys}>
          {nodes.length === 0 ? (
            <PageSection host={host} />
          ) : (
            <SelectionScope.Provider value={nodes.map((node) => node.id).join(" ")}>
              {shownSections(nodes).map((section) => (
                <PanelSection key={section} id={section} ctx={ctx} fields={fields} />
              ))}
              <RawDeclarations ctx={ctx} />
            </SelectionScope.Provider>
          )}
        </div>
      </Writable.Provider>
    </FoldedSections.Provider>
  );
}

/**
 * Renders again when an ancestor of `id` changes, or when it moves to another: it gives `id` what
 * it inherits and how it is laid out. `parentOf` is no signal: the children of each parent are.
 */
function followAncestors(host: PanelHost, id: string, followed: Set<string>): void {
  let parent = host.store.parentOf(id);
  while (parent !== undefined && !followed.has(parent)) {
    followed.add(parent);
    void host.store.children(parent).value;
    void host.store.styles(parent)?.value;
    void host.store.fields(parent)?.value;
    parent = host.store.parentOf(parent);
  }
}

/** Space and Enter press the button that has the focus: the canvas would pan or edit a text. */
function keepButtonKeys(event: KeyboardEvent): void {
  if (event.key !== " " && event.key !== "Enter") return;
  if ((event.target as Element).closest("button") !== null) event.stopPropagation();
}

type SectionProps = { ctx: Ctx; fields: readonly NodeFields[] };

function PanelSection({ id, ctx, fields }: SectionProps & { id: SectionId }) {
  switch (id) {
    case "node":
      return <NodeSection ctx={ctx} fields={fields} />;
    case "layout":
      return <LayoutSection ctx={ctx} />;
    case "size":
      return <SizeSection ctx={ctx} />;
    case "appearance":
      return <AppearanceSection ctx={ctx} />;
    case "typography":
      return <TypographySections ctx={ctx} />;
    case "image":
      return <ImageSection ctx={ctx} />;
    case "transform":
      return (
        <Section id={id} title="Transform">
          <TransformControls ctx={ctx} />
        </Section>
      );
    case "effects":
      return (
        <Section id={id} title="Filters">
          <FilterList ctx={ctx} property="filter" label="Filter" />
          <FilterList ctx={ctx} property="backdrop-filter" label="Backdrop" />
        </Section>
      );
  }
}

// --- Node ---------------------------------------------------------------------------------------

const TYPE_NAMES: Readonly<Record<SelectedNode["type"], string>> = {
  Frame: "Frame",
  Text: "Text",
  Image: "Image",
  Svg: "SVG",
};

const TYPE_ICONS: Readonly<Record<SelectedNode["type"], LucideIcon>> = {
  Frame,
  Text: Type,
  Image: ImageIcon,
  Svg: Spline,
};

/** What is selected, at the top of the panel: its type, its name, its tag, and what is off about it. */
function NodeSection({ ctx, fields }: SectionProps) {
  const [message, report] = useMessage();
  const ids = nodeIds(ctx);
  const same = <K extends keyof NodeFields>(key: K): NodeFields[K] | undefined => {
    const first = fields[0]?.[key];
    return fields.every((one) => one[key] === first) ? first : undefined;
  };
  const name = same("name");
  // A derived name is only a placeholder: typing gives the first one.
  const derived = same("named") === false;
  const tag = same("tag");
  const type = same("type");
  const leaf = fields.some((one) => one.type === "Image" || one.type === "Svg");
  const what =
    fields.length === 1 && type !== undefined
      ? TYPE_NAMES[type]
      : `${fields.length} ${type === undefined ? "layers" : `${TYPE_NAMES[type]} layers`}`;
  return (
    <section class="od-node" data-section="node" aria-label={what}>
      <div class="od-node-head">
        <span class="od-node-icon" title={what}>
          <Icon of={type === undefined ? Layers : TYPE_ICONS[type]} label={what} />
        </span>
        <Writing>
          <TextField
            label="Name"
            value={derived ? null : (name ?? null)}
            placeholder={name === undefined ? what : derived ? name : ""}
            onCommit={(text) => {
              if (text === "") {
                message.value = "A name cannot be empty.";
                return false;
              }
              return report(ctx.host.run("setNodeProps", { nodeIds: ids, name: text }));
            }}
          />
          <Dropdown
            label="Tag"
            class="od-node-tag"
            value={tag ?? null}
            mixed={tag === undefined}
            disabled={leaf}
            options={TAGS.map((one) => ({ value: one, label: one }))}
            onPick={(next) => {
              report(
                runAll(
                  ctx,
                  ids.map((nodeId) => ({
                    name: "setTag" as const,
                    input: { nodeId, tag: next },
                  })),
                ),
              );
            }}
          />
        </Writing>
        {ctx.host.writable ? (
          <MenuButton
            panel
            label="Layer options"
            icon={Ellipsis}
            // Turned back in the layers: the canvas selects no layer that is hidden or locked.
            options={[
              { value: "hidden", label: "Hide", icon: EyeOff },
              { value: "locked", label: "Lock", icon: Lock },
            ]}
            onPick={(key) => report(ctx.host.run("setNodeProps", { nodeIds: ids, [key]: true }))}
          />
        ) : null}
      </div>
      <Message message={message} />
    </section>
  );
}

// --- Layout -------------------------------------------------------------------------------------

const DISPLAYS = keywords(
  "block",
  "flex",
  "grid",
  "inline",
  "inline-block",
  "inline-flex",
  "inline-grid",
  "none",
);
const DIRECTIONS: Kind = {
  kind: "segments",
  segments: [
    { value: "row", label: "row", icon: ArrowRight },
    { value: "column", label: "column", icon: ArrowDown },
    { value: "row-reverse", label: "row reversed", icon: ArrowLeft },
    { value: "column-reverse", label: "column reversed", icon: ArrowUp },
  ],
};
const WRAPS: Kind = {
  kind: "segments",
  segments: [
    { value: "nowrap", label: "one line", icon: ArrowRightToLine },
    { value: "wrap", label: "wrap", icon: WrapText },
    { value: "wrap-reverse", label: "wrap reversed", icon: CornerUpLeft },
  ],
};
const JUSTIFY = keywords(
  "flex-start",
  "center",
  "flex-end",
  "space-between",
  "space-around",
  "space-evenly",
  "start",
  "end",
  "stretch",
);
const ALIGN = keywords(
  "stretch",
  "flex-start",
  "center",
  "flex-end",
  "baseline",
  "start",
  "end",
  "normal",
);
const ALIGN_CONTENT = keywords(
  "normal",
  "flex-start",
  "center",
  "flex-end",
  "space-between",
  "space-around",
  "space-evenly",
  "stretch",
  "start",
  "end",
);

const JUSTIFY_ITEMS = keywords("normal", "stretch", "start", "center", "end", "baseline");
const JUSTIFY_SELF = keywords("auto", "stretch", "start", "center", "end", "baseline");
const ALIGN_SELF = keywords(
  "auto",
  "stretch",
  "start",
  "center",
  "end",
  "baseline",
  "flex-start",
  "flex-end",
);
const FLOWS = keywords("row", "column", "row dense", "column dense");

/** A control shows when it applies, or when a selected node sets its property anyway. */
function shows(ctx: Ctx, applies: boolean, ...properties: string[]): boolean {
  return (
    applies ||
    properties.some((property) => ctx.nodes.some((node) => Object.hasOwn(node.styles, property)))
  );
}

function LayoutSection({ ctx }: { ctx: Ctx }) {
  const containers = ctx.nodes.map((node) => readContainer(node.styles, ctx.tokens));
  const flex = containers.some((one) => one?.kind === "flex");
  // Lines of children to align: the rows of a grid, or a flex container that wraps.
  const lines = containers.some((one) => one?.kind === "grid" || one?.wraps === true);
  const grid = containers.some((one) => one?.kind === "grid");
  return (
    <Section id="layout" title="Layout">
      <ValueControl ctx={ctx} property="display" label="Display" kind={DISPLAYS} />
      {shows(ctx, flex, "flex-direction") ? (
        <ValueControl ctx={ctx} property="flex-direction" label="Direction" kind={DIRECTIONS} />
      ) : null}
      {shows(ctx, flex, "flex-wrap") ? (
        <ValueControl ctx={ctx} property="flex-wrap" label="Wrap" kind={WRAPS} />
      ) : null}
      {TRACKS.map((property) =>
        shows(ctx, grid, property) ? (
          <TrackList key={property} ctx={ctx} property={property} />
        ) : null,
      )}
      {shows(ctx, grid, "grid-auto-flow") ? (
        <ValueControl ctx={ctx} property="grid-auto-flow" label="Flow" kind={FLOWS} />
      ) : null}
      {shows(ctx, grid, "grid-auto-columns") ? (
        <ValueControl ctx={ctx} property="grid-auto-columns" label="Auto columns" scrub />
      ) : null}
      {shows(ctx, grid, "grid-auto-rows") ? (
        <ValueControl ctx={ctx} property="grid-auto-rows" label="Auto rows" scrub />
      ) : null}
      <AlignmentControl ctx={ctx} contains={containers.some((one) => one !== null)} />
      {shows(ctx, grid, "justify-items") ? (
        <ValueControl
          ctx={ctx}
          property="justify-items"
          label="Justify items"
          kind={JUSTIFY_ITEMS}
        />
      ) : null}
      {shows(ctx, lines, "align-content") ? (
        <ValueControl ctx={ctx} property="align-content" label="Lines" kind={ALIGN_CONTENT} />
      ) : null}
      <GapControl ctx={ctx} />
      <QuadControl
        ctx={ctx}
        label="Padding"
        toggle="Padding: each side"
        properties={PADDING}
        simple="two"
        names={["Top", "Right", "Bottom", "Left"]}
        icons={SIDE_ICONS}
      />
      <Placement ctx={ctx} />
    </Section>
  );
}

const TRACK_NAMES = {
  "grid-template-columns": { label: "Columns", one: "column", icon: MoveHorizontal },
  "grid-template-rows": { label: "Rows", one: "row", icon: MoveVertical },
} as const;

/** The columns or the rows of a grid, each with its size: a length, `1fr`, `minmax()`, `repeat()`. */
function TrackList({ ctx, property }: { ctx: Ctx; property: (typeof TRACKS)[number] }) {
  const { label, one, icon } = TRACK_NAMES[property];
  return (
    <ListControl
      ctx={ctx}
      property={property}
      label={label}
      add={`Add a ${one}`}
      added={newTrack}
      read={(styles) => readTrackList(styles, property)}
      serialize={serializeTracks}
      item={(track, i, list) => (
        <div key={i} class="od-row od-list-item" data-index={i}>
          <PartField
            ctx={ctx}
            icon={icon}
            name="Size"
            label={`${label} ${i + 1}`}
            value={track}
            number={readPart(track, "px")}
            min={0}
            onSet={(text, live) => (text === "" ? list.remove(i) : list.edit(i, () => text, live))}
          />
          <RemoveButton label={`Remove ${one} ${i + 1}`} onRemove={() => list.remove(i)} />
        </div>
      )}
    />
  );
}

const LINE_NAMES: Readonly<Record<(typeof GRID_LINES)[number], string>> = {
  "grid-column-start": "Column start",
  "grid-column-end": "Column end",
  "grid-row-start": "Row start",
  "grid-row-end": "Row end",
};

/** Where an item stands in its grid: its lines (a number, `span 2`), and its place in its cells. */
function Placement({ ctx }: { ctx: Ctx }) {
  const item = ctx.nodes.some(inGrid);
  return (
    <>
      {GRID_LINES.map((property) =>
        shows(ctx, item, property) ? (
          <ValueControl
            key={property}
            ctx={ctx}
            property={property}
            label={LINE_NAMES[property]}
            scrub
          />
        ) : null,
      )}
      {shows(ctx, item, "justify-self") ? (
        <ValueControl ctx={ctx} property="justify-self" label="Justify self" kind={JUSTIFY_SELF} />
      ) : null}
      {shows(ctx, item, "align-self") ? (
        <ValueControl ctx={ctx} property="align-self" label="Align self" kind={ALIGN_SELF} />
      ) : null}
    </>
  );
}

/**
 * `justify-content` and `align-items`: the 3×3 grid that sets both at once, for containers laid out
 * the same way, and each on its own with all its values (`space-between`, `baseline`).
 */
function AlignmentControl({ ctx, contains }: { ctx: Ctx; contains: boolean }) {
  const [message, report] = useMessage();
  const justify = shows(ctx, contains, "justify-content");
  const align = shows(ctx, contains, "align-items");
  if (!justify && !align) return null;
  const container = sharedContainer(ctx.nodes, ctx.tokens);
  const value = (property: string) => {
    const field = fieldOf(ctx, property);
    return field.kind === "unset" ? effective(ctx, [property]) : literalOf(field);
  };
  const [main, cross] = [value("justify-content"), value("align-items")];
  const row = (property: string, label: string, kind: Kind) => (
    <div class="od-row" data-properties={property}>
      <span class="od-label">{label}</span>
      <BoundField ctx={ctx} properties={[property]} label={label} kind={kind} report={report} />
    </div>
  );
  return (
    <div class="od-control">
      {container === null ? null : (
        <div class="od-row">
          <span class="od-label">Children</span>
          <AlignmentGrid
            label="Align children"
            cell={main === null || cross === null ? null : alignmentCell(container, main, cross)}
            onPick={(x, y) => report(setAll(ctx, alignmentValues(container, x, y)))}
          />
        </div>
      )}
      {justify ? row("justify-content", "Justify", JUSTIFY) : null}
      {align ? row("align-items", "Align", ALIGN) : null}
      <Message message={message} />
    </div>
  );
}

const GAP_AXES = {
  x: { name: "Horizontal", icon: MoveHorizontal },
  y: { name: "Vertical", icon: MoveVertical },
} as const;

/** The gaps between the children that count: one field, or one per axis (`gapFields`). */
function GapControl({ ctx }: { ctx: Ctx }) {
  const [message, report] = useMessage();
  const fields = useSteady(ctx, gapFields(ctx.nodes, ctx.tokens));
  const [first] = fields;
  if (first === undefined) return null;
  return (
    <div class="od-control">
      <div class="od-row">
        {first.axis === null ? (
          <>
            <ScrubLabel ctx={ctx} properties={first.properties} report={report}>
              Gap
            </ScrubLabel>
            <span class="od-grow" data-properties={first.properties.join(" ")}>
              <BoundField ctx={ctx} properties={first.properties} label="Gap" report={report} />
            </span>
          </>
        ) : (
          <>
            <span class="od-label">Gap</span>
            <span class="od-cells">
              {fields.map(({ properties, axis }) => {
                const { name, icon } = GAP_AXES[axis ?? "x"];
                return (
                  <Cell
                    key={name}
                    ctx={ctx}
                    properties={properties}
                    name={name}
                    icon={icon}
                    label={`Gap ${name.toLowerCase()}`}
                    report={report}
                  />
                );
              })}
            </span>
          </>
        )}
      </div>
      <Message message={message} />
    </div>
  );
}

type Four<T> = readonly [T, T, T, T];
const SIDE_ICONS: Four<LucideIcon> = [PanelTop, PanelRight, PanelBottom, PanelLeft];
const CORNER_ICONS: Four<LucideIcon> = [ArrowUpLeft, ArrowUpRight, ArrowDownRight, ArrowDownLeft];

/**
 * Opens a padding, a border or a radius into its four sides or corners: the same button for the
 * three, in the labels' column. When they differ they always show: there is nothing to close.
 */
function SidesButton(props: { label: string; split: boolean; differ: boolean; onToggle(): void }) {
  return (
    <button
      type="button"
      class="od-panel-action od-sides"
      aria-label={props.label}
      aria-pressed={props.split}
      disabled={props.differ}
      title={props.differ ? `${props.label} (they differ)` : props.label}
      onClick={props.onToggle}
    >
      <Icon of={Scan} size={14} />
    </button>
  );
}

/**
 * Four values (the sides of the padding, the corners of the radius), edited as one or two
 * (`simple`), or as four: on demand, and always when the simple fields would hide a difference.
 */
function QuadControl(props: {
  ctx: Ctx;
  label: string;
  /** What its button says. */
  toggle: string;
  properties: readonly string[];
  simple: "one" | "two";
  names: Four<string>;
  icons: Four<LucideIcon>;
  /** The order of the four fields, two per line: as given by default. */
  order?: Four<number>;
}) {
  const { ctx, properties, label, simple } = props;
  const [message, report] = useMessage();
  const opened = useSignal(false);
  const styles = ctx.nodes.map((node) => node.styles);
  const differ = useSteady(ctx, !quadFits(styles, properties, simple));
  const split = opened.value || differ;
  const mode: QuadMode = split ? "four" : simple;
  const cell = (index: number, name: string, icon: LucideIcon) => (
    <Cell
      key={name}
      ctx={ctx}
      // It writes only the sides or corners it stands for: never one it does not show.
      properties={quadTargets(properties, mode, index)}
      name={name}
      icon={icon}
      label={`${label} ${name.toLowerCase()}`}
      report={report}
    />
  );
  return (
    <div class="od-control" data-properties={properties.join(" ")}>
      <div class="od-row">
        <span class="od-label-box">
          {mode === "one" ? (
            <ScrubLabel ctx={ctx} properties={properties} report={report}>
              {label}
            </ScrubLabel>
          ) : (
            <span class="od-label">{label}</span>
          )}
          <SidesButton
            label={props.toggle}
            split={split}
            differ={differ}
            onToggle={() => (opened.value = !opened.value)}
          />
        </span>
        {mode === "one" ? (
          <BoundField ctx={ctx} properties={properties} label={label} report={report} />
        ) : (
          <span class="od-cells">
            {mode === "two"
              ? [cell(1, "Horizontal", MoveHorizontal), cell(0, "Vertical", MoveVertical)]
              : (props.order ?? ([0, 1, 2, 3] as const)).map((i) =>
                  cell(i, props.names[i] as string, props.icons[i] as LucideIcon),
                )}
          </span>
        )}
      </div>
      <Message message={message} />
    </div>
  );
}

// --- Size and position --------------------------------------------------------------------------

const POSITIONS: Kind = {
  kind: "list",
  options: [
    { value: "static", label: "Static" },
    { value: "relative", label: "Relative" },
    { value: "absolute", label: "Absolute" },
  ],
};
const SIDE_NAMES: Readonly<Record<Side, string>> = {
  top: "Top",
  right: "Right",
  bottom: "Bottom",
  left: "Left",
};
/** What a side is on the canvas: the place of a layer along an axis, or the other edge's. */
const SIDE_LETTERS: Readonly<Record<Side, string>> = {
  left: "X",
  top: "Y",
  right: "R",
  bottom: "B",
};
/** The two that place a layer, always there; the other two once set, or added. */
const PLACING: ReadonlySet<Side> = new Set(["left", "top"]);
/** The limits of a size, shown once set, or once added from the section's button. */
const LIMITS = [
  ["min-width", "Min width"],
  ["max-width", "Max width"],
  ["min-height", "Min height"],
  ["max-height", "Max height"],
] as const;

function SizeSection({ ctx }: { ctx: Ctx }) {
  const positions = ctx.nodes.map((node) =>
    literalOf(readField([node.styles], "position", ctx.tokens)),
  );
  const placed = positions.some((one) => one === "relative" || one === "absolute");
  // Added from the button, still empty: for this selection only.
  const added = useSignal<ReadonlySet<string>>(new Set());
  const scope = useContext(SelectionScope);
  useEffect(() => {
    added.value = new Set();
  }, [scope]);
  const shown = LIMITS.filter(([property]) => shows(ctx, added.value.has(property), property));
  const sides = (["left", "top", "right", "bottom"] as const).filter((side) =>
    shows(ctx, placed && (PLACING.has(side) || added.value.has(side)), side),
  );
  const hidden = [
    ...LIMITS.filter((limit) => !shown.includes(limit)),
    ...(placed ? SIDES.filter((side) => !sides.includes(side)) : []).map(
      (side) => [side, SIDE_NAMES[side]] as const,
    ),
  ];
  return (
    <Section
      id="size"
      title="Size and position"
      action={
        hidden.length === 0 ? null : (
          <MenuButton
            panel
            label="Add a limit or a side"
            icon={Scaling}
            options={hidden.map(([value, label]) => ({ value, label }))}
            onPick={(property) => (added.value = new Set([...added.value, property]))}
          />
        )
      }
    >
      <ValueControl ctx={ctx} property="position" label="Positioning" kind={POSITIONS} bare />
      {sides.length === 0 ? null : <Offsets ctx={ctx} sides={sides} added={added.value} />}
      <SizeRow ctx={ctx} />
      {shown.map(([property, label]) => (
        <Focused key={property} on={added.value.has(property)}>
          <ValueControl ctx={ctx} property={property} label={label} scrub />
        </Focused>
      ))}
    </Section>
  );
}

/** Focuses the field it holds when it appears `on` demand. */
function Focused({ on, children }: { on: boolean; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (on) box.current?.querySelector("input")?.focus();
  }, []);
  return (
    <div ref={box} class="od-focused">
      {children}
    </div>
  );
}

/** `left`, `top`, `right` and `bottom` of a node its parent does not place. */
function Offsets(props: { ctx: Ctx; sides: readonly Side[]; added: ReadonlySet<string> }) {
  const { ctx } = props;
  const [message, report] = useMessage();
  return (
    <div class="od-control">
      <div class="od-row">
        <span class="od-cells">
          {props.sides.map((side) => (
            <Focused key={side} on={props.added.has(side)}>
              <Cell
                ctx={ctx}
                properties={[side]}
                name={SIDE_NAMES[side]}
                icon={SIDE_LETTERS[side]}
                label={SIDE_NAMES[side]}
                report={report}
              />
            </Focused>
          ))}
        </span>
      </div>
      <Message message={message} />
    </div>
  );
}

const MODE_LABELS: Readonly<Record<SizingMode, string>> = {
  fixed: "Fixed",
  fill: "Fill",
  hug: "Hug",
};

/** Width and height, side by side. */
function SizeRow({ ctx }: { ctx: Ctx }) {
  const [message, report] = useMessage();
  return (
    <div class="od-control">
      <div class="od-row">
        <span class="od-cells">
          <SizeCell ctx={ctx} axis="x" message={message} report={report} />
          <SizeCell ctx={ctx} axis="y" message={message} report={report} />
        </span>
      </div>
      <Message message={message} />
    </div>
  );
}

/**
 * Width or height with its sizing mode (#58): fixed, fill or hug, as
 * `core`'s translation writes them. Fixed takes the size the canvas measures.
 */
function SizeCell(props: { ctx: Ctx; axis: Axis; message: Signal<string | null>; report: Report }) {
  const { ctx, axis, message, report } = props;
  const property = axis === "x" ? "width" : "height";
  const sizing = readSizing(ctx.nodes, axis, ctx.tokens);
  const setMode = (mode: SizingMode) => {
    const steps: { name: CommandName; input: unknown }[] = [];
    for (const node of ctx.nodes) {
      const list = modeDeclarations(ctx, node, axis, mode);
      if (typeof list === "string") {
        message.value = list;
        return;
      }
      if (list.length > 0) {
        steps.push({
          name: "setStyles",
          input: { nodeIds: [node.id], declarations: list, atomic: true },
        });
      }
    }
    report(runAll(ctx, steps));
  };
  return (
    <Cell
      ctx={ctx}
      properties={[property]}
      name={axis === "x" ? "Width" : "Height"}
      icon={axis === "x" ? "W" : "H"}
      label={property}
      report={report}
      end={
        sizing.modes.length === 0 ? null : (
          <Dropdown
            label={`${property} sizing`}
            // Fixed is what a number says already: its name shows in the list alone.
            class={`od-sizing ${sizing.mode === "fixed" ? "od-sizing-fixed" : ""}`}
            value={sizing.mode === "mixed" ? null : sizing.mode}
            mixed={sizing.mode === "mixed"}
            options={sizing.modes.map((mode) => ({ value: mode, label: MODE_LABELS[mode] }))}
            onPick={(mode) => {
              if (mode !== null) setMode(mode as SizingMode);
            }}
          />
        )
      }
    />
  );
}

/** The declarations that give `node` `mode` on `axis`, or why they cannot be computed. */
function modeDeclarations(
  ctx: Ctx,
  node: SelectedNode,
  axis: Axis,
  mode: SizingMode,
): StyleDeclaration[] | string {
  const tokens = ctx.tokens as Tokens;
  if (mode !== "fixed") return sizingDeclarations(node, node.context, axis, mode, tokens) ?? [];
  const measured = ctx.host.measure(node.id);
  if (measured === null) return "This node is not on the canvas: its size cannot be measured.";
  const size = axis === "x" ? measured.box.width : measured.box.height;
  return resizeDeclarations(node, node.context, axis, size, measured.metrics.box, tokens);
}

// --- Appearance ---------------------------------------------------------------------------------

function AppearanceSection({ ctx }: { ctx: Ctx }) {
  return (
    <Section id="appearance" title="Appearance">
      <ColorControl ctx={ctx} properties={["background-color"]} label="Fill" />
      <GradientControl ctx={ctx} />
      <ValueControl ctx={ctx} property="opacity" label="Opacity" scrub />
      <BorderControl ctx={ctx} />
      <QuadControl
        ctx={ctx}
        label="Radius"
        toggle="Radius: each corner"
        properties={RADIUS}
        simple="one"
        names={["Top left", "Top right", "Bottom right", "Bottom left"]}
        icons={CORNER_ICONS}
        order={[0, 1, 3, 2]}
      />
      <ShadowList ctx={ctx} />
    </Section>
  );
}

const BORDER_STYLES = keywords(
  "none",
  "solid",
  "dashed",
  "dotted",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
  "hidden",
);

/**
 * The border: width, style and color, of the four sides at once (one command writes them) or side
 * by side.
 */
function BorderControl({ ctx }: { ctx: Ctx }) {
  // One border for the four sides only when every node has the same on each of them: nodes that
  // differ from one another show it as mixed there, sides that differ need a border each.
  const uniform = useSteady(
    ctx,
    ctx.nodes.every((node) =>
      (["width", "style", "color"] as const).every((part) => {
        const top = node.styles[borderProperty("top", part)];
        return SIDES.every((side) => node.styles[borderProperty(side, part)] === top);
      }),
    ),
  );
  const opened = useSignal(false);
  const split = opened.value || !uniform;
  const button = (
    <SidesButton
      label="Border: each side"
      split={split}
      differ={!uniform}
      onToggle={() => (opened.value = !opened.value)}
    />
  );
  return (
    <div data-properties={BORDER.join(" ")}>
      {split ? (
        <>
          <div class="od-control">
            <div class="od-row">
              <span class="od-label-box">
                <span class="od-label">Border</span>
                {button}
              </span>
            </div>
          </div>
          {SIDES.map((side) => (
            <BorderFields
              key={side}
              ctx={ctx}
              sides={[side]}
              label={SIDE_NAMES[side]}
              name={`Border ${side}`}
            />
          ))}
        </>
      ) : (
        <BorderFields ctx={ctx} sides={SIDES} label="Border" name="Border" button={button} />
      )}
    </div>
  );
}

/** The border of `sides`: its width and style on a line, its color on the next. */
function BorderFields(props: {
  ctx: Ctx;
  sides: readonly Side[];
  label: string;
  /** What its fields' accessible names start with. */
  name: string;
  button?: ComponentChildren;
}) {
  const { ctx, sides, name } = props;
  const [message, report] = useMessage();
  const of = (part: "width" | "style" | "color") => sides.map((side) => borderProperty(side, part));
  const label = (
    <ScrubLabel ctx={ctx} properties={of("width")} report={report}>
      {props.label}
    </ScrubLabel>
  );
  return (
    <div class="od-border" data-side={sides.length === 1 ? sides[0] : "all"}>
      <div class="od-control">
        <div class="od-row">
          {props.button === undefined ? (
            label
          ) : (
            <span class="od-label-box">
              {label}
              {props.button}
            </span>
          )}
          <span class="od-cells">
            <span class="od-grow" data-properties={of("width").join(" ")}>
              <BoundField
                ctx={ctx}
                properties={of("width")}
                label={`${name} width`}
                report={report}
              />
            </span>
            <span class="od-grow" data-properties={of("style").join(" ")}>
              <BoundField
                ctx={ctx}
                properties={of("style")}
                label={`${name} style`}
                kind={BORDER_STYLES}
                report={report}
              />
            </span>
          </span>
        </div>
        <Message message={message} />
      </div>
      <ColorControl ctx={ctx} properties={of("color")} label="" name={`${name} color`} />
    </div>
  );
}

/** An optional part of a shadow: empty is none. */
const optional = (text: string) => (text === "" ? null : text);

const NEW_SHADOW: Shadow = {
  inset: false,
  x: "0",
  y: "2px",
  blur: "8px",
  spread: null,
  color: "rgba(0,0,0,.25)",
  order: ["lengths", "color"],
};

/** `box-shadow` as a list: each shadow's offsets, blur, spread, color and inset. */
function ShadowList({ ctx }: { ctx: Ctx }) {
  return (
    <ListControl
      ctx={ctx}
      property="box-shadow"
      label="Shadows"
      add="Add a shadow"
      added={() => NEW_SHADOW}
      read={readShadowList}
      serialize={serializeShadows}
      item={(shadow, i, list) => {
        const edit = (change: Partial<Shadow>) => list.edit(i, (item) => ({ ...item, ...change }));
        return (
          <div key={i} class="od-list-item" data-index={i}>
            <div class="od-row">
              <TextField
                label={`Shadow ${i + 1} x`}
                value={shadow.x}
                placeholder="x"
                onCommit={(text) => edit({ x: text || "0" })}
              />
              <TextField
                label={`Shadow ${i + 1} y`}
                value={shadow.y}
                placeholder="y"
                onCommit={(text) => edit({ y: text || "0" })}
              />
              <TextField
                label={`Shadow ${i + 1} blur`}
                value={shadow.blur}
                placeholder="blur"
                onCommit={(text) => edit({ blur: optional(text) })}
              />
              <TextField
                label={`Shadow ${i + 1} spread`}
                value={shadow.spread}
                placeholder="spread"
                onCommit={(text) => edit({ spread: optional(text) })}
              />
            </div>
            <div class="od-row">
              <span class="od-swatch od-swatch-static" {...swatchProps(shadow.color)} />
              <TextField
                label={`Shadow ${i + 1} color`}
                value={shadow.color}
                placeholder="currentcolor"
                onCommit={(text) => edit({ color: optional(text) })}
              />
              <label class="od-check">
                <input
                  type="checkbox"
                  checked={shadow.inset}
                  onChange={(event) =>
                    edit({ inset: (event.currentTarget as HTMLInputElement).checked })
                  }
                />
                Inset
              </label>
              <RemoveButton label={`Remove shadow ${i + 1}`} onRemove={() => list.remove(i)} />
            </div>
          </div>
        );
      }}
    />
  );
}

// --- Typography ---------------------------------------------------------------------------------

const FONT_STYLES: Kind = {
  kind: "segments",
  segments: [
    { value: "normal", label: "normal", icon: Type },
    { value: "italic", label: "italic", icon: Italic },
  ],
};
const TEXT_ALIGN: Kind = {
  kind: "segments",
  segments: [
    { value: "left", label: "left", icon: TextAlignStart },
    { value: "center", label: "center", icon: TextAlignCenter },
    { value: "right", label: "right", icon: TextAlignEnd },
    { value: "justify", label: "justify", icon: TextAlignJustify },
  ],
};

/** A text's font and lines, then its color, each a section. */
function TypographySections({ ctx }: { ctx: Ctx }) {
  const more = useSignal(false);
  // A part of the one text selected, in the text editor: its size and color are the part's,
  // read from each of its pieces (a range's style, or the node's where no range sets it).
  const selected = ctx.host.selectedText.value;
  const node = ctx.nodes[0];
  const ranges = node === undefined ? undefined : ctx.host.store.ranges(node.id)?.value;
  const part: Ctx =
    selected !== null && ctx.nodes.length === 1 && node?.id === selected.nodeId
      ? {
          ...ctx,
          part: selected,
          nodes: pieceStyles(ranges ?? [], selected.start, selected.end).map((styles) => ({
            id: node.id,
            type: node.type,
            tag: node.tag,
            context: node.context,
            styles: { ...node.styles, ...styles },
          })),
        }
      : ctx;
  const { fonts } = ctx.host;
  useEffect(() => fonts.load(), [fonts]);
  const families = fonts.families.value;
  const cached = fonts.cached.value;
  const entries = useMemo(() => fontEntries(families, cached), [families, cached]);
  const weights = weightsFor(
    fieldOf(ctx, "font-family").kind === "unset"
      ? effective(ctx, ["font-family"])
      : sharedStack(ctx),
    entries,
  );
  const styled = shows(ctx, false, "font-style");
  const lines = useMessage();
  const font = useMessage();
  return (
    <>
      <Section
        id="typography"
        title="Typography"
        keepsText
        action={
          <button
            type="button"
            class="od-panel-action"
            aria-label="Font style"
            aria-pressed={more.value || styled}
            title={styled ? "Font style (set)" : "Font style"}
            disabled={styled}
            onClick={() => (more.value = !more.value)}
          >
            <Icon of={Settings2} />
          </button>
        }
      >
        <FontControl ctx={ctx} entries={entries} />
        <div class="od-control">
          <div class="od-row">
            <span class="od-cells od-type-cells">
              <span class="od-grow" data-properties="font-weight">
                <BoundField
                  ctx={ctx}
                  properties={["font-weight"]}
                  label="Weight"
                  kind={{ kind: "list", options: weights }}
                  report={font[1]}
                />
              </span>
              <Cell
                ctx={part}
                properties={["font-size"]}
                name="Size"
                icon={ALargeSmall}
                label="Size"
                report={font[1]}
              />
            </span>
          </div>
          <Message message={font[0]} />
        </div>
        <div class="od-control">
          <div class="od-row">
            <span class="od-cells">
              <Cell
                ctx={ctx}
                properties={["line-height"]}
                name="Line height"
                icon={MoveVertical}
                label="Line height"
                report={lines[1]}
              />
              <Cell
                ctx={ctx}
                properties={["letter-spacing"]}
                name="Letter spacing"
                icon={MoveHorizontal}
                label="Letter spacing"
                report={lines[1]}
              />
            </span>
          </div>
          <Message message={lines[0]} />
        </div>
        <ValueControl ctx={ctx} property="text-align" label="Align" kind={TEXT_ALIGN} bare />
        {more.value || styled ? (
          <ValueControl ctx={ctx} property="font-style" label="Style" kind={FONT_STYLES} />
        ) : null}
      </Section>
      <Section id="color" title="Text color" keepsText>
        <ColorControl ctx={part} properties={["color"]} label={null} name="Color" />
      </Section>
    </>
  );
}

/** A stack of the selected nodes when they all have its first family, whatever their fallbacks. */
function sharedStack(ctx: Ctx): string | null {
  const stacks = ctx.nodes.map(({ styles }) =>
    literalOf(readField([styles], "font-family", ctx.tokens)),
  );
  return sharesFamily(stacks) ? (stacks[0] ?? null) : null;
}

/**
 * `font-family`: the family shown, picked from a searchable list, with the whole stack editable as
 * text in it. A Google Fonts family the computer does not have is downloaded once picked.
 */
function FontControl({ ctx, entries }: { ctx: Ctx; entries: readonly FontEntry[] }) {
  const property = "font-family";
  const [message, report] = useMessage();
  const picking = useSignal(false);
  const field = fieldOf(ctx, property);
  const value = field.kind === "value" ? field.value : null;
  /** The family being downloaded for these nodes: what comes of it is said while they show it. */
  const downloading = useSignal<{ family: string } | null>(null);
  const scope = useContext(SelectionScope);
  const shared = sharedStack(ctx);
  const shown = shared === null ? null : shownFamily(shared);
  useEffect(() => {
    downloading.value = null;
  }, [scope]);
  useEffect(() => {
    if (downloading.peek()?.family !== shown) downloading.value = null;
  }, [shown]);
  const pick = async ({ family, source }: FontEntry) => {
    // Each node keeps its own fallbacks.
    const stacks = ctx.nodes.map((node) => ({
      nodeId: node.id,
      stack: fontStack(node.styles[property] ?? null, family),
    }));
    const set = stacks.every(({ stack }) => stack === stacks[0]?.stack)
      ? setAll(ctx, { [property]: stacks[0]?.stack ?? null })
      : runAll(
          ctx,
          stacks.map(({ nodeId, stack }) => ({
            name: "setStyles" as const,
            input: {
              nodeIds: [nodeId],
              declarations: [{ property, value: stack }],
              atomic: true,
            },
          })),
        );
    if (!report(set) || source !== "google") return;
    const request = { family };
    downloading.value = request;
    const added = await ctx.host.fonts.add(family);
    // Other nodes, or another family since: this download is not what the control shows.
    if (downloading.peek() !== request) return;
    downloading.value = null;
    if (!added.ok) message.value = added.message;
  };
  return (
    <div class="od-control" data-properties={property}>
      <div class="od-row">
        {field.kind === "value" && (field.token !== null || isPartial(field)) ? (
          <BoundField ctx={ctx} properties={[property]} label="Font" report={report} />
        ) : (
          <span class="od-box">
            <FontPicker
              open={picking}
              message={message}
              family={shown}
              value={value}
              placeholder={placeholderOf(ctx, field, [property])}
              entries={entries}
              fonts={ctx.host.fonts}
              onPick={(entry) => void pick(entry)}
              onStack={(text) => report(setAll(ctx, { [property]: text === "" ? null : text }))}
            />
            <TokenButton ctx={ctx} properties={[property]} report={report} />
          </span>
        )}
      </div>
      {downloading.value === null ? null : (
        <div class="od-field-note" role="status">
          Downloading {downloading.value.family}…
        </div>
      )}
      {picking.value ? null : <Message message={message} />}
    </div>
  );
}

/**
 * The styles of each piece of `[start, end)` of a text with `ranges` (canonical): a range's, or
 * none for a piece no range covers.
 */
export function pieceStyles(
  ranges: readonly TextRange[],
  start: number,
  end: number,
): Readonly<Styles>[] {
  const pieces: Readonly<Styles>[] = [];
  let at = start;
  for (const range of ranges) {
    if (range.end <= at) continue;
    if (range.start >= end) break;
    if (range.start > at) pieces.push({});
    pieces.push(range.styles);
    at = range.end;
  }
  if (at < end) pieces.push({});
  return pieces;
}

// --- Image --------------------------------------------------------------------------------------

const FITS = keywords("fill", "contain", "cover", "none", "scale-down");

function ImageSection({ ctx }: { ctx: Ctx }) {
  const [message, report] = useMessage();
  const busy = useSignal(false);
  const replace = async () => {
    busy.value = true;
    let chosen: ChosenImage;
    try {
      chosen = await ctx.host.chooseImage();
    } finally {
      busy.value = false;
    }
    if (!chosen.ok) {
      message.value = chosen.reason === "canceled" ? null : chosen.message;
      return;
    }
    const src = chosen.src;
    report(
      runAll(
        ctx,
        ctx.nodes.map((node) => ({
          name: "setImageSource" as const,
          input: { nodeId: node.id, src },
        })),
      ),
    );
  };
  return (
    <Section id="image" title="Image">
      <ValueControl ctx={ctx} property="object-fit" label="Fit" kind={FITS} />
      <ValueControl ctx={ctx} property="object-position" label="Position" />
      <div class="od-control">
        <div class="od-row">
          <button
            type="button"
            class="od-button"
            disabled={busy.value}
            onClick={() => void replace()}
          >
            Replace image…
          </button>
        </div>
        <Message message={message} />
      </div>
    </Section>
  );
}

// --- Transform and filters ----------------------------------------------------------------------

/** A function of a list: what it starts with, and its name as CSS usually writes it. */
type ListFunction = {
  args: string;
  label?: string;
  /** What its number is in when it is a bare 0: its one argument then scrubs. */
  unit?: string;
};

const TRANSFORM_FUNCTIONS: Readonly<Record<string, ListFunction>> = {
  rotate: { args: "15deg", unit: "deg" },
  scale: { args: "1.1", unit: "" },
  scalex: { label: "scaleX", args: "1.1", unit: "" },
  scaley: { label: "scaleY", args: "1.1", unit: "" },
  translate: { args: "10px,10px", unit: "px" },
  translatex: { label: "translateX", args: "10px", unit: "px" },
  translatey: { label: "translateY", args: "10px", unit: "px" },
  skew: { args: "10deg,0deg", unit: "deg" },
  skewx: { label: "skewX", args: "10deg", unit: "deg" },
  skewy: { label: "skewY", args: "10deg", unit: "deg" },
  matrix: { args: "1,0,0,1,0,0" },
};

const FILTER_FUNCTIONS: Readonly<Record<string, ListFunction>> = {
  blur: { args: "4px" },
  brightness: { args: "1.2" },
  contrast: { args: "1.2" },
  "drop-shadow": { args: "0 2px 4px rgba(0,0,0,.3)" },
  grayscale: { args: "100%" },
  "hue-rotate": { args: "90deg" },
  invert: { args: "100%" },
  opacity: { args: "50%" },
  saturate: { args: "1.5" },
  sepia: { args: "100%" },
};

/** `transform`, and the point it turns and scales around once something does. */
function TransformControls({ ctx }: { ctx: Ctx }) {
  return (
    <>
      <FunctionList
        ctx={ctx}
        property="transform"
        label="Transform"
        functions={TRANSFORM_FUNCTIONS}
        first="rotate"
        read={readTransformList}
        serialize={serializeTransforms}
      />
      {shows(ctx, false, "transform", "rotate", "scale", "transform-origin") ? (
        <ValueControl ctx={ctx} property="transform-origin" label="Origin" />
      ) : null}
    </>
  );
}

function FilterList(props: { ctx: Ctx; property: "filter" | "backdrop-filter"; label: string }) {
  return (
    <FunctionList
      {...props}
      functions={FILTER_FUNCTIONS}
      first="blur"
      read={(styles) => readFilterList(styles, props.property)}
      serialize={serializeFilters}
    />
  );
}

type FunctionCall = FilterFunction | TransformFunction;

/** A property that is a list of functions, each with its arguments. Add adds `first`. */
function FunctionList(props: {
  ctx: Ctx;
  property: string;
  label: string;
  functions: Readonly<Record<string, ListFunction>>;
  first: string;
  read(styles: Readonly<Styles>): ListState<FunctionCall>;
  serialize(items: readonly FunctionCall[]): string;
}) {
  const { ctx, label, functions } = props;
  const options = Object.entries(functions).map(([value, one]) => ({
    value,
    label: one.label ?? value,
  }));
  return (
    <ListControl
      ctx={ctx}
      property={props.property}
      label={label}
      add={`Add a ${label.toLowerCase()} function`}
      added={() => ({ name: props.first, args: functions[props.first]?.args ?? "" })}
      read={props.read}
      serialize={props.serialize}
      item={(fn, i, list) => {
        const unit = functions[fn.name]?.unit;
        const setArgs = (args: string, live = false) =>
          list.edit(i, (item) => ({ ...item, args }), live);
        return (
          <div key={i} class="od-row od-list-item" data-index={i}>
            <Dropdown
              label={`${label} ${i + 1} function`}
              value={fn.name}
              options={options}
              onPick={(name) => {
                if (name === null) return;
                list.edit(i, (item) => ({ name, args: functions[name]?.args ?? item.args }));
              }}
            />
            {unit === undefined ? (
              <TextField
                label={`${label} ${i + 1} value`}
                value={fn.args}
                onCommit={(text) => setArgs(text)}
              />
            ) : (
              <PartField
                ctx={ctx}
                icon={MoveHorizontal}
                name="Value"
                label={`${label} ${i + 1} value`}
                value={fn.args}
                number={readPart(fn.args, unit)}
                onSet={setArgs}
              />
            )}
            <RemoveButton
              label={`Remove ${label.toLowerCase()} ${i + 1}`}
              onRemove={() => list.remove(i)}
            />
          </div>
        );
      }}
    />
  );
}

// --- Raw declarations ---------------------------------------------------------------------------

/**
 * What a selected node sets that no section shown has a control for, as `property: value` text:
 * nothing a node carries is invisible. A value emptied removes the property; the last line adds a
 * declaration.
 */
function RawDeclarations({ ctx }: { ctx: Ctx }) {
  const properties = rawProperties(ctx.nodes);
  const [message, report] = useMessage();
  return (
    <Section id="raw" title="CSS declarations" icon={CodeXml}>
      {properties.map((property) => (
        <RawRow key={property} ctx={ctx} property={property} report={report} />
      ))}
      {ctx.host.writable ? (
        <div class="od-row od-raw">
          <TextField
            label="New declaration"
            value={null}
            placeholder="property: value"
            clears
            onCommit={(text) => {
              const colon = text.indexOf(":");
              if (colon <= 0) {
                message.value = "Write a declaration as `property: value`.";
                return false;
              }
              const property = text.slice(0, colon).trim().toLowerCase();
              const value = text.slice(colon + 1).trim();
              return report(setAll(ctx, { [property]: value === "" ? null : value }));
            }}
          />
        </div>
      ) : null}
      <Message message={message} />
    </Section>
  );
}

function RawRow(props: { ctx: Ctx; property: string; report: Report }) {
  return (
    <div class="od-row od-raw" data-properties={props.property}>
      <span class="od-raw-property">{props.property}</span>
      <BoundField
        ctx={props.ctx}
        properties={[props.property]}
        label={props.property}
        report={props.report}
      />
    </div>
  );
}
