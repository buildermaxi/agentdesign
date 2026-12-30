// What the app's processes did lately, for the message of a failure: whether one that did not answer
// was stuck, or got no time to run on a busy machine (#78, #92). At a load of 40 on 16 cores the slowest
// render took 0.6 s for a limit of 20, and the slowest input event 0.2 s for 10: longer limits are no help.

import { app, type ProcessMetric, webContents } from "electron";
import { readFileSync } from "node:fs";
import { lately } from "./lately.ts";

const SAMPLE_MS = 1_000;
/** As long as the shortest wait that fails a check (`waitFor`, `sendEvents`). */
const LATELY_MS = 10_000;

type Sample = {
  at: number;
  /** Seconds, since the process started. */
  cpu: number;
  /** Linux alone tells the rest. The first two are of its main thread. */
  linux?: { state: string; waited: number; diskFaults: number };
};
/** By process, oldest first. One that ended keeps its last ones. */
const known = new Map<number, { name: string; samples: Sample[] }>();
let timer: ReturnType<typeof setInterval> | undefined;
/** When each sample was taken, oldest first: far apart, this very process did not run. */
let taken: number[] = [];

/** From now on, what each process does is kept, for a few seconds. */
export function watchProcesses(): void {
  known.clear();
  taken = [];
  clearInterval(timer);
  timer = setInterval(sample, SAMPLE_MS);
  sample();
}

function sample(): void {
  const at = performance.now();
  taken = lately([...taken, at], at - LATELY_MS);
  const [start] = taken as [number];
  for (const metric of app.getAppMetrics()) {
    const { samples = [] } = known.get(metric.pid) ?? {};
    const linux = onLinux(metric.pid);
    const cpu = metric.cpu.cumulativeCPUUsage ?? 0;
    samples.push({ at, cpu, ...(linux === undefined ? {} : { linux }) });
    known.set(metric.pid, { name: nameOf(metric), samples });
  }
  for (const [pid, { samples }] of known) {
    const kept = samples.filter((one) => one.at >= start);
    if (kept.length === 0) known.delete(pid);
    else samples.splice(0, samples.length - kept.length);
  }
}

/** A page by its address without its path, which may name a file. */
function nameOf({ pid, type, name, serviceName }: ProcessMetric): string {
  const page = webContents
    .getAllWebContents()
    .find((one) => !one.isDestroyed() && one.getOSProcessId() === pid);
  if (page === undefined) return name ?? serviceName ?? type;
  const [origin] = /^[\w-]+:\/\/[^/]*/.exec(page.getURL()) ?? ["blank"];
  return `page ${origin}`;
}

function onLinux(pid: number): Sample["linux"] {
  if (process.platform !== "linux") return undefined;
  try {
    // The name of the program, in parentheses, may have spaces.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
      .replace(/^.*\) /s, "")
      .split(" ");
    const [, waited] = readFileSync(`/proc/${pid}/schedstat`, "utf8").split(" ");
    return { state: stat[0]!, diskFaults: Number(stat[9]), waited: Number(waited) / 1e9 };
  } catch {
    // It ended meanwhile.
    return undefined;
  }
}

const seconds = (value: number) => `${value.toFixed(1)} s`;

/** What each process did in its last seconds, a line for each. */
export function processesLately(): string[] {
  if (timer === undefined) return [];
  sample();
  const now = taken.at(-1)!;
  const gaps = taken.map((at, i) => at - (taken[i - 1] ?? at));
  const lines = [...known].map(([pid, { name, samples }]) => {
    const [first, last] = [samples[0]!, samples.at(-1)!];
    const did = [`${seconds(last.cpu - first.cpu)} of CPU`];
    if (first.linux !== undefined && last.linux !== undefined) {
      did.push(
        `${seconds(last.linux.waited - first.linux.waited)} waiting for a CPU`,
        `${last.linux.diskFaults - first.linux.diskFaults} faults read from disk`,
        `state ${last.linux.state}`,
      );
    }
    if (last.at < now) did.push(`ended ${seconds((now - last.at) / 1000)} ago`);
    return `${name} (${pid}), in ${seconds((last.at - first.at) / 1000)}: ${did.join(", ")}`;
  });
  return [`longest pause of the main process: ${seconds(Math.max(...gaps) / 1000)}`, ...lines];
}
