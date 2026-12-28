/** @jsxImportSource preact */
import type { Styles } from "@opendesign/core";
import { Minus, Plus } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { Message, useMessage } from "./field-message.tsx";
import { Icon } from "./icon.tsx";
import { type Ctx, fieldOf, setAll, setAllLive, TokenButton, TokenChip } from "./panel-fields.tsx";
import { type ListState, locate, readField } from "./properties-model.ts";
import { TextField } from "./text-field.tsx";

/** Why an edit of one item is refused: the list changed under it (an agent, an undo). */
export const LIST_CHANGED = "The list changed meanwhile: there is no such item to edit any more.";

/** What an item's controls do to the list. */
export type ListEdit<T> = {
  /**
   * Writes the list with item `index` changed: `null` from `change` says the part it was for is
   * gone. `live`: within the open gesture (a scrub, a drag in the color picker).
   */
  edit(index: number, change: (item: T) => T | null, live?: boolean): boolean;
  remove(index: number): boolean;
  /** Says why an edit was not even tried. */
  refuse(message: string): false;
};

/**
 * A property whose value is a list, edited item by item: the shadows of `box-shadow`, the functions
 * of `filter` or `transform`, the tracks of a grid, the one gradient of `background-image`. Every
 * edit writes the whole value. A token shows as its chip, and a value that is no literal list as
 * text. Across nodes whose lists differ it is mixed: a new list replaces all of them.
 */
export function ListControl<T>(props: {
  ctx: Ctx;
  property: string;
  label: string;
  /** What the Add button says. */
  add: string;
  /** What it adds to `items`. */
  added(items: readonly T[]): T;
  /** The most items the list takes: no more are added. */
  max?: number;
  read(styles: Readonly<Styles>): ListState<T>;
  serialize(items: readonly T[]): string;
  item(item: T, index: number, list: ListEdit<T>): ComponentChildren;
}) {
  const { ctx, property, label, read } = props;
  const field = fieldOf(ctx, property);
  const [message, report] = useMessage();
  const [first] = ctx.nodes;
  const state = first === undefined || field.kind === "mixed" ? null : read(first.styles);
  const items = state?.kind === "list" ? state.items : [];
  const write = (next: readonly T[], live = false) =>
    report(
      (live ? setAllLive : setAll)(ctx, {
        [property]: next.length === 0 ? null : props.serialize(next),
      }),
    );
  const refuse = (why: string) => {
    message.value = why;
    return false as const;
  };
  /**
   * Writes the list as it is now, with `change` made to the item that was at `index` when this list
   * rendered (for a typed edit, when the typing began): a change made since then stays.
   */
  const merge = (index: number, change: (item: T) => readonly T[] | null, live?: boolean) => {
    const latest = latestList(ctx, property, read);
    const at = latest === null ? null : locate(items, latest, index);
    if (latest === null || at === null) return refuse(LIST_CHANGED);
    const changed = change(latest[at] as T);
    if (changed === null) return refuse(LIST_CHANGED);
    return write(latest.toSpliced(at, 1, ...changed), live);
  };
  const list: ListEdit<T> = {
    edit: (index, change, live) =>
      merge(
        index,
        (item) => {
          const next = change(item);
          return next === null ? null : [next];
        },
        live,
      ),
    remove: (index) => merge(index, () => []),
    refuse,
  };
  // An empty list is only something to add to.
  if (!ctx.host.writable && field.kind !== "mixed" && (state?.kind ?? "none") === "none") {
    return null;
  }
  return (
    <div class="od-control" data-properties={property}>
      <div class="od-row">
        <span class="od-label">{label}</span>
        {field.kind === "mixed" ? <span class="od-mixed">Mixed</span> : null}
        <span class="od-spacer" />
        <button
          type="button"
          class="od-panel-action"
          aria-label={props.add}
          title={props.add}
          disabled={state?.kind === "raw" || items.length >= (props.max ?? Infinity)}
          onClick={() => write([...items, props.added(items)])}
        >
          <Icon of={Plus} />
        </button>
        <TokenButton ctx={ctx} properties={[property]} report={report} />
      </div>
      {field.kind === "value" && field.token !== null ? (
        <TokenChip ctx={ctx} properties={[property]} report={report} field={field} label={label} />
      ) : state?.kind === "raw" ? (
        <TextField
          label={label}
          value={state.value}
          onCommit={(text) => report(setAll(ctx, { [property]: text === "" ? null : text }))}
        />
      ) : (
        items.map((item, i) => props.item(item, i, list))
      )}
      <Message message={message} />
    </div>
  );
}

/** Takes an item, or a part of one, out of its list. */
export function RemoveButton(props: { label: string; disabled?: boolean; onRemove(): void }) {
  return (
    <button
      type="button"
      class="od-panel-action"
      aria-label={props.label}
      title="Remove"
      disabled={props.disabled}
      onClick={props.onRemove}
    >
      <Icon of={Minus} />
    </button>
  );
}

/**
 * The selected nodes' list in `property` as it is now, read from the store: what a typed edit,
 * committed after other changes, merges into. `null` when it is no single literal list.
 */
function latestList<T>(
  ctx: Ctx,
  property: string,
  read: (styles: Readonly<Styles>) => ListState<T>,
): readonly T[] | null {
  const now = ctx.nodes.map((node) => ctx.host.store.styles(node.id)?.peek() ?? node.styles);
  const [first] = now;
  if (first === undefined || readField(now, property, ctx.tokens).kind === "mixed") return null;
  const state = read(first);
  return state.kind === "list" ? state.items : state.kind === "none" ? [] : null;
}
