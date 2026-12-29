/** Lets through what answers the latest asked: an answer overtaken by a later one is of the past. */
export type LatestReport = {
  /** Asks now. What it gives says, once the answer came, whether to show it. */
  ask(): () => boolean;
  /** Nothing asked so far is to be shown. */
  forget(): void;
};

export function createLatestReport(): LatestReport {
  let asked = 0;
  let shown = 0;
  return {
    ask() {
      const own = ++asked;
      return () => {
        if (own <= shown) return false;
        shown = own;
        return true;
      };
    },
    forget: () => void (shown = asked),
  };
}
