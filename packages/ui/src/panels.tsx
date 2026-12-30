/** @jsxImportSource preact */
import type { PageId } from "@opendesign/core";
import { type ReadonlySignal, type Signal, signal } from "@preact/signals";
import { Check, ChevronRight, File, Images, PanelLeft, PanelRight, Plus, X } from "lucide-preact";
import type { ComponentChildren, TargetedKeyboardEvent } from "preact";
import { useMemo, useRef } from "preact/hooks";
import { Icon } from "./icon.tsx";
import { Layers, ROW_ICON_PX } from "./layers.tsx";
import { Properties } from "./properties.tsx";
import { RenameField } from "./rename-field.tsx";
import {
  canvasInsets,
  clampPanelWidth,
  PANEL_MARGIN_PX,
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
  type PanelHost,
  type PanelLayout,
  type RightTab,
  type SidePanel,
} from "./panel-host.ts";
import { StartCard, type StartHost } from "./start-card.tsx";
import { TokensPanel } from "./tokens-panel.tsx";
import { CanvasBars, type ToolbarHost } from "./toolbar.tsx";

export type ShellProps = {
  layout: PanelLayout;
  /** The open document's panels, `null` while none is open. */
  host: ReadonlySignal<PanelHost | null>;
  /** The canvas: an element the shell places between the panels and never renders into. */
  canvas: HTMLElement;
  /** The canvas's toolbar; none while no document is open. */
  toolbar: ToolbarHost;
  isMac?: boolean;
  /** What an empty page offers beside the canvas's own actions; without it, it offers nothing. */
  start?: Pick<StartHost, "connectAgent">;
};

/**
 * The document's page: the canvas, as large as the page, and what floats over it. The pages and
 * layers are on the left, the properties or the tokens on the right, the canvas's bars at the bottom
 * of what is between. Each side panel is resizable and collapsible; its state is the window's.
 */
export function Shell({ layout, host, canvas, toolbar, isMac = false, start }: ShellProps) {
  const current = host.value;
  const left = { side: "left", panel: layout.left, label: "Layers" } as const;
  const right = { side: "right", panel: layout.right, label: "Properties" } as const;
  const insets = canvasInsets(layout);
  return (
    <div class="od-shell">
      <div class="od-canvas-area">
        <Slot element={canvas} />
        {current === null ? null : (
          <div
            class="od-canvas-free"
            data-left={insets.left > 0 ? "" : undefined}
            data-right={insets.right > 0 ? "" : undefined}
            style={{ left: `${insets.left}px`, right: `${insets.right}px` }}
          >
            {start === undefined ? null : (
              <StartCard key={current.key} host={{ ...start, ...toolbar }} panels={current} />
            )}
            <CanvasBars key={current.key} host={toolbar} />
          </div>
        )}
      </div>
      <Side {...left}>
        {current === null ? null : (
          <div key={current.key} class="od-panel-stack">
            <Pages host={current} toggle={<PanelToggle {...left} />} />
            <Layers host={current} isMac={isMac} />
            <button
              type="button"
              class="od-panel-foot"
              onClick={() => toolbar.run("image-library")}
            >
              <Icon of={Images} size={ROW_ICON_PX} />
              <span class="od-panel-foot-name">Image library</span>
              <Icon of={ChevronRight} size={ROW_ICON_PX} />
            </button>
          </div>
        )}
      </Side>
      {layout.agents.value || layout.thread.value ? (
        // The panel shown there instead is not this one's, but its width is.
        <Splitter {...right} />
      ) : (
        <Side {...right}>
          <RightTabs tab={layout.tab} toggle={<PanelToggle {...right} />} />
          {current === null ? null : (
            <div
              key={current.key}
              id={RIGHT_PANEL_ID}
              class="od-panel-scroll"
              role="tabpanel"
              aria-label={RIGHT_TABS.find(({ tab }) => tab === layout.tab.value)?.title}
            >
              {layout.tab.value === "design" ? (
                <Properties host={current} folded={layout.folded} />
              ) : (
                <TokensPanel host={current} folded={layout.folded} />
              )}
            </div>
          )}
        </Side>
      )}
    </div>
  );
}

