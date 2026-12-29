import { expect } from "bun:test";
import {
  applyPatches,
  type CommandContext,
  createDocument,
  createIdGenerator,
  type Document,
  executeCommand,
  type Patch,
  serializeDocument,
  type Timers,
  validateDocument,
} from "../src/index.ts";

import { ASSETS, SVG_ICONS } from "../src/testing.ts";

export { seededRandom } from "../src/testing.ts";

/**
 * CPU time this process has used, in milliseconds. Unlike the wall clock, it stops while the
 * process waits for a CPU, so a busy machine changes it far less (#141, #142, #147).
 */
export function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/**
 * How much more CPU time `run` takes at `large` than at `small`: the median ratio of five pairs,
 * each timed back to back, after two pairs to warm up. The median stays put when a pause (a
 * collection, a compilation) lands on either side of two pairs. With `large` a multiple of
 * `small`, a linear `run` gives about that multiple, a quadratic one its square.
 *
 * A pair is one run at `large` and the time of one at `small`, taken over as many runs as make the
 * same size in all. So a linear `run` fills the same memory on both sides, and both pay for its
 * collections: timed alone, a small run often ends before any, and a linear import gave more than
 * 24 for a multiple of 8 (#178).
 *
 * A quick `run` is made again until each side lasts about `sideMs`: a pause of tens of milliseconds
 * passes for growth on a side of 15 (#80).
 */
export function growthRatio(
  run: (size: number) => void,
  small: number,
  large: number,
  sideMs = 100,
): number {
  const multiple = Math.round(large / small);
  const timed = (size: number, runs: number) => {
    const started = cpuMs();
    for (let i = 0; i < runs; i++) run(size);
    return (cpuMs() - started) / runs;
  };
  let rounds = 1;
  const pair = () => [timed(large, rounds), timed(small, multiple * rounds)] as const;
  pair();
  const [once, spread] = pair();
  // Never zero, which a run quicker than the clock's step may give.
  rounds = Math.max(1, Math.ceil(sideMs / Math.max(Math.min(once, spread * multiple), 0.05)));
  const ratio = () => {
    const [much, little] = pair();
    return much / little;
  };
  const ratios = Array.from({ length: 5 }, ratio);
  return ratios.toSorted((a, b) => a - b)[2] as number;
}

export function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function cloneDocument(doc: Document): Document {
  return JSON.parse(serializeDocument(doc)) as Document;
}

/** A document and an ID generator, with helpers that check every command they run. */
export function workspace(doc: Document = createDocument()) {
  const context: CommandContext = {
    ids: createIdGenerator("t"),
    author: { kind: "human" },
    time: Date.UTC(2026, 0, 31, 9, 30),
  };

  /**
   * Runs a command that must succeed, then checks that the document is valid and that applying
   * `inverse` to a copy gives back the document from before.
   */
  function ok<O>(name: string, input: unknown): { output: O; patches: Patch[] } {
    const before = serializeDocument(doc);
    const result = executeCommand(doc, name, input, context);
    if (!result.ok) throw new Error(`${name} failed (${result.reason}): ${result.message}`);
    const valid = validateDocument(doc);
    expect(valid.ok ? [] : valid.errors).toEqual([]);
    const restored = cloneDocument(doc);
    expect(applyPatches(restored, result.inverse).ok).toBe(true);
    expect(serializeDocument(restored)).toBe(before);
    return { output: result.output as O, patches: result.patches };
  }

  /** Runs a command that must fail with `reason`, and checks the document did not change. */
  function rejected(name: string, input: unknown, reason: string, message?: string): void {
    const before = serializeDocument(doc);
    const result = executeCommand(doc, name, input, context);
    expect(result).toMatchObject({ ok: false, reason });
    if (!result.ok && message !== undefined) expect(result.message).toContain(message);
    expect(serializeDocument(doc)).toBe(before);
  }

  function page(name = "Page"): string {
    return ok<{ pageId: string }>("createPage", { name }).output.pageId;
  }

  function frame(parent: string, tag = "div", index?: number): string {
    const input = {
      parent,
      type: "Frame",
      tag,
      name: tag,
      ...(index === undefined ? {} : { index }),
    };
    return ok<{ nodeId: string }>("createNode", input).output.nodeId;
  }

  function text(parent: string, value: string, tag = "p"): string {
    const input = { parent, type: "Text", tag, text: value };
    return ok<{ nodeId: string }>("createNode", input).output.nodeId;
  }

  function image(parent: string, src: string = ASSETS[0], index?: number): string {
    const input = {
      parent,
      type: "Image",
      tag: "img",
      src,
      ...(index === undefined ? {} : { index }),
    };
    return ok<{ nodeId: string }>("createNode", input).output.nodeId;
  }

  /** An Svg node, inserted with `insertHtml` (the only command that creates one). */
  function svg(parent: string, html = SVG_ICONS.stroke, index?: number): string {
    const input = { parent, html, ...(index === undefined ? {} : { index }) };
    const { nodeIds } = ok<{ nodeIds: string[] }>("insertHtml", input).output;
    if (nodeIds.length !== 1) throw new Error(`Expected one Svg, got ${nodeIds.length} nodes.`);
    return nodeIds[0] as string;
  }

  return { doc, context, ok, rejected, page, frame, text, image, svg };
}

/** Timers the test runs by hand: `advance` fires every timer due by then. */
export function manualTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers: Timers = {
    setTimeout(run, ms) {
      pending.set(next, { at: now + ms, run });
      return next++;
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
  };
  return {
    timers,
    pending,
    advance(ms: number) {
      now += ms;
      for (const [handle, timer] of [...pending].toSorted(([, a], [, b]) => a.at - b.at)) {
        if (timer.at > now) continue;
        pending.delete(handle);
        timer.run();
      }
    },
  };
}
