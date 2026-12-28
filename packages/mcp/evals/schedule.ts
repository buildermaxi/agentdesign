import { needsAnother, type Sample } from "./results.ts";

/**
 * Runs each case `samples` times, `concurrency` at once, and a third time when two samples were asked
 * for and disagree. `left`: the runs that did not start, `budget` dollars being spent.
 */
export async function runSamples({
  ids,
  samples,
  budget,
  concurrency,
  run,
}: {
  ids: readonly string[];
  samples: number;
  budget: number;
  concurrency: number;
  /** Never throws: a run that cannot be judged is a sample with an `error`, and what it cost. */
  run(id: string, sample: number): Promise<Sample>;
}): Promise<{ done: Sample[]; left: number }> {
  const queue = ids.flatMap((id) =>
    Array.from({ length: samples }, (_, index) => ({ id, sample: index + 1 })),
  );
  const done: Sample[] = [];
  let spent = 0;
  let left = 0;
  async function work(): Promise<void> {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      if (spent >= budget) {
        left++;
        continue;
      }
      const { id, sample } = next;
      // oxlint-disable-next-line no-await-in-loop -- one run at a time for each of the workers
      const result = await run(id, sample);
      // Nothing waits from here on: of two workers that end a case together, one sees both samples.
      done.push(result);
      spent += result.dollars;
      const own = done.filter((one) => one.case === id);
      if (samples === 2 && needsAnother(own)) queue.push({ id, sample: 3 });
    }
  }
  await Promise.all(Array.from({ length: concurrency }, work));
  return { done, left };
}
