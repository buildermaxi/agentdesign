/** @jsxImportSource preact */
import { CircleAlert, type LucideIcon, X } from "lucide-preact";
import { type ComponentChildren, render } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { OVERLAY_ATTRIBUTE } from "./palette.tsx";

/**
 * A dialog's card: what it is about, its content, and its buttons at the end. `Dialogs` shows it, one
 * at a time. Enter in any of its fields sends it (`submit`).
 */
export function Dialog(props: {
  title: string;
  /** Beside the title: a Lucide icon on a soft tile, or another picture. */
  icon?: LucideIcon;
  picture?: ComponentChildren;
  /** It is about taking something away. */
  danger?: boolean;
  /** Its width, in pixels: less in a narrow window. */
  width: number;
  /** Text at the start of the line of the buttons. */
  foot?: ComponentChildren;
  /** The buttons, the one it is about last. */
  buttons: ComponentChildren;
  close(): void;
  submit?(): void;
  children: ComponentChildren;
}) {
  const id = useId();
  const card = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // What it asks for, else what it does: a reader starts there, and Enter presses it.
    const first =
      card.current?.querySelector<HTMLElement>("[data-autofocus]") ??
      card.current?.querySelector<HTMLElement>(".od-dialog-body input:not(:disabled)") ??
      card.current?.querySelector<HTMLElement>(".od-dialog-buttons button:last-child");
    first?.focus();
  }, []);
  return (
    <div
      ref={card}
      class="od-dialog"
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby={id}
      style={{ width: `${props.width}px` }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || (event.target as Element).localName !== "input") return;
        event.preventDefault();
        props.submit?.();
      }}
    >
      <header class="od-dialog-head">
        {props.picture ??
          (props.icon === undefined ? null : (
            <span class="od-dialog-icon" data-danger={props.danger === true ? "" : undefined}>
              <Icon of={props.icon} size={20} />
            </span>
          ))}
        <h2 id={id} class="od-dialog-title">
          {props.title}
        </h2>
        <Button quiet icon={X} aria-label="Close" title="Close" onClick={props.close} />
      </header>
      <div class="od-dialog-body">{props.children}</div>
      <footer class="od-dialog-foot">
        <div class="od-dialog-note">{props.foot}</div>
        <div class="od-dialog-buttons">{props.buttons}</div>
      </footer>
    </div>
  );
}

/** A field of a dialog, under its name; below it, why it is refused, or else a word about it. */
export function DialogField(props: {
  label: string;
  hint?: string;
  /** `null`: nothing is wrong with it now. Not given: it is never refused by itself. */
  problem?: string | null;
  /** Its name, for who looks for it (`data-part`). */
  part?: string;
  children: ComponentChildren;
}) {
  const { problem, hint } = props;
  const refused = typeof problem === "string";
  return (
    <div class="od-dialog-field" data-part={props.part} data-problem={refused ? "" : undefined}>
      <label>
        <span>{props.label}</span>
        {props.children}
      </label>
      {hint === undefined || refused ? null : <p>{hint}</p>}
      {/* Always there: a reader hears only of what changes in a region it knows. */}
      {problem === undefined ? null : (
        <p class="od-dialog-problem" role="alert">
          {!refused ? null : (
            <>
              <Icon of={CircleAlert} />
              <span>{problem}</span>
            </>
          )}
        </p>
      )}
    </div>
  );
}

export type Dialogs = {
  readonly shown: boolean;
  /**
   * Shows `content`, a `Dialog`, in place of the one shown. `close` runs on Escape or a press beside
   * it, `gone` once it no longer shows, whatever took it away.
   */
  show(content: ComponentChildren, close: () => void, gone?: () => void): void;
  hide(): void;
};

const FOCUSABLE =
  "button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex='0']";

/**
 * Where `container` shows its dialogs: over what is there, which stays in sight behind a veil, out of
 * the pointer's and the keys' reach. The focus stays in the dialog, and goes back where it was.
 * `clear`: what stays clear and in use above it (the tab bar), its height in pixels. `changed` is
 * called once one shows, or no longer does.
 */
export function createDialogs(container: HTMLElement, clear: number, changed: () => void): Dialogs {
  const dom = container.ownerDocument;
  const root = dom.createElement("div");
  root.className = "od-dialog-area";
  root.tabIndex = -1;
  root.style.setProperty("--od-clear", `${clear}px`);
  root.setAttribute(OVERLAY_ATTRIBUTE, "");
  let close: (() => void) | null = null;
  let gone: (() => void) | undefined;
  /** The one shown is told that it no longer is. */
  function leave(): void {
    const told = gone;
    gone = undefined;
    told?.();
  }
  let focused: Element | null = null;
  let shown = false;
  // What is behind listens on the window: what is typed here is not for it.
  for (const type of ["keyup", "paste", "copy", "cut"] as const) {
    root.addEventListener(type, (event) => event.stopPropagation());
  }
  root.addEventListener("keydown", (event) => {
    event.stopPropagation();
    // A menu open in it takes its own Escape (`Popup`), before it comes here.
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      close?.();
    } else if (event.key === "Tab") keepFocus(event);
  });
  root.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    if (event.target !== root) return;
    event.preventDefault();
    close?.();
  });

  /** Tab goes around the dialog, never behind it. */
  function keepFocus(event: KeyboardEvent): void {
    const stops = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (element) => element.closest("[hidden]") === null,
    );
    const first = stops[0];
    const last = stops.at(-1);
    if (first === undefined || last === undefined) return event.preventDefault();
    const { activeElement } = dom;
    const leaves = event.shiftKey ? activeElement === first : activeElement === last;
    if (!leaves && root.contains(activeElement) && activeElement !== root) return;
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }

  // The keys that reach anything else are not for what is behind either.
  const stray = (event: KeyboardEvent) => {
    if (root.contains(event.target as Node | null)) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    if (event.key === "Escape") close?.();
    else root.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  };

  return {
    get shown() {
      return shown;
    },
    show(content, onClose, onGone) {
      leave();
      close = onClose;
      gone = onGone;
      if (!shown) {
        shown = true;
        focused = dom.activeElement;
        container.append(root);
        dom.defaultView?.addEventListener("keydown", stray, true);
      } else render(null, root);
      render(content, root);
      changed();
    },
    hide() {
      if (!shown) return;
      shown = false;
      leave();
      render(null, root);
      root.remove();
      dom.defaultView?.removeEventListener("keydown", stray, true);
      if (focused?.isConnected === true) (focused as HTMLElement).focus?.();
      focused = null;
      changed();
    },
  };
}