/** With one of these held, an arrow is a shortcut of the app or of the browser: Back, Forward. */
const isShortcut = (event: KeyboardEvent) => event.altKey || event.ctrlKey || event.metaKey;

const RIGHT_PANEL_ID = "od-right-panel";
const RIGHT_TABS: readonly { tab: RightTab; title: string }[] = [
  { tab: "design", title: "Design" },
  { tab: "tokens", title: "Tokens" },
];

/** What the right panel shows: what is selected, or the tokens of the document. */
function RightTabs({ tab, toggle }: { tab: Signal<RightTab>; toggle: ComponentChildren }) {
  const pick = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (isShortcut(event)) return;
    event.preventDefault();
    event.stopPropagation();
    // There are two: either arrow goes to the other.
    const next = tab.peek() === "design" ? "tokens" : "design";
    tab.value = next;
    event.currentTarget.querySelector<HTMLElement>(`[data-panel-tab="${next}"]`)?.focus();
  };
  return (
    <div class="od-panel-heading od-panel-tabs">
      <div class="od-panel-tablist" role="tablist" aria-label="Panel" onKeyDown={pick}>
        {RIGHT_TABS.map(({ tab: own, title }) => (
          <button
            key={own}
            type="button"
            class="od-panel-tab"
            role="tab"
            data-panel-tab={own}
            aria-selected={tab.value === own}
            aria-controls={RIGHT_PANEL_ID}
            tabIndex={tab.value === own ? 0 : -1}
            onClick={() => (tab.value = own)}
          >
            {title}
          </button>
        ))}
      </div>
      {toggle}
    </div>
  );
}

/** Puts `element`, which the shell does not own, in its place. */
function Slot({ element }: { element: HTMLElement }) {
  return (
    <div
      class="od-canvas-slot"
      ref={(slot) => {
        if (slot !== null && element.parentElement !== slot) slot.append(element);
      }}
    />
  );
}

type SideProps = { side: "left" | "right"; panel: SidePanel; label: string };

/** Collapses a side panel, from its first heading, and opens it back. */
function PanelToggle({ side, panel, label }: SideProps) {
  const collapsed = panel.collapsed.value;
  return (
    <button
      type="button"
      class="od-panel-toggle"
      aria-expanded={!collapsed}
      aria-label={`${collapsed ? "Show" : "Hide"} the ${label.toLowerCase()} panel`}
      title={`${collapsed ? "Show" : "Hide"} ${label.toLowerCase()}`}
      onClick={() => (panel.collapsed.value = !collapsed)}
    >
      <Icon of={side === "left" ? PanelLeft : PanelRight} size={ROW_ICON_PX} />
    </button>
  );
}

/** A side panel and its splitter. Its content holds its `PanelToggle`; collapsed, it is all left. */
function Side(props: SideProps & { children: ComponentChildren }) {
  const { side, panel, label } = props;
  if (panel.collapsed.value) {
    return (
      <aside class="od-panel od-panel-collapsed" data-side={side} aria-label={label}>
        <PanelToggle side={side} panel={panel} label={label} />
      </aside>
    );
  }
  const body = (
    <aside
      class="od-panel"
      data-side={side}
      aria-label={label}
      style={{ width: `${panel.width.value}px` }}
    >
      {props.children}
    </aside>
  );
  const splitter = <Splitter side={side} panel={panel} label={label} />;
  // In the order they are seen, which is the one Tab follows.
  return side === "left" ? (
    <>
      {body}
      {splitter}
    </>
  ) : (
    <>
      {splitter}
      {body}
    </>
  );
}

