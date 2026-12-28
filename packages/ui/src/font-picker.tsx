/** @jsxImportSource preact */
import { Check, ChevronDown, Download } from "lucide-preact";
import type { Signal } from "@preact/signals";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Message } from "./field-message.tsx";
import { type FontEntry, matchFonts, quotedFamily, shownFamily } from "./font-list.ts";
import { Icon } from "./icon.tsx";
import type { PanelFonts } from "./panel-host.ts";
import { Popup } from "./popup.tsx";
import { TextField } from "./text-field.tsx";

/** A family's row, and the list of them (`.od-fonts` in `renderer.css`), in CSS pixels. */
const ROW_PX = 28;
const LIST_PX = 280;
/** The rows rendered past each end of the list, so a scroll shows no gap. */
const OVERSCAN = 4;

type PickerProps = {
  /** Whether the popup shows: it covers what is under the button. */
  open: Signal<boolean>;
  /** What a refused stack says, shown in the popup while it is open. */
  message: Signal<string | null>;
  /** The first family, shown on the button: `null` when unset, or when the nodes' differ. */
  family: string | null;
  /** The whole `font-family` as stored, `null` when unset or mixed: then `placeholder` shows. */
  value: string | null;
  placeholder: string;
  entries: readonly FontEntry[];
  fonts: PanelFonts;
  onPick(entry: FontEntry): void;
  /** The whole stack, typed: empty takes the value away. */
  onStack(text: string): boolean;
};

/**
 * A font family: a button with the family shown, and in a popup every family the computer has and
 * those of Google Fonts, searched by name, each the computer has written in its own face. Below,
 * the whole stack as text.
 */
export function FontPicker(props: PickerProps) {
  const button = useRef<HTMLButtonElement>(null);
  const { family, value, open } = props;
  const close = () => {
    open.value = false;
  };
  // Gone with its popup open (a token took its place), it comes back closed.
  useEffect(() => close, []);
  return (
    <>
      <button
        ref={button}
        type="button"
        class="od-dropdown"
        aria-haspopup="dialog"
        aria-expanded={open.value}
        aria-label="Font"
        data-value={value ?? undefined}
        title={value ?? undefined}
        onClick={() => (open.value = !open.value)}
      >
        <span class="od-dropdown-text" data-empty={family === null ? "" : undefined}>
          {family ?? shownFamily(props.placeholder)}
        </span>
        <Icon of={ChevronDown} size={12} />
      </button>
      {open.value ? (
        <Popup anchor={button} class="od-font-popup" onClose={close}>
          <FontSearch {...props} onClose={close} />
        </Popup>
      ) : null}
    </>
  );
}

