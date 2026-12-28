/** One sample of a case, a line of `results.jsonl`. */
export type Sample = {
  case: string;
  sample: number;
  model: string;
  /** What was wrong; empty when it passed. Absent when it could not be judged. */
  problems?: string[];
  /** Why it could not be judged: it counts for nothing. */
  error?: string;
  calls?: number;
  failedCalls?: number;
  dollars: number;
  seconds: number;
};

export type Verdict = "pass" | "fail" | "not judged";

/** A case fails when half of its judged samples or more do. */
export function verdictOf(samples: readonly Sample[]): Verdict {
  const judged = samples.filter(({ problems }) => problems !== undefined);
  if (judged.length === 0) return "not judged";
  return failed(judged).length * 2 >= judged.length ? "fail" : "pass";
}

/** Whether the first two samples of a case disagree: a third decides. */
export const needsAnother = (samples: readonly Sample[]): boolean =>
  samples.length === 2 &&
  samples.every(({ problems }) => problems !== undefined) &&
  failed(samples).length === 1;

/** Of `bun run evals`: 2 when a sample was not judged or did not run (`left`), else 1 when a case failed. */
export function exitCodeOf(samples: readonly Sample[], left: number): 0 | 1 | 2 {
  if (left > 0 || samples.some(({ problems }) => problems === undefined)) return 2;
  const cases = [...Map.groupBy(samples, (one) => one.case).values()];
  return cases.some((own) => verdictOf(own) === "fail") ? 1 : 0;
}

const failed = (samples: readonly Sample[]) =>
  samples.filter(({ problems = [] }) => problems.length > 0);
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** The samples of a `results.jsonl`. */
export const readResults = (text: string): Sample[] =>
  text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Sample);

/** A line per case, then what was wrong, then the cost. `baseline`: an earlier run, to compare. */
export function summarize(samples: readonly Sample[], baseline: readonly Sample[] = []): string {
  const before = Map.groupBy(baseline, (one) => one.case);
  const lines: string[] = [];
  for (const [id, own] of Map.groupBy(samples, (one) => one.case)) {
    const judged = own.filter(({ problems }) => problems !== undefined);
    const passed = judged.length - failed(judged).length;
    const calls =
      judged.length === 0 ? 0 : sum(judged.map((one) => one.calls ?? 0)) / judged.length;
    const earlier = before.get(id);
    const was = earlier === undefined ? "" : `  (was ${verdictOf(earlier)})`;
    lines.push(
      `${verdictOf(own).padEnd(10)}  ${id.padEnd(16)}  ${passed}/${judged.length} passed, ` +
        `${calls.toFixed(0)} calls${was}`,
    );
    for (const { sample, problems = [], error } of own) {
      for (const problem of problems) lines.push(`            #${sample}: ${problem}`);
      if (error !== undefined) lines.push(`            #${sample} not judged: ${error}`);
    }
  }
  const dollars = sum(samples.map((one) => one.dollars));
  return [...lines, "", `$${dollars.toFixed(2)} at list price.`].join("\n");
}
