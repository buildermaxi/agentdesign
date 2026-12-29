/** @jsxImportSource preact */
import type { LucideIcon } from "lucide-preact";

/** The side of an icon, in CSS pixels. */
const ICON_PX = 16;
/**
 * The weight of its lines, in CSS pixels whatever its size. Lucide's own (2 on a 24 px grid) is
 * 1.33 px at 16 px, and more in a larger icon: heavier than the 12 and 13 px text beside them.
 */
export const ICON_STROKE_PX = 1.4;

/**
 * An icon of the editor's interface, the only way to show one: `of` is a Lucide icon imported by
 * name (`import { Plus } from "lucide-preact"`), so the bundle holds only those used. It takes the
 * color of the text around it, and is hidden from assistive technology: a button that holds
 * nothing else has an `aria-label` and a `title`. In a text, `label` is the word it stands for,
 * read in its place.
 */
export function Icon(props: { of: LucideIcon; size?: number; label?: string }) {
  const { of: Glyph, size = ICON_PX, label } = props;
  const icon = (
    <Glyph
      class="od-icon"
      size={size}
      strokeWidth={ICON_STROKE_PX}
      absoluteStrokeWidth
      aria-hidden="true"
    />
  );
  if (label === undefined) return icon;
  return (
    <span class="od-icon-named">
      {icon}
      <span class="od-icon-word">{label}</span>
    </span>
  );
}
