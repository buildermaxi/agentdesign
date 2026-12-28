import { expect, test } from "bun:test";
import { createCloseGate } from "../src/close-gate.ts";

function deferred() {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  return { promise, resolve };
}

const event = () => {
  let cancelled = false;
  return {
    preventDefault() {
      cancelled = true;
    },
    get cancelled() {
      return cancelled;
    },
  };
};

test("a close that is ready goes on once, even when several were asked for meanwhile", async () => {
  const ready = deferred();
  const gate = createCloseGate(() => ready.promise);
  const closes: string[] = [];
  const first = event();
  const second = event();
  gate(first, () => closes.push("window"));
  gate(second, () => closes.push("quit"));
  expect([first.cancelled, second.cancelled]).toEqual([true, true]);
  ready.resolve(true);
  await Bun.sleep(1);
  expect(closes).toHaveLength(1);
  const later = event();
  gate(later, () => closes.push("later"));
  expect(later.cancelled).toBe(false);
  expect(closes).toHaveLength(1);
});

test("a close that is not ready stays cancelled, and the next one prepares again", async () => {
  const results = [false, true];
  let prepared = 0;
  const gate = createCloseGate(async () => {
    prepared++;
    return results.shift() ?? true;
  });
  const closes: number[] = [];
  gate(event(), () => closes.push(1));
  await Bun.sleep(1);
  expect(closes).toEqual([]);
  gate(event(), () => closes.push(2));
  await Bun.sleep(1);
  expect([prepared, closes]).toEqual([2, [2]]);
});
