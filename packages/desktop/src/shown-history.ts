/**
 * What the window showed, for Back and Forward (#111). A step is told from another by `===` alone: what it
 * is (a design, Home, Settings, whatever a tab becomes) is known to who gives it, never here.
 */
export type ShownHistory<S> = {
  /**
   * The window shows `step`, whoever asked for it. What shows already adds nothing; anything else goes
   * after it, and what was forward is gone.
   */
  shows(step: S): void;
  /** What Back (`-1`) or Forward (`1`) shows, or `null` when there is nowhere to go. */
  next(by: -1 | 1): S | null;
  /** The same, and goes there: showing it then adds nothing. */
  go(by: -1 | 1): S | null;
};

/** How many steps are kept: the oldest goes first. */
export const MAX_STEPS = 100;

/** `isThere`: whether a step can still be shown. One that cannot (a closed tab) is skipped. */
export function createShownHistory<S>(isThere: (step: S) => boolean): ShownHistory<S> {
  let steps: S[] = [];
  let at = -1;

  /** Where Back or Forward goes, or `-1`. */
  function find(by: -1 | 1): number {
    for (let index = at + by; index >= 0 && index < steps.length; index += by) {
      const step = steps[index] as S;
      // Between two times the same thing showed, what showed may be closed: it shows already.
      if (step !== steps[at] && isThere(step)) return index;
    }
    return -1;
  }

  return {
    shows(step) {
      if (at >= 0 && steps[at] === step) return;
      steps = [...steps.slice(0, at + 1), step].slice(-MAX_STEPS);
      at = steps.length - 1;
    },
    next(by) {
      const index = find(by);
      return index < 0 ? null : (steps[index] as S);
    },
    go(by) {
      const index = find(by);
      if (index < 0) return null;
      at = index;
      return steps[index] as S;
    },
  };
}
