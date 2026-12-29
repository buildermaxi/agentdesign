/** @jsxImportSource preact */
import { type Signal, signal } from "@preact/signals";
import { ChevronDown, ChevronRight, type LucideIcon } from "lucide-preact";
import { type ComponentChildren, createContext } from "preact";
import { useContext } from "preact/hooks";
import { KEEPS_TEXT_ATTRIBUTE } from "./editor.ts";
import { Icon } from "./icon.tsx";

/** The folded sections, by ID: the window's, so a fold outlives the selection and the document. */
export const FoldedSections = createContext<Signal<ReadonlySet<string>>>(signal(new Set()));

/** Whether the controls under it can write (`PanelHost.writable`): else they only show values. */
export const Writable = createContext(true);

/**
 * Controls that write. Where nothing can be written they are off, all at once: the values stay as
 * legible, and what only adds or removes is not there (`renderer.css`).
 */
export function Writing(props: { children: ComponentChildren }) {
  if (useContext(Writable)) return <>{props.children}</>;
  return (
    <fieldset class="od-read-only" disabled>
      {props.children}
    </fieldset>
  );
}

/**
 * A section of the properties panel: its title, which folds it, what it can add (`action`, at the
 * end of its heading) and its controls, which are not rendered while it is folded.
 */
export function Section(props: {
  id: string;
  title: string;
  action?: ComponentChildren;
  /** Some of its controls only change what is shown: it wraps the others in `Writing` itself. */
  mixed?: boolean;
  /** A press in it leaves the text editor open (`KEEPS_TEXT_ATTRIBUTE`). */
  keepsText?: boolean;
  /** Before its title, for the one that closes the panel. */
  icon?: LucideIcon;
  children: ComponentChildren;
}) {
  const { id, title } = props;
  const folded = useContext(FoldedSections);
  const writable = useContext(Writable);
  const closed = folded.value.has(id);
  const toggle = () => {
    const next = new Set(folded.peek());
    if (!next.delete(id)) next.add(id);
    folded.value = next;
  };
  return (
    <section
      class="od-section"
      data-section={id}
      data-folded={closed ? "" : undefined}
      aria-label={title}
      {...(props.keepsText === true ? { [KEEPS_TEXT_ATTRIBUTE]: "" } : {})}
    >
      <div class="od-panel-heading">
        <button
          type="button"
          class="od-section-toggle"
          aria-expanded={!closed}
          title={closed ? `Show ${title}` : `Hide ${title}`}
          onClick={toggle}
        >
          {props.icon === undefined ? null : <Icon of={props.icon} />}
          <span class="od-section-title">{title}</span>
          <span class="od-section-arrow">
            <Icon of={closed ? ChevronRight : ChevronDown} size={14} />
          </span>
        </button>
        {closed || !writable ? null : props.action}
      </div>
      {closed ? null : props.mixed === true ? props.children : <Writing>{props.children}</Writing>}
    </section>
  );
}
