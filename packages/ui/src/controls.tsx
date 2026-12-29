/** @jsxImportSource preact */
import { ChevronDown, type LucideIcon } from "lucide-preact";
import type { ComponentProps } from "preact";
import { Icon } from "./icon.tsx";

/**
 * The editor's shared controls, for every screen: one height, radius and font, and their hover,
 * focus and disabled states (`.od-ui-*` in `renderer.css`). `renderer.css` has no reset, so a raw
 * control keeps the browser's look: `scripts/check-controls.ts` refuses one. Everything else a
 * control takes (a handler, `disabled`, `aria-label`, `ref`…) goes to the element itself.
 *
 * `quiet` draws a control with no border: one of a toolbar, where a row of boxes is too much.
 */

/** What `Tag` takes, but for its look and its role, which are the component's. */
type Native<Tag extends "button" | "input" | "select" | "textarea"> = Omit<
  ComponentProps<Tag>,
  "class" | "className" | "type" | "list" | "role" | "icon"
>;

/** The side of an icon in a button, in pixels: `iconSize` for a larger button. */
const BUTTON_ICON_PX = 16;

/**
 * A button; `primary` is the one a screen wants pressed, `danger` one that takes something away, and
 * `danger-fill` that one where it is what a dialog is about.
 * `icon` goes before its text; with no text, the button is a square that needs an `aria-label` and
 * a `title`.
 */
export function Button(
  props: Native<"button"> & {
    variant?: "normal" | "primary" | "danger" | "danger-fill";
    quiet?: boolean;
    icon?: LucideIcon;
    iconSize?: number;
  },
) {
  const { variant = "normal", quiet = false, icon, iconSize, children, ...rest } = props;
  return (
    <button
      {...rest}
      type="button"
      class="od-ui-button"
      data-variant={variant}
      data-quiet={quiet ? "" : undefined}
      data-square={icon !== undefined && children === undefined ? "" : undefined}
    >
      {icon === undefined ? (
        children
      ) : (
        <>
          <Icon of={icon} size={iconSize ?? BUTTON_ICON_PX} />
          {children === undefined ? null : <span class="od-ui-button-label">{children}</span>}
        </>
      )}
    </button>
  );
}

/**
 * A one-line field; its `class` is for its place in a screen (a width), never for its look. `icon`
 * goes before its text, and `hint` (a shortcut) after it, while the field is empty.
 */
export function TextInput(
  props: Native<"input"> & {
    class?: string;
    quiet?: boolean;
    icon?: LucideIcon;
    hint?: string;
  } & ({ type?: "text" } | { type: "search" } | { type: "password" }),
) {
  const { class: place = "", quiet = false, icon, hint, ...rest } = props;
  const look = quiet ? "" : undefined;
  if (icon === undefined && hint === undefined) {
    return <input {...rest} class={`od-ui-input ${place}`} data-quiet={look} />;
  }
  return (
    <span
      class={`od-ui-input-box ${place}`}
      data-icon={icon === undefined ? undefined : ""}
      data-hint={hint === undefined ? undefined : ""}
    >
      {icon === undefined ? null : <Icon of={icon} />}
      {/* `:placeholder-shown`, which hides the hint, needs a placeholder. */}
      <input placeholder=" " {...rest} class="od-ui-input" data-quiet={look} />
      {hint === undefined ? null : (
        <span class="od-ui-input-hint" aria-hidden="true">
          {hint}
        </span>
      )}
    </span>
  );
}

/** A field of several lines, as tall as its text up to a limit. */
export function TextArea(props: Native<"textarea">) {
  return <textarea {...props} class="od-ui-textarea" />;
}

/**
 * A native `<select>`, its closed state styled; its children are the `<option>`s. `icon` goes
 * before its text. A `quiet` one is as wide as the choice it shows.
 */
export function Select(props: Native<"select"> & { quiet?: boolean; icon?: LucideIcon }) {
  const { quiet = false, icon, ...rest } = props;
  const look = quiet ? "" : undefined;
  return (
    <span
      class="od-ui-select-box"
      data-quiet={look}
      data-icon={icon === undefined ? undefined : ""}
    >
      {icon === undefined ? null : <Icon of={icon} />}
      <select {...rest} class="od-ui-select" data-quiet={look} />
      <Icon of={ChevronDown} />
    </span>
  );
}
