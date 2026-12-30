import { expect, test } from "bun:test";
import { lately } from "./smoke/lately.ts";

test("the samples kept go back to the one before the time looked at", () => {
  expect(lately([0, 1, 2, 3, 4, 5], 3)).toEqual([3, 4, 5]);
  expect(lately([0, 1, 2.5, 3.5], 2)).toEqual([1, 2.5, 3.5]);
  expect(lately([5, 6], 3)).toEqual([5, 6]);
});

test("a pause longer than the time looked at stays whole", () => {
  // The process did not run from 2 to 17, and 10 s are looked at.
  expect(lately([0, 1, 2, 17], 7)).toEqual([2, 17]);
});