/** Drag or arrow keys resize a side panel. */
function Splitter(props: SideProps) {
  const { side, panel } = props;
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null);
  /** Rightward growth of the panel per pixel the pointer moves right. */
  const sign = side === "left" ? 1 : -1;
  return (
    <div
      class="od-splitter"
      data-side={side}
      style={{ [side]: `${PANEL_MARGIN_PX + panel.width.value}px` }}
      role="separator"
      aria-orientation="vertical"
      aria-label={`Resize the ${props.label.toLowerCase()} panel`}
      aria-valuenow={panel.width.value}
      aria-valuemin={PANEL_MIN_WIDTH}
      aria-valuemax={PANEL_MAX_WIDTH}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        drag.current = { pointerId: event.pointerId, x: event.clientX, width: panel.width.peek() };
        (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start === null || start.pointerId !== event.pointerId) return;
        panel.width.value = clampPanelWidth(start.width + sign * (event.clientX - start.x));
      }}
      onPointerUp={() => (drag.current = null)}
      onPointerCancel={() => (drag.current = null)}
      onKeyDown={(event) => {
        if (isShortcut(event)) return;
        const step = event.shiftKey ? 64 : 16;
        const delta = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : null;
        if (delta === null) return;
        event.preventDefault();
        panel.width.value = clampPanelWidth(panel.width.peek() + sign * delta);
      }}
    />
  );
}

type PageDrag = { pointerId: number; id: PageId; y: number; moved: boolean; index: number | null };

/**
 * The pages: a click shows one, a double click renames it, the button deletes it, a drag reorders
 * them, and the add button creates one and shows it. A page an agent creates appears here without
 * taking over the canvas. `toggle`, the panel's own, goes in the heading.
 */
