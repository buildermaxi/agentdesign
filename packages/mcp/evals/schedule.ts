import { needsAnother, type Sample } from "./results.ts";

/**
 * Runs each case `samples` times, `concurrency` at once, and a third time when two samples were asked
 * for and disagree. A run starts only when it could not take the total past `budget`, were it and those
 * under way to cost all they may (`most`): else it waits for one of them to end. None starts once the
 * access is refused or the plan used up: the next would meet the same, or be billed. `left`: the runs that
 * did not start, and `stopped` why.
 */
export async function runSamples({
  ids,
  samples,
  budget,
  most,
  concurrency,
  run,
}: {
  ids: readonly string[];
  samples: number;
  budget: number;
  most: number;
  concurrency: number;
  /** Never throws: a run that cannot be judged is a sample with an `error`, and what it cost. */
  run(id: string, sample: number): Promise<Sample>;
}): Promise<{ done: Sample[]; left: number; stopped?: "budget" | "access" }> {
  // One sample of every case before the second of any: a series cut short has seen them all.
  const queue = Array.from({ length: samples }, (_, index) =>
    ids.map((id) => ({ id, sample: index + 1 })),
  ).flat();
  const done: Sample[] = [];
  const running = new Set<Promise<void>>();
  let spent = 0;
  let refused = false;
  const fits = () => spent + most * (running.size + 1) <= budget;
  async function start({ id, sample }: { id: string; sample: number }): Promise<void> {
    const result = await run(id, sample);
    done.push(result);
    spent += result.dollars;
    refused ||= result.why === "access" || result.limited === true;
    const own = done.filter((one) => one.case === id);
    if (samples === 2 && needsAnother(own)) queue.push({ id, sample: 3 });
  }
  /* oxlint-disable no-await-in-loop -- one starts as another ends */
  while (running.size > 0 || (queue.length > 0 && !refused && fits())) {
    while (queue.length > 0 && !refused && running.size < concurrency && fits()) {
      const one: Promise<void> = start(queue.shift()!).finally(() => running.delete(one));
      running.add(one);
    }
    await Promise.race(running);
  }
  /* oxlint-enable no-await-in-loop */
  const left = queue.length;
  if (left === 0) return { done, left };
  return { done, left, stopped: refused ? "access" : "budget" };
}
