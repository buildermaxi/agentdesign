import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * What all the runs of a series cost, whatever command started them (`--ledger`), in a file of its own: a
 * line as a run starts, with the most it may cost, and one as it ends, with what it did. A run that never
 * said its end counts for its most. One command at a time writes it.
 */
export type Ledger = {
  /** All that was spent, and the most of what has not ended. */
  readonly spent: number;
  starts(run: string, most: number): void;
  ends(run: string, dollars: number): void;
};

type Line = { run: string; most: number } | { run: string; dollars: number };

export function openLedger(path: string): Ledger {
  const runs = new Map<string, number>();
  const take = (line: Line) => runs.set(line.run, "most" in line ? line.most : line.dollars);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  // Not guessed at: a line that cannot be read is money nobody counted.
  for (const line of text.split("\n")) if (line !== "") take(JSON.parse(line) as Line);
  const write = (line: Line) => {
    appendFileSync(path, `${JSON.stringify(line)}\n`);
    take(line);
  };
  return {
    get spent() {
      return [...runs.values()].reduce((total, dollars) => total + dollars, 0);
    },
    starts: (run, most) => write({ run, most }),
    ends: (run, dollars) => write({ run, dollars }),
  };
}
