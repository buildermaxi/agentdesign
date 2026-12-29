/** @jsxImportSource preact */
import { type CommandName, parseColor, type Tokens } from "@opendesign/core";
import { type Signal, useSignal } from "@preact/signals";
import { Diamond, type LucideIcon, X } from "lucide-preact";
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { ColorPicker } from "./color-picker.tsx";
import { Dropdown } from "./dropdown.tsx";
import type { CommandRun, SelectedText } from "./editor.ts";
import { onCancel, releaseFocus } from "./escape.ts";
import { Message, useMessage } from "./field-message.tsx";
import { Icon } from "./icon.tsx";
import type { ComputedStyle } from "./metrics.ts";
import type { PanelHost } from "./panel-host.ts";
import { type Option, OptionList, Popup } from "./popup.tsx";
import {
  declarations,
  type FieldValue,
  fittingTokens,
  isPartial,
  literalOf,
  readField,
  type Numeric,
  readNumeric,
  resolvedValue,
  scrubPart,
  scrubValue,
  type SelectedNode,
  unsetText,
  unsetValue,
} from "./properties-model.ts";
import { type Segment, Segmented } from "./segmented.tsx";
import { TextField } from "./text-field.tsx";

/**
 * The fields the sections of the properties panel are made of (#61).
 * Each reads its value from the styles of the selected nodes and writes it through a registered
 * command; what applies where none of them sets it shows muted, in the value's place.
 */

/** What every control reads: the host, the selected nodes, the tokens. */
export type Ctx = {
  host: PanelHost;
  nodes: readonly SelectedNode[];
  tokens: Readonly<Tokens>;
  /** A selected node's computed style on the canvas, `null` when the canvas does not hold it. */
  computed(id: string): ComputedStyle | null;
  /** A scrub or a drag in a color picker is under way: the controls keep their fields (`useSteady`). */
  dragging: Signal<boolean>;
  /** Set when the control writes to this part of the selected text, not to the node. */
  part?: SelectedText;
};

export type Report = (result: CommandRun) => boolean;

// --- Writing ------------------------------------------------------------------------------------

export const nodeIds = (ctx: Ctx) => ctx.nodes.map((node) => node.id);

/** The command that sets `values`: on the selected part of a text (`ctx.part`), or on every node. */
function styleCommand(
  ctx: Ctx,
  values: Record<string, string | null>,
): { name: CommandName; input: unknown } {
  const list = declarations(values);
  return ctx.part !== undefined
    ? { name: "setTextStyles", input: { ...ctx.part, declarations: list, atomic: true } }
    : { name: "setStyles", input: { nodeIds: nodeIds(ctx), declarations: list, atomic: true } };
}

/** Sets `values` on every selected node, all or nothing: one command, one history entry. */
export function setAll(ctx: Ctx, values: Record<string, string | null>): CommandRun {
  const { name, input } = styleCommand(ctx, values);
  return ctx.host.run(name, input);
}

/** The same within the open gesture: a scrub or a drag in the color picker. */
export function setAllLive(ctx: Ctx, values: Record<string, string | null>): CommandRun {
  const { name, input } = styleCommand(ctx, values);
  return ctx.host.gesture.run(name, input);
}

/** `value` for each of `properties`. */
export const each = (properties: readonly string[], value: string | null) =>
  Object.fromEntries(properties.map((property) => [property, value]));

/**
 * Runs one command per step as one gesture: kept when every step succeeds, dropped as a whole at
 * the first refusal (a tag change on several nodes, a sizing mode, a replaced image).
 */
export function runAll(
  ctx: Ctx,
  steps: readonly { name: CommandName; input: unknown }[],
): CommandRun {
  // A gesture still open (a nudge) is not this edit's: it ends first.
  ctx.host.gesture.end(true);
  let last: CommandRun = { ok: true, output: {} };
  for (const step of steps) {
    last = ctx.host.gesture.run(step.name, step.input);
    if (!last.ok) {
      ctx.host.gesture.end(false);
      return last;
    }
  }
  ctx.host.gesture.end(true);
  return last;
}

// --- Reading ------------------------------------------------------------------------------------

/** `property` across the selected nodes. */
export const fieldOf = (ctx: Ctx, property: string): FieldValue =>
  readField(
    ctx.nodes.map((node) => node.styles),
    property,
    ctx.tokens,
  );

/**
 * The value of `properties` that applies to the selected nodes though none sets it (inherited, the
 * browser's for the tag, CSS's own), `null` when they do not all have the same.
 */
