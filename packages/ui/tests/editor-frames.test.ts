import { expect, test } from "bun:test";
import { createDocument } from "@opendesign/core";
import { createEditor } from "../src/editor.ts";
import { page } from "./helpers.ts";

/** A `ResizeObserver` that records what it watches; `fire` runs the callbacks of those watching. */
function recordingObservers() {
  const observers: { callback: () => void; targets: Set<unknown> }[] = [];
  class Recording {
    readonly entry: { callback: () => void; targets: Set<unknown> };
    constructor(callback: () => void) {
      this.entry = { callback, targets: new Set() };
      observers.push(this.entry);
    }
    observe(target: unknown) {
      this.entry.targets.add(target);
    }
    unobserve(target: unknown) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.targets.clear();
    }
  }
  return {
    Recording,
    watching: (target: unknown) => observers.filter((entry) => entry.targets.has(target)),
  };
}

test("a resized window redraws the HUD, with no input needed", () => {
  const { window, container } = page();
  const observers = recordingObservers();
  const frames: (() => void)[] = [];
  Object.assign(window, {
    ResizeObserver: observers.Recording,
    requestAnimationFrame: (run: () => void) => frames.push(run),
  });
  const editor = createEditor(container, createDocument(), {
    runCommand: () => ({ ok: true, output: {} }),
  });
  const viewport = container.querySelector(".od-viewport");
  const canvas = container.querySelector(".od-hud");
  // The first frame is drawn; nothing is armed after it.
  for (const run of frames.splice(0)) run();
  for (const entry of observers.watching(canvas)) entry.callback();
  expect(observers.watching(canvas)).toHaveLength(0);
  // The window is resized: the viewport's observer arms the next frame.
  const resized = observers.watching(viewport);
  expect(resized.length).toBeGreaterThan(0);
  for (const entry of resized) entry.callback();
  for (const run of frames.splice(0)) run();
  expect(observers.watching(canvas)).toHaveLength(1);
  editor.destroy();
});
