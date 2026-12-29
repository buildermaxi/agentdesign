import { expect, test } from "bun:test";
import { createLatestReport } from "../src/latest-report.ts";

test("an answer that comes after a later one's is not shown", () => {
  const reports = createLatestReport();
  const [first, second, third] = [reports.ask(), reports.ask(), reports.ask()];
  expect(first()).toBe(true);
  expect(third()).toBe(true);
  expect(second()).toBe(false);
  expect(reports.ask()()).toBe(true);
});

test("what was asked before it was forgotten is not shown, what is asked next is", () => {
  const reports = createLatestReport();
  const before = reports.ask();
  reports.forget();
  const after = reports.ask();
  expect(before()).toBe(false);
  expect(after()).toBe(true);
});
