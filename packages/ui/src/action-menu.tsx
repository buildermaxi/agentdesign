/** @jsxImportSource preact */
import { type ActionId, actionById, type Platform, shortcutLabel } from "@opendesign/core";
import { ChevronDown, type LucideIcon } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import { OptionList, Popup } from "./popup.tsx";

/** One action of an `ActionMenu`. */
export type MenuAction<Id extends ActionId> = {
  id: Id;
  icon?: LucideIcon;
  /** It starts a group of the menu. */
  starts?: boolean;
};

/**
 * A quiet button that opens a list of the registry's actions, with their titles and shortcuts: what
 * shows on it is `icon` or `text`. It opens above its button. An action that cannot run now is
 * disabled, and `note`, below the list, says why.
 */
export function ActionMenu<Id extends ActionId>(props: {
  /** What the button is for: its name and its tooltip. */
  label: string;
  icon?: LucideIcon;
  text?: string;
  actions: readonly MenuAction<Id>[];
  platform: Platform;
  available(id: Id): boolean;
  run(id: Id): void;
  note?: string | null;
}) {
  const { label, icon, platform } = props;
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  // Closed, the menu gives the focus back to its button: after a press, the button lets it go, so
  // that the keys (Space, to pan) are the canvas's again and do not press it.
  const pressed = useRef(false);
  useEffect(() => {
    const view = button.current?.ownerDocument.defaultView;
    if (!open) {
      if (pressed.current) button.current?.blur();
      return;
    }
    const onPress = () => (pressed.current = true);
    const onKey = () => (pressed.current = false);
    view?.addEventListener("pointerdown", onPress, true);
    view?.addEventListener("keydown", onKey, true);
    return () => {
      view?.removeEventListener("pointerdown", onPress, true);
      view?.removeEventListener("keydown", onKey, true);
    };
  }, [open]);
  return (
    <>
      <Button
        ref={button}
        quiet
        aria-label={props.text === undefined ? label : `${label}: ${props.text}`}
        title={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={(event) => {
          // No click count: the keyboard pressed it.
          pressed.current = event.detail > 0;
          setOpen(!open);
        }}
      >
        {icon === undefined ? props.text : <Icon of={icon} />}
        <Icon of={ChevronDown} size={14} />
      </Button>
      {open ? (
        <Popup anchor={button} class="od-action-menu" onClose={close}>
          <OptionList
            label={label}
            options={props.actions.map(({ id, ...look }) => {
              const action = actionById(id);
              const shortcut = action.shortcuts[platform][0];
              return {
                ...look,
                value: id,
                label: action.title,
                disabled: !props.available(id),
                ...(shortcut === undefined ? {} : { hint: shortcutLabel(shortcut, platform) }),
              };
            })}
            onPick={(id) => {
              close();
              props.run(id as Id);
            }}
            onClose={close}
          />
          {props.note ? <p class="od-action-menu-note">{props.note}</p> : null}
        </Popup>
      ) : null}
    </>
  );
}