export function Pages({ host, toggle }: { host: PanelHost; toggle?: ComponentChildren }) {
  const state = useMemo(
    () => ({
      editing: signal<PageId | null>(null),
      drag: signal<PageDrag | null>(null),
      message: signal<string | null>(null),
    }),
    [host],
  );
  const { editing, drag, message } = state;
  const list = useRef<HTMLUListElement>(null);
  const pages = host.store.pages.value;
  const shown = host.shownPage.value;
  const dragging = drag.value;

  function run(name: Parameters<PanelHost["run"]>[0], input: unknown) {
    const result = host.run(name, input);
    message.value = result.ok ? null : result.message;
    return result;
  }

  function addPage(): void {
    const names = new Set(pages.map((page) => page.name));
    let n = pages.length + 1;
    while (names.has(`Page ${n}`)) n++;
    const result = run("createPage", { name: `Page ${n}` });
    if (result.ok) host.showPage((result.output as { pageId: PageId }).pageId);
  }

  function startRename(id: PageId): void {
    if (host.writable) editing.value = id;
  }

  function rename(id: PageId, name: string): void {
    editing.value = null;
    const current = pages.find((page) => page.id === id);
    if (current === undefined || current.name === name) return;
    if (name === "") {
      message.value = "A page's name cannot be empty.";
      return;
    }
    run("renamePage", { pageId: id, name });
  }

  /** The index a dragged page lands at, counted without it, for the pointer at `clientY`. */
  function indexAt(clientY: number, id: PageId): number {
    const items = Array.from(list.current?.children ?? []);
    let slot = items.length;
    for (let i = 0; i < items.length; i++) {
      const box = items[i]!.getBoundingClientRect();
      if (clientY < box.top + box.height / 2) {
        slot = i;
        break;
      }
    }
    const from = pages.findIndex((page) => page.id === id);
    return from >= 0 && slot > from ? slot - 1 : slot;
  }

  return (
    <div class="od-pages-panel">
      <div class="od-panel-heading">
        Pages
        <span class="od-panel-heading-actions">
          {host.writable ? (
            <button
              type="button"
              class="od-panel-action"
              aria-label="Add a page"
              title="Add a page"
              onClick={addPage}
            >
              <Icon of={Plus} size={ROW_ICON_PX} />
            </button>
          ) : null}
          {toggle}
        </span>
      </div>
      <ul ref={list} class="od-pages" aria-label="Pages">
        {pages.map((page, i) => (
          <li
            key={page.id}
            class="od-page"
            data-page-id={page.id}
            aria-current={page.id === shown ? "page" : undefined}
            data-drop={
              dragging?.moved === true && dragging.index !== null
                ? dropMark(pages, dragging, i)
                : undefined
            }
            onPointerDown={(event) => {
              if (event.button !== 0 || (event.target as Element).closest("input, .od-page-delete"))
                return;
              // Captured only once it moves: a capture would send the double click to the row,
              // not to the name.
              drag.value = {
                pointerId: event.pointerId,
                id: page.id,
                y: event.clientY,
                moved: false,
                index: null,
              };
            }}
            onPointerMove={(event) => {
              const current = drag.peek();
              if (current === null || current.pointerId !== event.pointerId) return;
              // An agent deleted the page meanwhile: its drag is over.
              if (!host.store.pages.peek().some((one) => one.id === current.id)) {
                drag.value = null;
                return;
              }
              // Released elsewhere, where its release did not come: the press is over.
              if (!current.moved && (event.buttons & 1) === 0) {
                drag.value = null;
                return;
              }
              if (!host.writable) return;
              if (!current.moved && Math.abs(event.clientY - current.y) <= 3) return;
              if (!current.moved) {
                (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
              }
              drag.value = { ...current, moved: true, index: indexAt(event.clientY, current.id) };
            }}
            onPointerUp={(event) => {
              const current = drag.peek();
              if (current === null || current.pointerId !== event.pointerId) return;
              drag.value = null;
              if (!current.moved) {
                host.showPage(current.id);
                return;
              }
              const from = host.store.pages.peek().findIndex((one) => one.id === current.id);
              const index = indexAt(event.clientY, current.id);
              if (from >= 0 && index !== from) {
                run("movePage", { pageId: current.id, index });
              }
            }}
            onPointerCancel={() => (drag.value = null)}
          >
            {editing.value === page.id ? (
              <RenameField
                name={page.name}
                onDone={(name) => rename(page.id, name)}
                onCancel={() => (editing.value = null)}
              />
            ) : (
              <>
                <button
                  type="button"
                  class="od-page-name"
                  onClick={(event) => {
                    // A keyboard press: a pointer's click is the release above.
                    if (event.detail === 0) host.showPage(page.id);
                  }}
                  onDblClick={() => startRename(page.id)}
                  onKeyDown={(event) => {
                    if (event.key === "F2") {
                      event.preventDefault();
                      startRename(page.id);
                    }
                  }}
                >
                  <Icon of={File} size={ROW_ICON_PX} />
                  <span class="od-page-text">{page.name}</span>
                </button>
                {page.id === shown ? (
                  <span class="od-page-check">
                    <Icon of={Check} size={ROW_ICON_PX} />
                  </span>
                ) : null}
                {host.writable ? (
                  <button
                    type="button"
                    class="od-page-delete"
                    aria-label={`Delete ${page.name}`}
                    title="Delete page"
                    onClick={() => run("deletePage", { pageId: page.id })}
                  >
                    <Icon of={X} size={ROW_ICON_PX} />
                  </button>
                ) : null}
              </>
            )}
          </li>
        ))}
      </ul>
      {message.value !== null ? (
        <div class="od-panel-message" role="status">
          {message.value}
        </div>
      ) : null}
    </div>
  );
}

/** Where the drop line shows on page row `i`: above it, or below the last one. */
function dropMark(
  pages: readonly { id: PageId }[],
  drag: PageDrag,
  i: number,
): "before" | "after" | undefined {
  const from = pages.findIndex((page) => page.id === drag.id);
  // The dragged page is gone: its drag ends at the next move.
  if (from < 0) return undefined;
  // Back to slots counted with the dragged page.
  const slot = drag.index! >= from ? drag.index! + 1 : drag.index!;
  if (slot === from || slot === from + 1) return undefined;
  if (slot === i) return "before";
  if (slot === pages.length && i === pages.length - 1) return "after";
  return undefined;
}
