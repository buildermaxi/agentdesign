/** @jsxImportSource preact */
import { type NodeId, type PageId, type ParentId, tokensInMode } from "@opendesign/core";
import {
  batch,
  computed,
  type ReadonlySignal,
  type Signal,
  signal,
  untracked,
  useSignalEffect,
} from "@preact/signals";
import {
  ChevronDown,
  ChevronRight,
  Columns3,
  Eye,
  EyeOff,
  Frame,
  Grid2x2,
  Image,
  Lock,
  LockOpen,
  type LucideIcon,
  RectangleEllipsis,
  Rows3,
  Spline,
  SquareDashed,
  Type,
} from "lucide-preact";
import { useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { topmost } from "./gestures.ts";
import { Icon } from "./icon.tsx";
import {
  ancestorsOf,
  flattenRows,
  type FrameLayout,
  frameLayout,
  type LayerDrop,
  layerDrop,
  type LayerRow,
  treeKey,
  visibleRange,
  zoneAt,
} from "./layers-model.ts";
import type { CommandRun } from "./editor.ts";
import type { PanelHost } from "./panel-host.ts";
import type { NodeFields, PanelStore } from "./panel-store.ts";
import { RenameField } from "./rename-field.tsx";

/** The height of a row, in CSS pixels: every row has it, which is what lets the tree virtualize. */
export const LAYER_ROW_HEIGHT = 33;
/** How far each level is indented, in CSS pixels. */
export const LAYER_INDENT_PX = 16;
/** Rows drawn above and below the visible ones, so a scroll shows no gap before the next render. */
export const LAYER_OVERSCAN = 8;
/** The side of the icons in the pages' and layers' rows and headings, in CSS pixels. */
export const ROW_ICON_PX = 16;
/** Pointer travel, in CSS pixels, below which a press on a row is a click rather than a drag. */
const DRAG_TOLERANCE_PX = 3;
/** How close to the tree's top or bottom edge a drag scrolls it, in CSS pixels. */
const AUTOSCROLL_EDGE_PX = 24;

type Press = {
  pointerId: number;
  id: NodeId;
  x: number;
  y: number;
  /** Shift or the platform modifier: the click adds the row or takes it out. */
  toggle: boolean;
};

type Drag = {
  pointerId: number;
  ids: readonly NodeId[];
  drop: LayerDrop | null;
  /** The pointer, relative to the tree's top, for the refusal's place. */
  at: number;
};

export type LayersProps = {
  host: PanelHost;
  /** The tree's height in CSS pixels; measured from the DOM when absent. */
  height?: number;
  /** ⌘ on a Mac, Ctrl elsewhere: toggles a row in the selection, like Shift. */
  isMac?: boolean;
};

/**
 * The tree of the shown page's layers, virtualized: only the rows in view (and `LAYER_OVERSCAN`
 * around) are in the DOM, so their number depends on the panel's height, not on the document.
 * Each row follows its own node's fields, so a change to one node renders one row.
 */
export function Layers({ host, height, isMac = false }: LayersProps) {
  const { store } = host;
  const state = useMemo(() => {
    const expanded = expandedOf(host);
    const scrollTop = signal(0);
    const viewHeight = signal(height ?? 0);
    const rows = computed(() => {
      const page = host.shownPage.value;
      if (page === null) return [];
      return flattenRows(page, (parent) => store.children(parent).value, expanded.value);
    });
    return {
      expanded,
      scrollTop,
      viewHeight,
      rows,
      range: computed(() =>
        visibleRange(
          rows.value.length,
          LAYER_ROW_HEIGHT,
          scrollTop.value,
          viewHeight.value,
          LAYER_OVERSCAN,
        ),
      ),
      cursor: signal<NodeId | null>(null),
      editing: signal<NodeId | null>(null),
      drag: signal<Drag | null>(null),
      message: signal<string | null>(null),
    };
  }, [host]);
  const { expanded, scrollTop, viewHeight, rows, range, cursor, editing, drag, message } = state;
  const tree = useRef<HTMLDivElement>(null);
  // False once the tree is being removed: its effects' cleanups run before its rows'.
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const press = useRef<Press | null>(null);
  /** The selection the tree last showed: none at first, so the one there at mount shows too. */
  const previous = useRef<readonly NodeId[]>([]);
  /** A scroll asked before the rows it shows were rendered: applied once they are. */
  const pendingScroll = useRef<number | null>(null);

  if (height !== undefined && viewHeight.peek() !== height) viewHeight.value = height;

  // The tree's height, measured, unless given.
  useEffect(() => {
    const element = tree.current;
    const Observer = element?.ownerDocument.defaultView?.ResizeObserver;
    if (height !== undefined || element === null || Observer === undefined) return;
    const observer = new Observer(() => {
      viewHeight.value = element.clientHeight;
    });
    observer.observe(element);
    viewHeight.value = element.clientHeight;
    return () => observer.disconnect();
  }, [height, viewHeight]);

  /** Scrolls the tree just enough to show row `index`. */
  function scrollToRow(index: number): void {
    if (index < 0) return;
    const top = index * LAYER_ROW_HEIGHT;
    const view = viewHeight.peek();
    let next = scrollTop.peek();
    if (top < next) next = top;
    else if (top + LAYER_ROW_HEIGHT > next + view) next = top + LAYER_ROW_HEIGHT - view;
    if (next === scrollTop.peek()) return;
    // The element's own scroll waits for the render: before it, the content may be too short
    // for it, and the browser would clamp it.
    pendingScroll.current = next;
    scrollTop.value = next;
  }

  // After each render, the scroll asked for, then what the browser made of it.
  useLayoutEffect(() => {
    const element = tree.current;
    const next = pendingScroll.current;
    if (element === null || next === null) return;
    pendingScroll.current = null;
    element.scrollTop = next;
    if (element.scrollTop !== scrollTop.peek()) scrollTop.value = element.scrollTop;
  });

  function rowIndex(id: NodeId | null): number {
    return id === null ? -1 : rows.peek().findIndex((row) => row.id === id);
  }

  // A node newly selected, on the canvas or here, shows: its ancestors open, and the tree scrolls
  // to the last one. The cursor follows the selection.
  useSignalEffect(() => {
    const ids = host.selection.value;
    untracked(() => {
      const before = new Set(previous.current);
      previous.current = ids;
      const added = ids.filter((id) => !before.has(id));
      const last = ids.at(-1);
      if (last !== undefined) cursor.value = last;
      if (added.length === 0) return;
      const open = new Set(expanded.peek());
      const size = open.size;
      for (const id of added)
        for (const ancestor of ancestorsOf(id, store.parentOf)) open.add(ancestor);
      if (open.size !== size) expanded.value = open;
      scrollToRow(rowIndex(added.at(-1)!));
    });
  });

  // Another page: the tree starts at its top, the cursor on the selection. Not at mount, where
  // the selection there may have scrolled the tree already.
  const shown = host.shownPage.value;
  const lastPage = useRef(shown);
  useEffect(() => {
    if (lastPage.current === shown) return;
    lastPage.current = shown;
    batch(() => {
      scrollTop.value = 0;
      cursor.value = host.selection.peek().at(-1) ?? null;
      editing.value = null;
      drag.value = null;
    });
    if (tree.current !== null) tree.current.scrollTop = 0;
  }, [shown]);

  function toggleExpanded(id: NodeId): void {
    const open = new Set(expanded.peek());
    if (!open.delete(id)) open.add(id);
    expanded.value = open;
  }

  /** True when the canvas could select node `id`: neither it nor an ancestor hidden or locked. */
  function selectable(id: NodeId): boolean {
    for (let current: ParentId | undefined = id; current !== undefined;) {
      const fields = store.fields(current)?.peek();
      if (fields === undefined) return Object.hasOwn(host.doc.pages, current);
      if (fields.hidden || fields.locked) return false;
      current = store.parentOf(current);
    }
    return false;
  }

  /** Moves the cursor to row `index`, selecting its node when the canvas could. */
  function moveCursor(index: number): void {
    const row = rows.peek()[index];
    if (row === undefined) return;
    cursor.value = row.id;
    if (selectable(row.id)) host.select([row.id]);
    scrollToRow(index);
  }

  function run(name: Parameters<PanelHost["run"]>[0], input: unknown): boolean {
    return report(host.run(name, input));
  }

  function report(result: CommandRun): boolean {
    message.value = result.ok ? null : result.message;
    return result.ok;
  }

  function startRename(id: NodeId | null): void {
    if (host.writable) editing.value = id;
  }

  /** Deletes the selection, or with none the cursor's node while the tree shows its row. */
  function deleteSelection(): void {
    const selected = host.selection.peek();
    const at = cursor.peek();
    const ids = selected.length > 0 ? selected : at !== null && rowIndex(at) >= 0 ? [at] : [];
    if (ids.length > 0) run("deleteNodes", { nodeIds: ids });
  }

  function commitRename(id: NodeId, name: string): void {
    editing.value = null;
    tree.current?.focus();
    const current = store.fields(id)?.peek();
    if (current === undefined || name === current.name) return;
    if (name === "") {
      message.value = "A layer's name cannot be empty.";
      return;
    }
    run("setNodeProps", { nodeIds: [id], name });
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (isTextField(event.target)) return;
    if (event.key === "Escape" && drag.peek() !== null) {
      event.preventDefault();
      endDrag();
      return;
    }
    // The tree's navigation keys are its own, even where they do nothing: the canvas would
    // nudge the selection with them.
    if (NAVIGATION_KEYS.has(event.key) && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      const action = treeKey(rows.peek(), rowIndex(cursor.peek()), event.key);
      if (action?.kind === "cursor") moveCursor(action.row);
      else if (action !== null) toggleExpanded(action.id);
      return;
    }
    const bare = !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    const at = rowIndex(cursor.peek());
    if (!host.writable) return;
    if (bare && (event.key === "Enter" || event.key === "F2") && at >= 0) {
      event.preventDefault();
      // Its row may be scrolled out of view: shown first, its field opens where it can be seen.
      scrollToRow(at);
      startRename(cursor.peek());
      return;
    }
    if (bare && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      deleteSelection();
    }
  }

  /** The drop for the pointer at `clientY`, over the dragged `ids`. */
  function dropAt(clientY: number, ids: readonly NodeId[]): { drop: LayerDrop | null; at: number } {
    const element = tree.current;
    const page = host.shownPage.peek();
    if (element === null || page === null) return { drop: null, at: 0 };
    const top = element.getBoundingClientRect().top;
    const at = clientY - top;
    const y = at + scrollTop.peek();
    const list = rows.peek();
    const index = Math.max(0, Math.floor(y / LAYER_ROW_HEIGHT));
    const row = list[index];
    const zone =
      row === undefined
        ? "after"
        : zoneAt(
            y - index * LAYER_ROW_HEIGHT,
            LAYER_ROW_HEIGHT,
            store.fields(row.id)?.peek().type === "Frame",
          );
    const childrenOf = (parent: ParentId) => store.children(parent).peek();
    return {
      drop: layerDrop(host.doc, page, list, Math.min(index, list.length), zone, ids, childrenOf),
      at,
    };
  }

  /** True when node `id` or one of its ancestors is locked: the canvas cannot move it either. */
  function lockedFrom(id: NodeId): boolean {
    for (let current: ParentId | undefined = id; current !== undefined;) {
      const fields = store.fields(current)?.peek();
      if (fields === undefined) return !Object.hasOwn(host.doc.pages, current);
      if (fields.locked) return true;
      current = store.parentOf(current);
    }
    return true;
  }

  /** The nodes a drag from row `id` moves: the selection when the row is in it, else the row. */
  function draggedIds(id: NodeId): NodeId[] {
    const selected = host.selection.peek();
    const page = host.shownPage.peek();
    if (!selected.includes(id) || page === null) return [id];
    const kept = topmost(
      selected.filter((one) => !lockedFrom(one)),
      (one) => store.parentOf(one),
    );
    return documentOrder(kept, page, (parent) => store.children(parent).peek());
  }

  /**
   * True while every dragged node is still on the shown page, with no lock on it or above: an
   * agent's write may have deleted, moved or locked one since the drag began, and then it stops
   * there. It reads signals, so an effect that calls it follows each of those changes.
   */
  function stillDraggable(ids: readonly NodeId[]): boolean {
    const page = host.shownPage.value;
    return ids.every((id) => {
      for (let at: ParentId = id; at !== page;) {
        const fields = store.fields(at)?.value;
        const parent = store.parentOf(at);
        if (fields === undefined || fields.locked || parent === undefined) return false;
        if (!store.children(parent).value.includes(at)) return false;
        at = parent;
      }
      return true;
    });
  }

  // A drag ends as soon as a change makes it invalid, not at the pointer's next move: a lock
  // lifted before the release would otherwise let it through.
  useSignalEffect(() => {
    const current = drag.value;
    if (current !== null && !stillDraggable(current.ids)) untracked(endDrag);
  });

  function endDrag(): void {
    const current = drag.peek();
    drag.value = null;
    if (current !== null && tree.current?.hasPointerCapture?.(current.pointerId)) {
      tree.current.releasePointerCapture(current.pointerId);
    }
  }

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (target === null || target.closest("button, input") !== null) return;
    const row = target.closest<HTMLElement>("[data-layer-id]");
    tree.current?.focus();
    if (row === null) return;
    // Not captured yet: a capture would send the click and the double click to the tree, not
    // to the row's name.
    press.current = {
      pointerId: event.pointerId,
      id: row.dataset.layerId!,
      x: event.clientX,
      y: event.clientY,
      toggle: event.shiftKey || (isMac ? event.metaKey : event.ctrlKey),
    };
  }

  function onPointerMove(event: PointerEvent): void {
    const current = drag.peek();
    if (current !== null && current.pointerId === event.pointerId) {
      if (!stillDraggable(current.ids)) {
        endDrag();
        return;
      }
      autoscroll(event.clientY);
      drag.value = { ...current, ...dropAt(event.clientY, current.ids) };
      return;
    }
    const pressed = press.current;
    if (pressed === null || pressed.pointerId !== event.pointerId) return;
    // Released outside the tree, where its release did not come: the press is over.
    if ((event.buttons & 1) === 0) {
      press.current = null;
      return;
    }
    const travel = Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y);
    if (travel <= DRAG_TOLERANCE_PX) return;
    press.current = null;
    if (!host.writable || lockedFrom(pressed.id)) return;
    const ids = draggedIds(pressed.id);
    if (ids.length === 0) return;
    // The drag follows the pointer out of the tree, and ends where it is released.
    try {
      tree.current?.setPointerCapture?.(event.pointerId);
    } catch {
      // A pointer already gone cannot be captured: its release never comes here.
    }
    drag.value = { pointerId: event.pointerId, ids, ...dropAt(event.clientY, ids) };
  }

  function onPointerUp(event: PointerEvent): void {
    const current = drag.peek();
    if (current !== null && current.pointerId === event.pointerId) {
      const valid = stillDraggable(current.ids);
      const { drop } = valid ? dropAt(event.clientY, current.ids) : { drop: null };
      endDrag();
      if (drop?.ok === true) {
        report(host.moveNodes({ nodeIds: current.ids, parent: drop.parent, index: drop.index }));
      }
      return;
    }
    const pressed = press.current;
    if (pressed === null || pressed.pointerId !== event.pointerId) return;
    press.current = null;
    cursor.value = pressed.id;
    if (!selectable(pressed.id)) return;
    const selected = host.selection.peek();
    if (!pressed.toggle) host.select([pressed.id]);
    else if (selected.includes(pressed.id)) host.select(selected.filter((id) => id !== pressed.id));
    else host.select([...selected, pressed.id]);
  }

  function onPointerCancel(): void {
    press.current = null;
    endDrag();
  }

  function autoscroll(clientY: number): void {
    const element = tree.current;
    if (element === null) return;
    const box = element.getBoundingClientRect();
    const step =
      clientY < box.top + AUTOSCROLL_EDGE_PX
        ? -LAYER_ROW_HEIGHT / 2
        : clientY > box.bottom - AUTOSCROLL_EDGE_PX
          ? LAYER_ROW_HEIGHT / 2
          : 0;
    if (step === 0) return;
    const max = Math.max(0, rows.peek().length * LAYER_ROW_HEIGHT - viewHeight.peek());
    const next = Math.min(max, Math.max(0, scrollTop.peek() + step));
    scrollTop.value = next;
    element.scrollTop = next;
  }

  const list = rows.value;
  const { start, end } = range.value;
  const selected = new Set(host.selection.value);
  const working = host.working.value;
  const dragging = drag.value;
  const drop = dragging?.drop ?? null;
  const cursorId = cursor.value;
  const editingId = editing.value;
  const page = shown;

  return (
    <div class="od-layers">
      <div class="od-panel-heading">Layers</div>
      <div
        ref={tree}
        class="od-layers-tree"
        role="tree"
        aria-label="Layers"
        aria-multiselectable="true"
        tabIndex={0}
        data-dragging={dragging === null ? undefined : drop?.ok === false ? "refused" : "ok"}
        aria-activedescendant={
          cursorId !== null && list.slice(start, end).some((row) => row.id === cursorId)
            ? rowElementId(cursorId)
            : undefined
        }
        onScroll={(event) => {
          scrollTop.value = (event.currentTarget as HTMLElement).scrollTop;
        }}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        <div class="od-layers-content" style={{ height: `${list.length * LAYER_ROW_HEIGHT}px` }}>
          {list.slice(start, end).map((row, i) => (
            <Row
              key={row.id}
              row={row}
              index={start + i}
              fields={store.fields(row.id)}
              styles={store.styles(row.id)}
              host={host}
              selected={selected.has(row.id)}
              cursor={row.id === cursorId}
              editing={row.id === editingId}
              agents={working.get(row.id)}
              dropInto={drop?.ok === true && drop.zone === "into" && drop.row === start + i}
              onToggle={() => toggleExpanded(row.id)}
              onFlag={(flag, value) => run("setNodeProps", { nodeIds: [row.id], [flag]: value })}
              onRename={() => startRename(row.id)}
              onRenamed={(name) => commitRename(row.id, name)}
              onRenameGone={(name) => {
                // Not when the whole tree goes, with its document: only a row that left it.
                if (live.current) commitRename(row.id, name);
              }}
              onRenameCancel={() => {
                editing.value = null;
                tree.current?.focus();
              }}
            />
          ))}
          {drop?.ok === true && drop.zone !== "into" ? (
            <div
              class="od-layers-drop-line"
              style={{
                top: `${(drop.row + (drop.zone === "after" ? 1 : 0)) * LAYER_ROW_HEIGHT - 1}px`,
                left: `${indent(drop.depth)}px`,
              }}
            />
          ) : null}
        </div>
        {page === null ? (
          <p class="od-panel-empty">No page.</p>
        ) : list.length === 0 ? (
          <p class="od-panel-empty">No layers on this page.</p>
        ) : null}
      </div>
      {dragging !== null && drop?.ok === false ? (
        <div
          class="od-layers-refusal"
          role="status"
          style={{ top: `${(tree.current?.offsetTop ?? 0) + dragging.at + 12}px` }}
        >
          {drop.message}
        </div>
      ) : null}
      {message.value !== null ? (
        <div class="od-panel-message" role="status">
          {message.value}
        </div>
      ) : null}
    </div>
  );
}