export function effective(ctx: Ctx, properties: readonly string[]): string | null {
  let shared: string | null = null;
  for (const node of ctx.nodes) {
    for (const property of properties) {
      const value = unsetValue(
        property,
        () => ctx.computed(node.id)?.getPropertyValue(property) ?? null,
      );
      if (shared !== null && shared !== value) return null;
      shared = value;
    }
  }
  return shared;
}

/** The text a field shows for a value: the stored value, nothing when unset or mixed. */
const fieldText = (field: FieldValue) => (field.kind === "value" ? field.value : null);

/** What a field shows in place of a value: what applies without one, or that values differ. */
export function placeholderOf(ctx: Ctx, field: FieldValue, properties: readonly string[]): string {
  if (field.kind === "value") return "";
  const value = field.kind === "mixed" ? null : effective(ctx, properties);
  return value === null ? "Mixed" : unsetText(properties[0] ?? "", value);
}

/**
 * `value` as it was when the drag under way began, else as it is: what decides the fields a control
 * has. A scrub passes through values that would change them (the four sides equal), and a field
 * taken away mid-scrub would end it there.
 */
export function useSteady<T>(ctx: Ctx, value: T): T {
  const kept = useRef(value);
  if (!ctx.dragging.value) kept.current = value;
  return kept.current;
}

// --- Tokens -------------------------------------------------------------------------------------

/** The tokens every one of `properties` accepts, by name. */
function tokensFor(ctx: Ctx, properties: readonly string[]): readonly string[] {
  const [first, ...rest] = properties;
  if (first === undefined) return [];
  return fittingTokens(first, ctx.tokens).filter((name) =>
    rest.every((property) => fittingTokens(property, ctx.tokens).includes(name)),
  );
}

type TokenTarget = { ctx: Ctx; properties: readonly string[]; report: Report };

/** The list of the tokens `properties` accept, opened from `anchor`: picking one binds them all. */
function TokenMenu(
  props: TokenTarget & {
    anchor: RefObject<HTMLElement | null>;
    current: string | null;
    onClose(): void;
  },
) {
  const { ctx, properties, report } = props;
  return (
    <Popup anchor={props.anchor} class="od-menu" onClose={props.onClose}>
      <OptionList
        label="Tokens"
        selected={props.current}
        options={tokensFor(ctx, properties).map((name) => ({
          value: name,
          label: name,
          hint: resolvedValue(ctx.tokens, name),
          code: true,
        }))}
        onPick={(name) => {
          props.onClose();
          report(setAll(ctx, each(properties, `var(${name})`)));
        }}
        onClose={props.onClose}
      />
    </Popup>
  );
}

/** Opens the tokens `properties` accept. Absent when none does. */
export function TokenButton(props: TokenTarget) {
  const open = useSignal(false);
  const button = useRef<HTMLButtonElement>(null);
  if (tokensFor(props.ctx, props.properties).length === 0) return null;
  return (
    <span class="od-token-picker" data-open={open.value ? "" : undefined}>
      <button
        ref={button}
        type="button"
        class="od-panel-action"
        aria-label="Use a token"
        aria-haspopup="listbox"
        aria-expanded={open.value}
        title="Use a token"
        onClick={() => (open.value = !open.value)}
      >
        <Icon of={Diamond} size={12} />
      </button>
      {open.value ? (
        <TokenMenu {...props} anchor={button} current={null} onClose={() => (open.value = false)} />
      ) : null}
    </span>
  );
}

/**
 * A token reference: its name and the value it resolves to (a gradient drawn, not written), which
 * open the list of tokens; its button writes that value instead.
 */
