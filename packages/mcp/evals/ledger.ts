import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

/**
 * What all the runs of a series cost, whatever command started them (`--ledger`), in a file of its own: a
 * line as a run starts, with the most it may cost, and one as it ends, with what it did. A run that never
 * said its end counts for its most. One command at a time has it (`<file>.lock`): two that
 * each counted on what is left would spend it twice.
 */
export type Ledger = {
  /** All that was spent, and the most of what has not ended. */
  readonly spent: number;
  /** A run of this name starts. Gives what to call with what it did cost. */
  starts(name: string, most: number): (dollars: number) => void;
  /** Lets another command have it. */
  close(): void;
};

/** `run`: an ID of that start alone. A run done again under the same name takes nothing off the first. */
type Line = { run: string; name: string; most: number } | { run: string; dollars: number };

/**
 * Throws when another command has it. A command that was killed still does, until someone who looked deletes
 * its lock: to take it over by oneself, two commands at once could both do.
 */
export function openLedger(path: string): Ledger {
  const lock = `${path}.lock`;
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    throw new Error(
      `Another command has the ledger ${path}, or was killed: once none runs, delete ${lock}.`,
    );
  }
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
    starts(name, most) {
      const run = randomUUID();
      write({ run, name, most });
      return (dollars) => write({ run, dollars });
    },
    close: () => rmSync(lock, { force: true }),
  };
}