type RowProps = {
  row: LayerRow;
  index: number;
  fields: ReadonlySignal<NodeFields> | undefined;
  styles: ReturnType<PanelStore["styles"]>;
  host: PanelHost;
  selected: boolean;
  cursor: boolean;
  editing: boolean;
  agents: readonly string[] | undefined;
  dropInto: boolean;
  onToggle(): void;
  onFlag(flag: "hidden" | "locked", value: boolean): void;
  onRename(): void;
  onRenamed(name: string): void;
  onRenameCancel(): void;
  /** The row's rename field went with the row, such as one scrolled out of view. */
  onRenameGone(name: string): void;
};

function Row(props: RowProps) {
  const { row, fields: source } = props;
  // Read here, so a change to this node renders this row and no other.
  const fields = source?.value;
  if (fields === undefined) return null;
  return (
    <div
      id={rowElementId(row.id)}
      class="od-layer-row"
      role="treeitem"
      data-layer-id={row.id}
      aria-level={row.depth + 1}
      aria-selected={props.selected}
      aria-expanded={row.hasChildren ? row.expanded : undefined}
      data-cursor={props.cursor ? "" : undefined}
      data-drop-into={props.dropInto ? "" : undefined}
      data-hidden={fields.hidden ? "" : undefined}
      data-locked={fields.locked ? "" : undefined}
      data-artboard={row.depth === 0 ? "" : undefined}
      style={{ top: `${props.index * LAYER_ROW_HEIGHT}px`, paddingLeft: `${indent(row.depth)}px` }}
    >
      <button
        type="button"
        class="od-layer-toggle"
        tabIndex={-1}
        aria-label={row.expanded ? "Collapse" : "Expand"}
        title={row.expanded ? "Collapse" : "Expand"}
        hidden={!row.hasChildren}
        onClick={props.onToggle}
      >
        <Icon of={row.expanded ? ChevronDown : ChevronRight} size={13} />
      </button>
      {fields.type !== "Frame" ? (
        <TypeIcon type={fields.type} />
      ) : row.depth === 0 ? (
        <TypeIcon type="Artboard" />
      ) : fields.tag === "button" ? (
        <TypeIcon type="Button" />
      ) : (
        <FrameIcon styles={props.styles} host={props.host} />
      )}
      {props.editing ? (
        <RenameField
          name={fields.name}
          onDone={props.onRenamed}
          onCancel={props.onRenameCancel}
          onGone={props.onRenameGone}
        />
      ) : (
        <span
          class="od-layer-name"
          data-derived={fields.named ? undefined : ""}
          onDblClick={props.onRename}
        >
          {fields.name}
        </span>
      )}
      {props.agents !== undefined ? (
        <span class="od-layer-working" title={`${props.agents.join(", ")} working here`}>
          {props.agents.join(", ")}
        </span>
      ) : null}
      {props.host.writable ? (
        <>
          <button
            type="button"
            class="od-layer-flag"
            tabIndex={-1}
            aria-pressed={fields.hidden}
            aria-label={fields.hidden ? "Show" : "Hide"}
            title={fields.hidden ? "Show" : "Hide"}
            onClick={() => props.onFlag("hidden", !fields.hidden)}
          >
            <Icon of={fields.hidden ? EyeOff : Eye} size={ROW_ICON_PX} />
          </button>
          <button
            type="button"
            class="od-layer-flag"
            tabIndex={-1}
            aria-pressed={fields.locked}
            aria-label={fields.locked ? "Unlock" : "Lock"}
            title={fields.locked ? "Unlock" : "Lock"}
            onClick={() => props.onFlag("locked", !fields.locked)}
          >
            <Icon of={fields.locked ? Lock : LockOpen} size={ROW_ICON_PX} />
          </button>
        </>
      ) : (
        <>
          {fields.hidden ? <RowState icon={EyeOff} label="Hidden" /> : null}
          {fields.locked ? <RowState icon={Lock} label="Locked" /> : null}
        </>
      )}
    </div>
  );
}

