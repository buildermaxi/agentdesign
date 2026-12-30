/**
 * The two-finger swipe of a trackpad on Home and Settings, on a Mac (#111): which wheel events make one step
 * back or forward. A page gets no event of the fingers themselves: only what they scroll, in the direction
 * the system gives it (natural or not), then the momentum, which Chromium tells apart.
 */
export type SwipeStep = "back" | "forward";

/**
 * How far the fingers scroll sideways, in pixels, before it is a step: accelerated by the system, so a
 * quick swipe gets there in less of the trackpad. It is not a distance on the trackpad: no page knows one.
 */
export const SWIPE_PX = 80;
/** What may go up or down in it whatever its direction: fingers do not move straight. */
export const SWIPE_SLOP_PX = 10;
/** Past it, how much more sideways than up and down it must be. */
export const SWIPE_RATIO = 1.3;
/**
 * No event for so long, in milliseconds, and the next one is of another swipe: nothing says that the fingers
 * left when they leave no momentum.
 */
export const SWIPE_GAP_MS = 200;

/** A wheel event, as the decision needs it. */
export type SwipeInput = {
  /** Milliseconds. */
  time: number;
  /** Positive to the right, as `WheelEvent.deltaX`. */
  dx: number;
  dy: number;
  /** The system goes on scrolling after the fingers left. */
  momentum: boolean;
  /** It is no swipe, whatever its distance: a pinch, a scroll of what is under the pointer. */
  other: boolean;
};

/** Gives the step that `input` completes, if any: at most one by swipe. */
export type SwipeTracker = (input: SwipeInput) => SwipeStep | null;

export function createSwipeTracker(): SwipeTracker {
  let last: SwipeInput | null = null;
  let x = 0;
  let y = 0;
  /** It made its step, or is no swipe: nothing more of it counts. */
  let over = false;

  return (input) => {
    const isNew =
      last === null ||
      input.time - last.time > SWIPE_GAP_MS ||
      // The fingers are back.
      (last.momentum && !input.momentum);
    last = input;
    if (isNew) {
      x = 0;
      y = 0;
      over = false;
    }
    // Only the fingers go somewhere: once they left, what they did not do is not done.
    if (input.momentum || input.other) over = true;
    if (over) return null;
    x += input.dx;
    y += Math.abs(input.dy);
    if (y > SWIPE_SLOP_PX && y * SWIPE_RATIO > Math.abs(x)) {
      over = true;
      return null;
    }
    if (Math.abs(x) < SWIPE_PX) return null;
    over = true;
    return x < 0 ? "back" : "forward";
  };
}

/**
 * Follows the swipes over `area`. It never takes an event: what scrolls goes on scrolling.
 */
export function followSwipes(area: HTMLElement, onStep: (step: SwipeStep) => void): void {
  const track = createSwipeTracker();
  area.addEventListener(
    "wheel",
    (event) => {
      const step = track({
        time: event.timeStamp,
        dx: event.deltaX,
        dy: event.deltaY,
        // Not in TypeScript's DOM yet.
        momentum: (event as WheelEvent & { momentum?: boolean }).momentum === true,
        // A pinch arrives with Ctrl; with Shift, the wheel of a mouse turns sideways.
        other:
          event.ctrlKey ||
          event.shiftKey ||
          event.defaultPrevented ||
          scrollsSideways(event.target as Element | null, area),
      });
      if (step !== null) onStep(step);
    },
    { passive: true },
  );
}

/** Whether something from `target` up to `area` scrolls sideways, at its end or not. */
function scrollsSideways(target: Element | null, area: Element): boolean {
  for (let at = target; at !== null; at = at.parentElement) {
    if (at.scrollWidth > at.clientWidth) {
      // A field scrolls its text, whatever its style says.
      if (at.localName === "input") return true;
      const { overflowX } = at.ownerDocument.defaultView!.getComputedStyle(at);
      if (overflowX === "auto" || overflowX === "scroll") return true;
    }
    if (at === area) return false;
  }
  return false;
}