export function TokenChip(
  props: TokenTarget & { field: Extract<FieldValue, { kind: "value" }>; label: string },
) {
  const { ctx, properties, report, field } = props;
  const open = useSignal(false);
  const button = useRef<HTMLButtonElement>(null);
  const gradient =
    field.resolved !== null && ctx.tokens.items[field.token ?? ""]?.type === "gradient";
  return (
    <span class="od-token-chip" title={`${field.token}: ${field.resolved ?? "missing"}`}>
      <button
        ref={button}
        type="button"
        class="od-token-bound"
        aria-label={`${props.label}: ${field.token}`}
        aria-haspopup="listbox"
        aria-expanded={open.value}
        onClick={() => (open.value = !open.value)}
      >
        <span class="od-token-name">{field.token}</span>
        {gradient ? (
          // Too long to read in a chip: seen instead. Its value is in the chip's title.
          <span
            class="od-swatch od-token-gradient"
            style={{ backgroundImage: field.resolved ?? "" }}
          />
        ) : (
          <span class="od-token-value">{field.resolved ?? "missing"}</span>
        )}
      </button>
      {field.resolved === null ? null : (
        <button
          type="button"
          class="od-panel-action"
          aria-label={`Detach ${field.token}`}
          title="Use the value instead of the token"
          onClick={() => report(setAll(ctx, each(properties, field.resolved)))}
        >
          <Icon of={X} size={12} />
        </button>
      )}
      {open.value ? (
        <TokenMenu
          ctx={ctx}
          properties={properties}
          report={report}
          anchor={button}
          current={field.token}
          onClose={() => (open.value = false)}
        />
      ) : null}
    </span>
  );
}

// --- Fields -------------------------------------------------------------------------------------

/** How a value is edited: typed, or picked among keywords, from a list or side by side. */
export type Kind =
  | { kind: "text" }
  | { kind: "list"; options: readonly Option[] }
  | { kind: "segments"; segments: readonly Segment[] };

const TEXT: Kind = { kind: "text" };

/** CSS keywords as the lines of a list. */
export const keywords = (...values: string[]): Kind => ({
  kind: "list",
  options: values.map((value) => ({ value, label: value })),
});

/** What the line of a list that takes the value away says. */
const UNSET_LINE = "Default";

/**
 * The value of `properties` (the same on each node wherever this field shows), set as one. A token
 * reference shows the token's name and value; a value that holds a token among other things is text
 * whatever the `kind`. Its token button, shown under the pointer, binds them all to one token.
 */
export function BoundField(
  props: TokenTarget & {
    /** The accessible name of the field. */
    label: string;
    kind?: Kind;
  },
) {
  const { ctx, properties, report, label } = props;
  const kind = props.kind ?? TEXT;
  const field = fieldOf(ctx, properties[0] ?? "");
  const set = (value: string | null) => report(setAll(ctx, each(properties, value)));
  if (field.kind === "value" && field.token !== null) {
    return (
      <TokenChip ctx={ctx} properties={properties} report={report} field={field} label={label} />
    );
  }
  const placeholder = placeholderOf(ctx, field, properties);
  if (kind.kind === "segments" && !isPartial(field)) {
    return (
      <Segmented
        label={label}
        value={fieldText(field)}
        segments={kind.segments}
        fallback={field.kind === "unset" ? effective(ctx, properties) || null : null}
        unsets
        onPick={set}
      />
    );
  }
  return (
    <span class="od-box">
      {kind.kind === "list" && !isPartial(field) ? (
        <Dropdown
          label={label}
          value={fieldText(field)}
          options={kind.options}
          mixed={field.kind === "mixed"}
          // As its line in the list says it: `400 Regular`.
          placeholder={
            kind.options.find((option) => option.value === placeholder)?.label ?? placeholder
          }
          unset={UNSET_LINE}
          onPick={set}
        />
      ) : (
        <TextField
          label={label}
          value={fieldText(field)}
          placeholder={placeholder}
          onCommit={(text) => set(text === "" ? null : text)}
        />
      )}
      <TokenButton ctx={ctx} properties={properties} report={report} />
    </span>
  );
}

/**
 * One property, set on every selected node: its label, its field and what went wrong. `bare` leaves
 * the label out, where the values say what they are: it is still the field's name.
 */
export function ValueControl(props: {
  ctx: Ctx;
  property: string;
  label: string;
  bare?: boolean;
  kind?: Kind;
  /** The label scrubs the number. */
  scrub?: boolean;
}) {
  const { ctx, property, label } = props;
  const [message, report] = useMessage();
  return (
    <div class="od-control" data-properties={property}>
      <div class="od-row">
        {props.bare === true ? null : props.scrub === true ? (
          <ScrubLabel ctx={ctx} properties={[property]} report={report}>
            {label}
          </ScrubLabel>
        ) : (
          <span class="od-label">{label}</span>
        )}
        <BoundField
          ctx={ctx}
          properties={[property]}
          label={label}
          report={report}
          {...(props.kind === undefined ? {} : { kind: props.kind })}
        />
      </div>
      <Message message={message} />
    </div>
  );
}

/**
 * One of the fields that share a row (a side of the padding, a corner of the radius, a gap): the
 * icon or the letter that says which, and scrubs it, then the field, in one box, and `end` after it.
 */
