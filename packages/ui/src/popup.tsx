/** @jsxImportSource preact */
import { Check, type LucideIcon } from "lucide-preact";
import type { ComponentChildren, RefObject } from "preact";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "./icon.tsx";

/**
 * What opens from a control and floats over the rest: a box in the browser's top layer, so no
 * scrolled panel cuts it, placed by CSS next to its `anchor` (`.od-popup` in `renderer.css`), above
 * it or on its other side where there is no room. It closes on Escape, on a press elsewhere and
 * when the window loses the focus, and gives the focus back to its anchor if it held it. The keys
 * pressed in it are its own: none reaches the canvas.
 */
export function Popup(props: {
  anchor: RefObject<HTMLElement | null>;
  onClose(): void;
  class?: string;
  children: ComponentChildren;
}) {
  const { anchor, class: look = "" } = props;
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(props.onClose);
  close.current = props.onClose;
  // As a ref, before the layout effects of what it holds: they give it the focus, which nothing
  // hidden can have.
  const show = useCallback((element: HTMLDivElement | null) => {
    box.current = element;
    const source = anchor.current;
    // `source` makes the anchor its implicit CSS anchor.
    element?.showPopover?.(source === null ? undefined : { source });
  }, []);
  useLayoutEffect(() => {
    const element = box.current;
    return () => {
      // Preact removes the element after this: the focus it holds goes back to the anchor.
      if (element?.contains(element.ownerDocument.activeElement)) anchor.current?.focus();
    };
  }, []);
  useEffect(() => {
    const view = box.current?.ownerDocument.defaultView;
    const onPress = (event: Event) => {
      const target = event.target as Node | null;
      // A press on the anchor is the anchor's: it closes what it opened.
      if (box.current?.contains(target) || anchor.current?.contains(target)) return;
      close.current();
    };
    const onBlur = (event: Event) => {
      if (event.target === view) close.current();
    };
    view?.addEventListener("pointerdown", onPress, true);
    view?.addEventListener("blur", onBlur);
    return () => {
      view?.removeEventListener("pointerdown", onPress, true);
      view?.removeEventListener("blur", onBlur);
    };
  }, []);
  return (
    <div
      ref={show}
      class={`od-popup ${look}`}
      popover="manual"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Escape") return;
        event.preventDefault();
        close.current();
      }}
    >
      {props.children}
    </div>
  );
}

/** One line of an `OptionList`. */
export type Option = {
  value: string;
  /** What it says, and what typing its first letters finds. */
  label: string;
  /** Beside the label, quieter: what the value stands for. */
  hint?: string;
  /** The label is code (a token's name). */
  code?: boolean;
  /** Before the label. */
  icon?: LucideIcon;
  /** It shows, but cannot be picked now. */
  disabled?: boolean;
  /** It starts a group: a line sets it apart from the one before. */
  starts?: boolean;
  /** It is the first of a group of this name, which shows above it. */
  group?: string;
  /** It takes something away. */
  danger?: boolean;
};

/** How long after a letter the next one goes on with the same word. */
const TYPING_MS = 700;

/**
 * A list to pick one option from, in a `Popup`: it takes the focus; arrows, Home and End move,
 * letters go to the option they start, Enter, Space, Tab or a press picks or leaves. The one with
 * the value `selected` has a check, and is where the keyboard starts. A `disabled` one is passed
 * over.
 */
export function OptionList(props: {
  label: string;
  options: readonly Option[];
  selected?: string | null;
  onPick(value: string): void;
  onClose(): void;
}) {
  const { options } = props;
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const checks = props.selected !== undefined;
  const [active, setActive] = useState(() =>
    Math.max(
      0,
      options.findIndex((option) =>
        checks ? option.value === props.selected : option.disabled !== true,
      ),
    ),
  );
  const typed = useRef({ text: "", at: 0 });
  /** The keyboard moved it there: the pointer is already on a row it sees. */
  const reveals = useRef(true);
  useLayoutEffect(() => {
    list.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (!reveals.current) return;
    const row = list.current?.querySelectorAll<HTMLElement>('[role="option"]')[active];
    row?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const pick = (index: number) => {
    const option = options[index];
    if (option !== undefined && option.disabled !== true) props.onPick(option.value);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    /** To option `index`, or the next one that can be picked after it, in the direction `by`. */
    const to = (index: number, by: 1 | -1 = 1) => {
      event.preventDefault();
      for (let at = index; at >= 0 && at < options.length; at += by) {
        if (options[at]!.disabled === true) continue;
        reveals.current = true;
        setActive(at);
        return;
      }
    };
    switch (event.key) {
      case "ArrowDown":
        return to(active + 1);
      case "ArrowUp":
        return to(active - 1, -1);
      case "Home":
        return to(0);
      case "End":
        return to(options.length - 1, -1);
      case "Enter":
      case " ":
        event.preventDefault();
        return pick(active);
      case "Tab":
        return props.onClose();
    }
    if (event.key.length !== 1) return;
    const { text, at } = typed.current;
    const word = (event.timeStamp - at < TYPING_MS ? text : "") + event.key.toLowerCase();
    typed.current = { text: word, at: event.timeStamp };
    const found = options.findIndex(
      (option) => option.disabled !== true && option.label.toLowerCase().startsWith(word),
    );
    if (found >= 0) to(found);
  };
  return (
    <ul
      ref={list}
      class="od-options"
      role="listbox"
      aria-label={props.label}
      aria-activedescendant={options.length === 0 ? undefined : `${id}-${active}`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      {options.map((option, index) => [
        option.group === undefined ? null : (
          <li
            key={`group ${option.value}`}
            class="od-option-group"
            role="presentation"
            data-starts={option.starts === true ? "" : undefined}
          >
            {option.group}
          </li>
        ),
        <li
          key={option.value}
          id={`${id}-${index}`}
          class="od-option"
          role="option"
          data-value={option.value}
          data-active={index === active && option.disabled !== true ? "" : undefined}
          data-starts={option.starts === true && option.group === undefined ? "" : undefined}
          data-danger={option.danger === true ? "" : undefined}
          aria-disabled={option.disabled === true ? "true" : undefined}
          aria-selected={option.value === props.selected}
          // The focus stays in the list.
          onPointerDown={(event) => event.preventDefault()}
          onPointerMove={() => {
            reveals.current = false;
            setActive(index);
          }}
          onClick={() => pick(index)}
        >
          {checks ? (
            <span class="od-option-check">
              {option.value === props.selected ? <Icon of={Check} size={14} /> : null}
            </span>
          ) : null}
          {option.icon === undefined ? null : <Icon of={option.icon} />}
          <span class={option.code === true ? "od-token-name" : "od-option-label"}>
            {option.label}
          </span>
          {option.hint === undefined ? null : <span class="od-option-hint">{option.hint}</span>}
        </li>,
      ])}
    </ul>
  );
}
