/** @jsxImportSource preact */
import type { ComponentChildren, ComponentProps } from "preact";

/**
 * A bar of quiet controls that floats at the bottom center of the closest positioned element around
 * it, over what is there: the canvas's toolbar, the selection's bar in Home. Its place, its size and
 * its look are the same on every screen (`.od-floating-bar` in `renderer.css`): `class` is for what
 * only one bar has (a pressed tool, a count), never for those.
 */
export function FloatingBar(
  props: Omit<ComponentProps<"div">, "class" | "className" | "role"> & {
    label: string;
    role?: "group" | "toolbar";
    class: string;
    children: ComponentChildren;
  },
) {
  const { label, role = "group", class: place, children, ...rest } = props;
  return (
    <div {...rest} class={`od-floating-bar ${place}`} role={role} aria-label={label}>
      {children}
    </div>
  );
}

/** Sets apart two groups of the bar's buttons. */
export function FloatingBarLine() {
  return <span class="od-floating-bar-line" aria-hidden="true" />;
}