export function Cell(
  props: TokenTarget & {
    name: string;
    icon: LucideIcon | string;
    /** The field's accessible name. */
    label: string;
    end?: ComponentChildren;
  },
) {
  const { ctx, properties, report, name } = props;
  return (
    <span class="od-cell" data-properties={properties.join(" ")}>
      <ScrubLabel ctx={ctx} properties={properties} report={report} icon title={name}>
        {typeof props.icon === "string" ? (
          props.icon
        ) : (
          <Icon of={props.icon} size={15} label={name} />
        )}
      </ScrubLabel>
      <BoundField ctx={ctx} properties={properties} label={props.label} report={report} />
      {props.end}
    </span>
  );
}

/**
 * A field's label that scrubs its number: the value of every selected node. An unset number starts
 * from the one that applies. A value that is no plain number (a keyword, `calc()`, a token) does
 * not scrub.
 */
export function ScrubLabel(props: {
  ctx: Ctx;
  properties: readonly string[];
  report: Report;
  /** The label is an icon in a `Cell`, not a word in the labels' column. */
  icon?: boolean;
  title?: string;
  children: ComponentChildren;
}) {
  const { ctx, properties } = props;
  const property = properties[0] ?? "";
  const field = fieldOf(ctx, property);
  const start = readNumeric(
    field.kind === "unset"
      ? effective(ctx, properties)
      : field.kind === "value" && field.token === null
        ? field.value
        : null,
  );
  return (
    <ScrubHandle
      ctx={ctx}
      valueAt={
        field.kind === "unset" || start !== null
          ? (delta, big) => scrubValue(property, start, delta, big)
          : null
      }
      onLive={(value) => props.report(setAllLive(ctx, each(properties, value)))}
      icon={props.icon === true}
      title={props.title}
    >
      {props.children}
    </ScrubHandle>
  );
}

/**
 * What scrubs a number: dragging it sideways writes a value per pixel of travel (Shift: ten steps),
 * as one gesture, so one history entry. Escape cancels it.
 */
export function ScrubHandle(props: {
  ctx: Ctx;
  /**
   * The value `delta` pixels away from where the drag started, as the number was then (the one of
   * the render it started in). `null` when there is no number to scrub.
   */
  valueAt: ((delta: number, big: boolean) => string) | null;
  /** Writes a value within the open gesture; `false` when it is refused, which ends the drag. */
  onLive(value: string): boolean;
  icon?: boolean;
  title?: string | undefined;
  children: ComponentChildren;
}) {
  const { ctx } = props;
  const valueAt = ctx.host.writable ? props.valueAt : null;
  const drag = useRef<{
    pointerId: number;
    x: number;
    valueAt: (delta: number, big: boolean) => string;
    last: string | null;
    stopListening: () => void;
  } | null>(null);
  const end = (keep: boolean) => {
    const current = drag.current;
    if (current === null) return;
    drag.current = null;
    current.stopListening();
    ctx.dragging.value = false;
    ctx.host.gesture.end(keep);
  };
  // Unmounted mid-scrub (the node deselected or removed, the control hidden), the scrub ends as
  // it stands, and its listeners go with it.
  const ending = useRef(end);
  ending.current = end;
  useEffect(() => () => ending.current(true), []);
  return (
    <span
      class={props.icon === true ? "od-cell-icon" : "od-label"}
      data-scrub={valueAt === null ? undefined : ""}
      title={props.title}
      onPointerDown={(event) => {
        // One scrub at a time: a second pointer starts nothing.
        if (valueAt === null || event.button !== 0 || drag.current !== null) return;
        event.preventDefault();
        const element = event.currentTarget as HTMLElement;
        element.setPointerCapture?.(event.pointerId);
        releaseFocus(element);
        // The scrub is a gesture of its own: one still open (a nudge) ends first.
        ctx.host.gesture.end(true);
        ctx.dragging.value = true;
        drag.current = {
          pointerId: event.pointerId,
          x: event.clientX,
          valueAt,
          last: null,
          stopListening: onCancel(element, ctx.host.gesture.interrupted, () => end(false)),
        };
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (current === null || current.pointerId !== event.pointerId) return;
        const value = current.valueAt(event.clientX - current.x, event.shiftKey);
        if (value === current.last) return;
        current.last = value;
        if (!props.onLive(value)) end(false);
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId === event.pointerId) end(true);
      }}
      onPointerCancel={(event) => {
        if (drag.current?.pointerId === event.pointerId) end(false);
      }}
    >
      {props.children}
    </span>
  );
}

