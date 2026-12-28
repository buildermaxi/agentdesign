/** @jsxImportSource preact */
import { X } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { FloatingBar, FloatingBarLine } from "./floating-bar.tsx";

/** How long the second click of a double click may take, in milliseconds: the systems' default. */
const DOUBLE_CLICK_MS = 500;
/** How far from the first click the second one may be, in pixels. */
const DOUBLE_CLICK_PX = 5;

/** Where a click was, in the window. */
export type ClickPlace = { readonly x: number; readonly y: number };

/**
 * What to do with the items selected in a screen, in a bar that floats at its bottom center: shown
 * while something is selected, over the list and never in it, so that selecting moves nothing. Its
 * children are quiet `Button`s with an icon, which is all that shows of them in a narrow window.
 *
 * It sits at the bottom of the closest positioned element around it, which must not be what
 * scrolls; what scrolls leaves room for it at its end.
 *
 * A first click on an item under the bar shows it, and would put a button under the second click of
 * a double click. So the bar lets the pointer through until the double click can no longer be one:
 * its time is over, or the pointer left `clicked`, the place of the click that showed the bar.
 */
export function SelectionBar(props: {
  count: number;
  /** What the bar is about, for assistive technology ("Selected files"). */
  label: string;
  clear(): void;
  /** Where the click that showed the bar was; `null` when a key did. Read as the bar shows only. */
  clicked: ClickPlace | null;
  children: ComponentChildren;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [through, setThrough] = useState(props.clicked !== null);
  // Before the bar paints: the pointer may already be on its way to it.
  useLayoutEffect(() => {
    const from = props.clicked;
    const view = root.current?.ownerDocument.defaultView ?? null;
    if (from === null || view === null) return;
    const moved = (event: PointerEvent) => {
      const away = Math.hypot(event.clientX - from.x, event.clientY - from.y);
      if (away > DOUBLE_CLICK_PX) setThrough(false);
    };
    const timer = setTimeout(() => setThrough(false), DOUBLE_CLICK_MS);
    view.addEventListener("pointermove", moved, true);
    return () => {
      clearTimeout(timer);
      view.removeEventListener("pointermove", moved, true);
    };
  }, []);
  return (
    <FloatingBar
      ref={root}
      class="od-selection-bar"
      label={props.label}
      data-through={through ? "" : undefined}
    >
      <span class="od-selection-bar-count">{props.count} selected</span>
      <FloatingBarLine />
      {props.children}
      <Button quiet icon={X} aria-label="Clear selection" title="Clear" onClick={props.clear} />
    </FloatingBar>
  );
}
