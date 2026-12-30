/** @jsxImportSource preact */
import type { LucideIcon } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { Icon } from "./icon.tsx";

/** One place in Settings: its picture, its name, `children` (its line, then what is done with it), its rows. */
export function PlaceCard(props: {
  icon: LucideIcon;
  title: string;
  problem?: boolean;
  /** The person came to see it. */
  asked?: boolean;
  rows?: readonly ComponentChildren[];
  children: [ComponentChildren, ...ComponentChildren[]];
}) {
  const [line, ...controls] = props.children;
  const { rows = [] } = props;
  return (
    <section
      class="od-settings-card od-place"
      aria-label={props.title}
      tabIndex={-1}
      data-asked={props.asked === true ? "" : undefined}
    >
      <div class="od-place-head">
        <span class="od-place-icon" data-problem={props.problem === true ? "" : undefined}>
          <Icon of={props.icon} size={20} />
        </span>
        <div class="od-place-text">
          <h3>{props.title}</h3>
          {line}
        </div>
        <div class="od-place-controls">{controls}</div>
      </div>
      {rows.length === 0 ? null : <ul class="od-place-projects">{rows}</ul>}
    </section>
  );
}

/** How it is, in one line. */
export function PlaceLine(props: {
  icon?: LucideIcon;
  dot?: boolean;
  problem?: boolean;
  title?: string | undefined;
  children: string;
}) {
  return (
    <p
      class="od-place-line"
      data-problem={props.problem === true ? "" : undefined}
      title={props.title}
    >
      {props.icon === undefined ? null : <Icon of={props.icon} size={14} />}
      {props.dot === true ? <span class="od-place-dot" aria-hidden="true" /> : null}
      <span>{props.children}</span>
    </p>
  );
}
