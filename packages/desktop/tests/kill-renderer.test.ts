import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import { killRenderer } from "./smoke/kill-renderer.ts";

// No signal leaves this file: 0 would reach every process of the group these tests run in.
let kill: Mock<typeof process.kill>;
beforeEach(() => {
  kill = spyOn(process, "kill").mockImplementation(() => true);
});
afterEach(() => kill.mockRestore());

test("the process of a page is killed, and no other", () => {
  killRenderer({ getOSProcessId: () => 4321 });
  expect(kill.mock.calls).toEqual([[4321, "SIGKILL"]]);
});

test.each([0, -1])("a page whose process is gone (%d) is refused, with no signal", (pid) => {
  expect(() => killRenderer({ getOSProcessId: () => pid })).toThrow("already gone");
  expect(kill).not.toHaveBeenCalled();
});