/** What a row's node is, where nothing changes it. */
function RowState({ icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <span class="od-layer-state" role="img" aria-label={label} title={label}>
      <Icon of={icon} size={ROW_ICON_PX} />
    </span>
  );
}

/** The icon of each type of row; a frame in an artboard, not a button, shows its layout instead. */
const ICONS: Record<Exclude<NodeFields["type"], "Frame"> | "Artboard" | "Button", LucideIcon> = {
  Artboard: Frame,
  Button: RectangleEllipsis,
  Text: Type,
  Image,
  Svg: Spline,
};

const LAYOUT_ICONS: Record<FrameLayout, LucideIcon> = {
  rows: Rows3,
  columns: Columns3,
  grid: Grid2x2,
  none: SquareDashed,
};

function TypeIcon({ type }: { type: keyof typeof ICONS }) {
  return (
    <span class="od-layer-icon" data-type={type}>
      <Icon of={ICONS[type]} size={ROW_ICON_PX} />
    </span>
  );
}

/** A frame's icon: how it lays out its children. Only a change of that renders it again. */
function FrameIcon({ styles, host }: Pick<RowProps, "styles" | "host">) {
  const layout = useMemo(
    () =>
      computed(() => {
        const tokens = tokensInMode(host.store.tokens.value, host.shownMode.value);
        return frameLayout(styles?.value ?? {}, tokens);
      }),
    [styles, host],
  ).value;
  return (
    <span class="od-layer-icon" data-type="Frame" data-layout={layout}>
      <Icon of={LAYOUT_ICONS[layout]} size={ROW_ICON_PX} />
    </span>
  );
}

