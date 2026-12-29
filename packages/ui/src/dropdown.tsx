/** @jsxImportSource preact */
import { ChevronDown } from "lucide-preact";
import { useRef, useState } from "preact/hooks";
import { Icon } from "./icon.tsx";
import { type Option, OptionList, Popup } from "./popup.tsx";

/**
 * One value out of a list too long to show: a button with the value, and its list in a popup. The
 * panels' counterpart of `Select`, drawn by the app. With no value it shows `placeholder`, muted
 * (what applies without one), or `Mixed`. A value none of `options` has is listed too, as it is.
 * With `unset`, the list starts with a line that takes the value away.
 */
export function Dropdown(props: {
  label: string;
  value: string | null;
  options: readonly Option[];
  placeholder?: string;
  /** What the line that takes the value away says: the placeholder's own value, if any. */
  unset?: string;
  /** What is edited has several values: picking any, the unset line included, sets them all. */
  mixed?: boolean;
  disabled?: boolean;
  /** For its place in a row (a width), never for its look. */
  class?: string;
  onPick(value: string | null): void;
}) {
  const { value, class: place = "" } = props;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const known = props.options.find((option) => option.value === value);
  const options: Option[] = [
    ...(props.unset === undefined ? [] : [{ value: "", label: props.unset }]),
    ...props.options,
    ...(value === null || known !== undefined ? [] : [{ value, label: value }]),
  ];
  return (
    <>
      <button
        ref={button}
        type="button"
        class={`od-dropdown ${place}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={props.label}
        data-value={value ?? undefined}
        disabled={props.disabled}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          event.stopPropagation();
          setOpen(true);
        }}
      >
        <span class="od-dropdown-text" data-empty={value === null ? "" : undefined}>
          {props.mixed === true
            ? "Mixed"
            : value === null
              ? (props.placeholder ?? "")
              : (known?.label ?? value)}
        </span>
        <Icon of={ChevronDown} size={14} />
      </button>
      {open ? (
        <Popup anchor={button} onClose={() => setOpen(false)}>
          <OptionList
            label={props.label}
            options={options}
            selected={value ?? (props.unset === undefined || props.mixed === true ? null : "")}
            onPick={(picked) => {
              setOpen(false);
              if (props.mixed === true || picked !== (value ?? ""))
                props.onPick(picked === "" ? null : picked);
            }}
            onClose={() => setOpen(false)}
          />
        </Popup>
      ) : null}
    </>
  );
}