function FontSearch(props: PickerProps & { onClose(): void }) {
  const { value, entries, fonts } = props;
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const found = useMemo(() => matchFonts(entries, query), [entries, query]);
  const current = props.family?.toLowerCase() ?? null;
  const isCurrent = (entry: FontEntry) => entry.family.toLowerCase() === current;
  /** The row the keyboard is on: the family shown, until a search or an arrow moves it. */
  const [moved, setMoved] = useState<number | null>(null);
  const active = moved ?? (query === "" ? Math.max(0, found.findIndex(isCurrent)) : 0);

  /** The keyboard or a search moved it there: the pointer is already on a row it sees. */
  const reveals = useRef(true);
  useLayoutEffect(() => {
    fonts.load();
    input.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const box = list.current;
    if (box === null || !reveals.current) return;
    const top = active * ROW_PX;
    const { scrollTop: from, clientHeight: height = LIST_PX } = box;
    if (top < from) box.scrollTop = top;
    else if (top + ROW_PX > from + height) box.scrollTop = top + ROW_PX - height;
    setScrollTop(box.scrollTop);
  }, [active, found]);

  const first = Math.max(0, Math.floor(scrollTop / ROW_PX) - OVERSCAN);
  const shown = found.slice(first, first + Math.ceil(LIST_PX / ROW_PX) + 2 * OVERSCAN);
  // A family of the cache no node uses is not registered yet: its name shows in it once it is.
  const inCache = shown.filter((entry) => entry.source === "cached").map((entry) => entry.family);
  useEffect(() => {
    for (const family of inCache) fonts.preview(family);
  }, [inCache.join("\n")]);

  const pick = (entry: FontEntry | undefined) => {
    if (entry === undefined) return;
    props.onClose();
    props.onPick(entry);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const to = (index: number) => {
      event.preventDefault();
      if (found.length === 0) return;
      reveals.current = true;
      setMoved(Math.min(found.length - 1, Math.max(0, index)));
    };
    switch (event.key) {
      case "ArrowDown":
        return to(active + 1);
      case "ArrowUp":
        return to(active - 1);
      case "PageDown":
        return to(active + LIST_PX / ROW_PX);
      case "PageUp":
        return to(active - LIST_PX / ROW_PX);
      case "Enter":
        event.preventDefault();
        pick(found[active]);
    }
  };
  const families = fonts.families.value;
  const problem = families?.installedError ?? null;
  return (
    <>
      <input
        ref={input}
        class="od-field od-font-search"
        role="combobox"
        aria-label="Search fonts"
        aria-controls={`${id}-list`}
        aria-expanded
        aria-autocomplete="list"
        aria-activedescendant={found.length === 0 ? undefined : `${id}-${active}`}
        placeholder="Search fonts"
        spellcheck={false}
        value={query}
        onInput={(event) => {
          setQuery((event.currentTarget as HTMLInputElement).value);
          setMoved(null);
          reveals.current = true;
        }}
        onKeyDown={onKeyDown}
      />
      <div
        ref={list}
        id={`${id}-list`}
        class="od-fonts"
        role="listbox"
        aria-label="Fonts"
        onScroll={(event) => setScrollTop((event.currentTarget as HTMLElement).scrollTop)}
      >
        <div class="od-fonts-content" style={{ height: `${found.length * ROW_PX}px` }}>
          {shown.map((entry, i) => {
            const index = first + i;
            return (
              <div
                key={entry.family}
                id={`${id}-${index}`}
                class="od-option od-font"
                role="option"
                aria-selected={isCurrent(entry)}
                aria-posinset={index + 1}
                aria-setsize={found.length}
                data-active={index === active ? "" : undefined}
                data-source={entry.source}
                data-value={entry.family}
                title={
                  entry.source === "google"
                    ? `${entry.family}: downloaded once picked`
                    : entry.family
                }
                style={{ top: `${index * ROW_PX}px`, height: `${ROW_PX}px` }}
                // The focus stays in the search.
                onPointerDown={(event) => event.preventDefault()}
                onPointerMove={() => {
                  reveals.current = false;
                  setMoved(index);
                }}
                onClick={() => pick(entry)}
              >
                <span class="od-option-check">
                  {isCurrent(entry) ? <Icon of={Check} size={14} /> : null}
                </span>
                <span
                  class="od-option-label"
                  // After it, the interface's own: a face with no latin letters keeps a name.
                  style={
                    entry.source === "google"
                      ? undefined
                      : { fontFamily: `${quotedFamily(entry.family)}, var(--od-font)` }
                  }
                >
                  {entry.family}
                </span>
                {entry.source === "google" ? <Icon of={Download} size={12} /> : null}
              </div>
            );
          })}
        </div>
        {found.length === 0 ? (
          <p class="od-panel-empty">
            {families === null ? "Looking for fonts…" : "No font has this name."}
          </p>
        ) : null}
      </div>
      {problem === null ? null : <div class="od-field-note">{problem}</div>}
      <div class="od-row od-font-stack">
        <span class="od-label">Stack</span>
        <TextField
          label="Font stack"
          value={value}
          placeholder={props.placeholder}
          onCommit={props.onStack}
        />
      </div>
      <Message message={props.message} />
    </>
  );
}
