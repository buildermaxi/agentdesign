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