/** The keys that move in the tree. */
const NAVIGATION_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"]);

/**
 * The rows open in each document's tree: kept while the document is open, so collapsing the
 * panel, which unmounts the tree, closes none.
 */
const EXPANDED = new WeakMap<PanelHost, Signal<ReadonlySet<NodeId>>>();

function expandedOf(host: PanelHost): Signal<ReadonlySet<NodeId>> {
  let found = EXPANDED.get(host);
  if (found === undefined) {
    found = signal<ReadonlySet<NodeId>>(new Set());
    EXPANDED.set(host, found);
  }
  return found;
}

/** Where a row's chevron starts, from the row's left edge: under the headings and page names. */
function indent(depth: number): number {
  return 5 + depth * LAYER_INDENT_PX;
}

function rowElementId(id: NodeId): string {
  return `od-layer-${id}`;
}

function isTextField(target: EventTarget | null): boolean {
  const element = target as Partial<Element> | null;
  return typeof element?.closest === "function" && element.closest("input, textarea") !== null;
}

/** `ids` in document order: depth first from page `page`. */
function documentOrder(
  ids: readonly NodeId[],
  page: PageId,
  childrenOf: (parent: ParentId) => readonly NodeId[],
): NodeId[] {
  const wanted = new Set(ids);
  const out: NodeId[] = [];
  const stack = childrenOf(page).toReversed();
  for (let id = stack.pop(); id !== undefined && out.length < wanted.size; id = stack.pop()) {
    if (wanted.has(id)) out.push(id);
    const children = childrenOf(id);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return out;
}
