/**
 * The `times`, oldest first, from the last one that is not after `from`: when none was taken for longer
 * than the time looked at, the one before that pause is what tells how long it was.
 */
export function lately(times: readonly number[], from: number): number[] {
  return times.slice(
    Math.max(
      0,
      times.findLastIndex((time) => time <= from),
    ),
  );
}
