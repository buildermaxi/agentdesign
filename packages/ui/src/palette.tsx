/** @jsxImportSource preact */
import {
  type ActionDefinition,
  filterActions,
  inPalette,
  type Platform,
  type RunnableActionId,
  shortcutLabel,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { ArrowUpDown, CornerDownLeft, Search } from "lucide-preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ACTION_ICONS } from "./action-icons.ts";
import { Icon } from "./icon.tsx";

/**
 * Marks the overlay's root: a press there is no press outside the text or the comment being
 * edited, which stay open behind it.
 */
export const OVERLAY_ATTRIBUTE = "data-od-overlay";

/** What the overlay shows: the palette runs actions; the shortcut list only lists them. */
export type PaletteMode = "palette" | "shortcuts";

export type PaletteProps = {
  mode: PaletteMode;
  platform: Platform;
  /** The actions there are here. */
  actions: readonly ActionDefinition[];
  /** Whether `id` may run now: the palette dims the others and never runs them. */
  available(id: RunnableActionId): boolean;
  /** Runs `id`, chosen in the palette. */
  run(id: RunnableActionId): void;
  /** Closes the overlay, the focus back where it was. */
  close(): void;
  /** Changes when what may run might have: the rows are drawn again. */
  version: ReadonlySignal<number>;
};

/** The heading an action is listed under in the shortcut list. */
export function sectionOf(action: ActionDefinition): string {
  if (action.menu !== undefined) return action.menu.menu;
  return action.scope === "text" ? "Text" : "Canvas";
}

/**
 * The command palette, or the shortcut list: a field that filters the registry's actions as the
 * person types, and the list of those left. In the palette, Up and Down move between the actions
 * that may run, Enter or a click runs one; Escape, or a press outside, closes either.
 */
export function Palette(props: PaletteProps) {
  const { mode, platform, actions, available, run, close, version } = props;
  // Read, so that a change of what may run (an agent's write) draws the rows again.
  void version.value;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const palette = mode === "palette";
  const rows = filterActions(palette ? actions.filter(inPalette) : actions, query);
  const enabled = rows.map((action) => !palette || available(action.id as RunnableActionId));
  // The active row is one that may run; the first such row after the query changed.
  const current = enabled[active] === true ? active : enabled.indexOf(true);

  useEffect(() => input.current?.focus(), [mode]);
  useLayoutEffect(() => {
    const row = list.current?.children[current] as HTMLElement | undefined;
    row?.scrollIntoView?.({ block: "nearest" });
  }, [current, query]);

  const step = (by: 1 | -1) => {
    if (current < 0) return;
    for (let index = current + by; index >= 0 && index < rows.length; index += by) {
      if (enabled[index] === true) {
        setActive(index);
        return;
      }
    }
  };
  const choose = (index: number) => {
    const action = rows[index];
    if (!palette || action === undefined || enabled[index] !== true) return;
    run(action.id as RunnableActionId);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        event.preventDefault();
        step(event.key === "ArrowDown" ? 1 : -1);
        return;
      case "Enter":
        event.preventDefault();
        choose(current);
        return;
      case "Escape":
        event.preventDefault();
        close();
        return;
      case "Tab":
        // The focus stays in the overlay.
        event.preventDefault();
        return;
    }
  };

  const label = palette ? "Command palette" : "Keyboard shortcuts";
  const listId = `od-palette-${mode}`;
  let section: string | null = null;
  return (
    <div
      class="od-palette-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          event.preventDefault();
          close();
        }
      }}
    >
      <div
        class="od-palette"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onPointerDown={(event) => {
          // The focus stays in the field: the keys must never reach what is behind.
          if (event.target !== input.current) event.preventDefault();
        }}
      >
        <div class="od-palette-head">
          <Icon of={Search} size={19} />
          <input
            ref={input}
            class="od-palette-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={current >= 0 ? `${listId}-${current}` : undefined}
            aria-label={palette ? "Search actions" : "Search shortcuts"}
            placeholder={palette ? "Search commands…" : "Search shortcuts…"}
            spellcheck={false}
            autocomplete="off"
            value={query}
            onInput={(event) => {
              setQuery(event.currentTarget.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
          />
          <span class="od-palette-hint">Esc</span>
        </div>
        <ul ref={list} id={listId} class="od-palette-list" role="listbox" aria-label={label}>
          {rows.map((action, index) => {
            const heading = palette ? null : sectionOf(action);
            const first = heading !== section;
            section = heading;
            const shortcuts = action.shortcuts[platform].map((shortcut) =>
              shortcutLabel(shortcut, platform),
            );
            return (
              <li
                key={action.id}
                id={`${listId}-${index}`}
                class="od-palette-row"
                role="option"
                data-action={action.id}
                data-section={first && heading !== null ? heading : undefined}
                aria-selected={index === current}
                aria-disabled={enabled[index] !== true}
                onPointerDown={(event) => event.preventDefault()}
                onPointerMove={() => {
                  if (enabled[index] === true && index !== current) setActive(index);
                }}
                onClick={() => choose(index)}
              >
                {palette ? (
                  <Icon of={ACTION_ICONS[action.id as RunnableActionId]} size={17} />
                ) : null}
                <span class="od-palette-title">{action.title}</span>
                <span class="od-palette-keys">
                  {(palette ? shortcuts.slice(0, 1) : shortcuts).map((keys) => (
                    <kbd key={keys}>{keys}</kbd>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
        {rows.length === 0 ? <p class="od-palette-none">No action matches.</p> : null}
        {palette ? (
          <footer class="od-palette-foot" aria-hidden="true">
            <span>
              <Icon of={ArrowUpDown} /> Navigate
            </span>
            <span>
              <Icon of={CornerDownLeft} /> Run command
            </span>
          </footer>
        ) : null}
      </div>
    </div>
  );
}
