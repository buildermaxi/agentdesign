/** @jsxImportSource preact */
import type { LucideIcon } from "lucide-preact";
import { useRef, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { type Option, OptionList, Popup } from "./popup.tsx";

/**
 * An icon that opens a list of things to do, or to choose from (`selected`): the "…" of a card, of a
 * row or of a heading. `panel` draws it as the small buttons of the side panels.
 */
export function MenuButton(props: {
  label: string;
  icon: LucideIcon;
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
    title: label,
    "aria-haspopup": "listbox" as const,
    "aria-expanded": open,
    disabled: props.disabled,
    onClick: () => setOpen(!open),
  };
  return (
    <>
      {props.panel === true ? (
        <button {...own} type="button" class="od-panel-action">
          <Icon of={props.icon} />
        </button>
      ) : (
        <Button {...own} quiet icon={props.icon} />
      )}
      {open ? (
        <Popup anchor={button} class="od-menu" onClose={close}>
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