/**
 * One part of a value (a track, a stop's position, a function's argument): the icon that says
 * which, and scrubs its number, then its text, in one box.
 */
export function PartField(props: {
  ctx: Ctx;
  icon: LucideIcon;
  /** What the icon says, and the field's accessible name. */
  name: string;
  label: string;
  value: string | null;
  placeholder?: string;
  /** Its number, `null` when it has none to scrub. */
  number: Numeric | null;
  /** The least its number may be. */
  min?: number;
  /** Writes the part: typed, or (`live`) scrubbed, within the open gesture. */
  onSet(text: string, live: boolean): boolean;
}) {
  const { number } = props;
  return (
    <span class="od-cell">
      <ScrubHandle
        ctx={props.ctx}
        icon
        title={props.name}
        valueAt={number === null ? null : (delta, big) => scrubPart(number, delta, big, props.min)}
        onLive={(value) => props.onSet(value, true)}
      >
        <Icon of={props.icon} size={15} label={props.name} />
      </ScrubHandle>
      <TextField
        label={props.label}
        value={props.value}
        placeholder={props.placeholder ?? ""}
        onCommit={(text) => props.onSet(text, false)}
      />
    </span>
  );
}

// --- Colors -------------------------------------------------------------------------------------

/** A color's square, over a checkerboard that shows its alpha. `null` or not a color, it is striped. */
export function swatchProps(value: string | null) {
  const color = value === null ? null : parseColor(value);
  return color === null ? { "data-empty": "" } : { style: { "--od-swatch": value ?? "" } };
}

/**
 * A color of `properties` (the same on each node wherever this field shows): its swatch opens the
 * picker below, its field takes any color `core` accepts, its token button lists the color tokens.
 */
export function ColorControl(props: {
  ctx: Ctx;
  properties: readonly string[];
  /** In the labels' column: none (`null`) when the section or the row above says it. */
  label: string | null;
  /** The field's accessible name: the label by default. */
  name?: string;
}) {
  const { ctx, properties, label, name = label ?? "" } = props;
  const field = fieldOf(ctx, properties[0] ?? "");
  const open = useSignal(false);
  const [message, report] = useMessage();
  // Unset, it shows the color that applies, from which the picker starts: none if transparent.
  const applies = field.kind === "unset" ? effective(ctx, properties) : null;
  const shown = applies !== null && (parseColor(applies)?.a ?? 0) > 0 ? applies : literalOf(field);
  // A color a token is part of is edited as text: a pick would replace it whole.
  const partial = isPartial(field);
  return (
    <div class="od-control" data-properties={properties.join(" ")}>
      <div class="od-row">
        {label === null ? null : <span class="od-label">{label}</span>}
        <span class="od-cell">
          {partial ? null : (
            <button
              {...swatchProps(shown)}
              type="button"
              class="od-swatch"
              aria-label={`${name}: pick a color`}
              aria-expanded={open.value}
              onClick={() => (open.value = !open.value)}
            />
          )}
          <BoundField ctx={ctx} properties={properties} label={name} report={report} />
        </span>
      </div>
      {open.value && !partial ? (
        <PanelPicker
          ctx={ctx}
          value={shown}
          tokens={ctx.tokens}
          onSet={(value, live) =>
            report((live ? setAllLive : setAll)(ctx, each(properties, value)))
          }
          onClose={() => (open.value = false)}
        />
      ) : null}
      <Message message={message} />
    </div>
  );
}

/** The color picker below a control: a drag in it is one gesture. */
export function PanelPicker(props: {
  ctx: Ctx;
  value: string | null;
  /** Those it offers. */
  tokens: Readonly<Tokens>;
  /** Writes the color: picked in one go, or (`live`) dragged, within the open gesture. */
  onSet(value: string, live: boolean): boolean;
  onClose(): void;
}) {
  const { ctx } = props;
  return (
    <ColorPicker
      value={props.value}
      tokens={props.tokens}
      doc={ctx.host.doc}
      interrupted={ctx.host.gesture.interrupted}
      onStart={() => {
        ctx.host.gesture.end(true);
        ctx.dragging.value = true;
      }}
      onLive={(value) => props.onSet(value, true)}
      onEnd={(keep) => {
        ctx.dragging.value = false;
        ctx.host.gesture.end(keep);
      }}
      onSet={(value) => props.onSet(value, false)}
      onClose={props.onClose}
    />
  );
}
