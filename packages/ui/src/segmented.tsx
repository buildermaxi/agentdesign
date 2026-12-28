/** @jsxImportSource preact */
import type { LucideIcon } from "lucide-preact";
import { Icon } from "./icon.tsx";

export type Segment = { value: string; label: string; icon?: LucideIcon };

/**
 * One value out of a short list, each its own button, side by side: icons, or words. The one set is
 * pressed; with none, the one that applies anyway (`fallback`: inherited, or CSS's own) is marked,
 * lighter. A value none of `segments` has gets a segment of its own, so it shows as it is. With
 * `unsets`, a press on the one set takes the value away.
 */
export function Segmented(props: {
  label: string;
  value: string | null;
  segments: readonly Segment[];
  fallback?: string | null;
  unsets?: boolean;
  onPick(value: string | null): void;
}) {
  const { value, fallback = null } = props;
  const shown = value ?? fallback;
  const known = shown === null || props.segments.some((segment) => segment.value === shown);
  const segments = known ? props.segments : [...props.segments, { value: shown, label: shown }];
  return (
    <span class="od-segmented" role="group" aria-label={props.label}>
      {segments.map(({ value: own, label, icon }) => {
        const set = own === value;
        const removes = set && props.unsets === true;
        return (
          <button
            key={own}
            type="button"
            class="od-segment"
            aria-pressed={set}
            aria-label={`${props.label}: ${label}`}
            data-value={own}
            data-fallback={value === null && own === fallback ? "" : undefined}
            title={removes ? `${label} (press again to unset)` : label}
            onClick={() => {
              if (removes) props.onPick(null);
              else if (!set) props.onPick(own);
            }}
          >
            {icon === undefined ? (
              <span class="od-segment-text">{label}</span>
            ) : (
              <Icon of={icon} size={14} />
            )}
          </button>
        );
      })}
    </span>
  );
}
