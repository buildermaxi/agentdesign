/** @jsxImportSource preact */
import {
  actionById,
  environmentName,
  type PlacesReport,
  type Platform,
  shortcutLabel,
  type TabEntry,
  type TabsReport,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { File, LayoutGrid, Plus, Server, X } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { machineName } from "./environments.ts";
import { Icon } from "./icon.tsx";
import { RenameField } from "./rename-field.tsx";

/**
 * The tab bar (#167), at the top of the window: Home, then one tab per open
 * document. The main process says what it shows (`tabs`); the bar only asks.
 */
export type TabBarProps = {
  /** `null` until the main process said: Home alone. */
  report: ReadonlySignal<TabsReport | null>;
  /** Settings are in the place of what every tab shows: none is the one shown. */
  covered?: ReadonlySignal<boolean>;
  platform: Platform;
  /** Where the designs are, by the names the person gave; none in a page of a browser. */
  places?: ReadonlySignal<PlacesReport | null>;
  /** The bar is the window's title bar (a Mac): it moves the window where nothing is. */
  isMac: boolean;
  activate(id: number | null): void;
  close(id: number): void;
  /** Puts tab `id` at `index` among the documents' tabs. */
  move(id: number, index: number): void;
  /** Creates a file where the report says (`makes`) and opens it in a tab; none in a page of a browser. */
  newFile?: (() => void) | undefined;
  /** The tab whose name is a field, or `null`. */
  editing: ReadonlySignal<number | null>;
  /** Asks for the field over a tab's name; none where no file can be renamed. */
  edit?: ((id: number) => void) | undefined;
  /** The field closed: the file gets `name`, or keeps its own with `null`. */
  rename(id: number, name: string | null): void;
  /** What the bar's end holds, about the whole window. */
  end?: ComponentChildren;
};

/** The side of the icon before a tab's name, in pixels. */
const TAB_ICON_PX = 16;
/** How far the pointer goes before a press on a tab is a drag, in pixels. */
const DRAG_PX = 4;

/** A tab being dragged: where each other one was when it began, and where it would go now. */
type Drag = {
  id: number;
  from: number;
  moved: boolean;
  others: readonly { id: number; center: number }[];
  index: number;
};

/** `tabs` with tab `id` at `index` among them. */
export function withMoved(tabs: readonly TabEntry[], id: number, index: number): TabEntry[] {
  const moved = tabs.find((tab) => tab.id === id);
  if (moved === undefined) return [...tabs];
  return tabs.filter((tab) => tab !== moved).toSpliced(index, 0, moved);
}

/** Where a tab's design is: `short` in the bar, `full` where there is room, and for a screen reader. */
export type SourceNames = { short: string; full: string };

/**
 * What tells the tabs apart by their source (#108), by ID. A design of this machine says nothing of it
 * unless one of the same name is open from elsewhere. Two servers may have projects of one name, and one
 * server too.
 */
export function sourceNames(
  tabs: readonly TabEntry[],
  platform: Platform,
  /** What the person calls each environment. */
  places: PlacesReport | null = null,
): ReadonlyMap<number, SourceNames> {
  const names = new Map<number, SourceNames>();
  const machine = machineName(places, platform);
  for (const { id, name, source } of tabs) {
    if (source === null) {
      const isAlone = tabs.every((other) => other.name !== name || other.source === null);
      if (!isAlone) names.set(id, { short: machine, full: machine });
      continue;
    }
    const host = environmentName(places?.servers ?? [], source.origin);
    const others = tabs.flatMap(({ source: other }) =>
      other?.name === source.name &&
      (other.origin !== source.origin || other.project !== source.project)
        ? [other]
        : [],
    );
    const isSameServer = others.some(({ origin }) => origin === source.origin);
    const project = isSameServer ? `${source.name} (${source.project.slice(0, 6)})` : source.name;
    names.set(id, {
      short: others.length === 0 || isSameServer ? project : `${project}, ${host}`,
      full: `${project}, on ${host}`,
    });
  }
  return names;
}

export function TabBar(props: TabBarProps) {
  const report = props.report.value;
  const tabs = report?.tabs ?? [];
  const covered = props.covered?.value === true;
  const active = report?.active ?? null;
  const home = active === null && !covered;
  const editing = props.editing.value;
  const sources = sourceNames(tabs, props.platform, props.places?.value ?? null);
  const made = report?.makes?.source ?? null;
  const newLabel = made === null ? "New file" : `New file in ${made.name}`;
  const list = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** A drag that just ended: the click it sends picks no tab. */
  const dragged = useRef(false);

  // The tab shown is always in sight, however many there are.
  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ inline: "nearest" });
  }, [active, tabs.length]);

  const dragging = drag?.moved === true && tabs.some((tab) => tab.id === drag.id) ? drag : null;
  const shown = dragging === null ? tabs : withMoved(tabs, dragging.id, dragging.index);

  function onPointerDown(event: PointerEvent, id: number): void {
    dragged.current = false;
    if (event.button !== 0) return;
    const elements = [...(list.current?.querySelectorAll<HTMLElement>("[data-tab]") ?? [])];
    const others = elements.flatMap((element) => {
      const other = Number(element.dataset.tab);
      const box = element.getBoundingClientRect();
      return other === id ? [] : [{ id: other, center: box.left + box.width / 2 }];
    });
    const index = tabs.findIndex((tab) => tab.id === id);
    setDrag({ id, from: event.clientX, moved: false, others, index });
  }

  function onPointerMove(event: PointerEvent): void {
    if (drag === null) return;
    // Let go where the bar does not see it (over the document, out of the window): no drag.
    if ((event.buttons & 1) === 0) {
      setDrag(null);
      return;
    }
    if (!drag.moved) {
      if (Math.abs(event.clientX - drag.from) < DRAG_PX) return;
      // From here the pointer is the drag's, wherever it goes.
      list.current?.setPointerCapture?.(event.pointerId);
    }
    const index = drag.others.filter((other) => other.center < event.clientX).length;
    if (!drag.moved || index !== drag.index) setDrag({ ...drag, moved: true, index });
  }

  function onPointerUp(): void {
    if (dragging !== null) {
      dragged.current = true;
      if (tabs[dragging.index]?.id !== dragging.id) props.move(dragging.id, dragging.index);
    }
    setDrag(null);
  }

  function pick(id: number): void {
    if (!dragged.current) props.activate(id);
    dragged.current = false;
  }

  return (
    <div
      class="od-tabs"
      data-title-bar={props.isMac ? "" : undefined}
      data-window-buttons={report?.windowButtons === true ? "" : undefined}
    >
      <button
        type="button"
        class="od-tab od-tab-home"
        data-active={home}
        aria-current={home ? "page" : undefined}
        onClick={() => props.activate(null)}
      >
        <Icon of={LayoutGrid} size={TAB_ICON_PX} />
        Home
      </button>
      <span class="od-tabs-line" aria-hidden="true" />
      <div
        class="od-tabs-list"
        ref={list}
        role="group"
        aria-label="Open documents"
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => setDrag(null)}
        onLostPointerCapture={() => setDrag(null)}
        onWheel={(event) => {
          // A wheel that only turns up and down goes along the bar.
          if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY;
        }}
      >
        {shown.map((tab) => {
          const source = sources.get(tab.id);
          const named = source === undefined ? tab.name : `${tab.name}, ${source.full}`;
          return (
            <div
              key={tab.id}
              class="od-tab"
              data-tab={tab.id}
              data-active={tab.id === active}
              data-dragging={dragging?.id === tab.id ? "" : undefined}
              title={tab.source === null ? tab.path : named}
              onPointerDown={(event) => onPointerDown(event, tab.id)}
              onMouseDown={(event) => {
                // The middle button closes: it does not start scrolling.
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button === 1) props.close(tab.id);
              }}
            >
              {tab.id === editing ? (
                // The middle button pastes in the field: it does not close the tab.
                <span
                  class="od-tab-rename"
                  onMouseDown={(event) => event.stopPropagation()}
                  onAuxClick={(event) => event.stopPropagation()}
                >
                  <Icon of={File} size={TAB_ICON_PX} />
                  <RenameField
                    name={tab.name}
                    onDone={(name) => props.rename(tab.id, name)}
                    onCancel={() => props.rename(tab.id, null)}
                  />
                </span>
              ) : (
                <button
                  type="button"
                  class="od-tab-name"
                  aria-current={tab.id === active ? "page" : undefined}
                  aria-label={source === undefined ? undefined : named}
                  onClick={() => pick(tab.id)}
                  onDblClick={() => props.edit?.(tab.id)}
                >
                  <Icon of={tab.source === null ? File : Server} size={TAB_ICON_PX} />
                  <span class="od-tab-label">{tab.name}</span>
                  {source === undefined ? null : <span class="od-tab-source">{source.short}</span>}
                </button>
              )}
              {tab.agents.length === 0 ? null : (
                <span class="od-tab-agents" role="img" {...labelled(working(tab.agents))} />
              )}
              {tab.unsaved ? (
                <span class="od-tab-unsaved" role="img" {...labelled("Not saved yet")} />
              ) : null}
              <button
                type="button"
                class="od-tab-close"
                aria-label={`Close ${named}`}
                title="Close"
                // A press on it never drags the tab.
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => props.close(tab.id)}
              >
                <Icon of={X} />
              </button>
            </div>
          );
        })}
      </div>
      {props.newFile === undefined || report?.makes === null ? null : (
        <button
          type="button"
          class="od-tab-new"
          aria-label={newLabel}
          title={newLabel}
          onClick={props.newFile}
        >
          <Icon of={Plus} />
        </button>
      )}
      {props.end === undefined ? null : <div class="od-tabs-end">{props.end}</div>}
    </div>
  );
}

/** Opens the command palette, as its shortcut does, which it shows. */
export function PaletteItem(props: {
  platform: Platform;
  /** What shows is behind a question: none of its actions runs. */
  disabled: ReadonlySignal<boolean>;
  open(): void;
}) {
  const { title, shortcuts } = actionById("command-palette");
  const [keys] = shortcuts[props.platform];
  return (
    <button
      type="button"
      class="od-bar-item"
      disabled={props.disabled.value}
      aria-label={title}
      title={title}
      // The page keeps its focus: an action chosen runs where the person was.
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.open}
    >
      {keys === undefined ? null : shortcutLabel(keys, props.platform)}
    </button>
  );
}

function labelled(text: string) {
  return { title: text, "aria-label": text };
}

function working(agents: readonly string[]): string {
  return agents.length === 1 ? `${agents[0]} works here` : `${agents.join(", ")} work here`;
}
