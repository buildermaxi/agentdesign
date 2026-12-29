/** @jsxImportSource preact */
import type { LucideIcon } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useRef, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { type Option, OptionList, Popup } from "./popup.tsx";

/**
 * An icon that opens a list of things to do, or to choose from (`selected`): the "…" of a card, of a
 * row or of a heading. `panel` draws it as the small buttons of the side panels; with `children`, it
 * is a line of text that says what is chosen, drawn by its `class`.
 */
export function MenuButton(props: {
  label: string;
  /** What the pointer over it says; the label when left out. */
  title?: string;
  icon?: LucideIcon;
  class?: string;
  children?: ComponentChildren;
  /** Of the list that opens. */
  menu?: string;
  options: readonly Option[];
  selected?: string | null;
  panel?: boolean;
  disabled?: boolean;
  onPick(value: string): void;
}) {
  const { label } = props;
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const own = {
    ref: button,
    "aria-label": label,
    title: props.title ?? label,
    "aria-haspopup": "listbox" as const,
    "aria-expanded": open,
    disabled: props.disabled,
    onClick: () => setOpen(!open),
  };
  return (
    <>
      {props.children !== undefined ? (
        <button {...own} type="button" class={`od-menu-line ${props.class ?? ""}`}>
          {props.children}
        </button>
      ) : props.panel === true && props.icon !== undefined ? (
        <button {...own} type="button" class="od-panel-action">
          <Icon of={props.icon} />
        </button>
      ) : (
        <Button {...own} quiet {...(props.icon === undefined ? {} : { icon: props.icon })} />
      )}
      {open ? (
        <Popup anchor={button} class={`od-menu ${props.menu ?? ""}`} onClose={close}>
          <OptionList
            label={label}
            options={props.options}
            {...(props.selected === undefined ? {} : { selected: props.selected })}
            onPick={(value) => {
              close();
              props.onPick(value);
            }}
            onClose={close}
          />
        </Popup>
      ) : null}
    </>
  );
}
