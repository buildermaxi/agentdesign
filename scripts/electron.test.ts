import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { electronPath } from "./electron.ts";

let said: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(() => {
  said = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => said.mockRestore());

/** What `require("electron")` does when its download fails `failures` times, then works. */
function downloads(failures: number) {
  let calls = 0;
  const load = () => {
    calls++;
    if (calls <= failures) throw new Error("Electron failed to install correctly.");
    return "/electron";
  };
  return { load, calls: () => calls };
}

test("a download of Electron that fails is tried again", async () => {
  const { load, calls } = downloads(2);
  expect(await electronPath(load, [0, 0, 0])).toBe("/electron");
  expect(calls()).toBe(3);
  expect(said).toHaveBeenCalledTimes(2);
});

test("one that keeps failing fails, under its own name", async () => {
  const { load, calls } = downloads(Infinity);
  const error = await electronPath(load, [0, 0, 0]).catch((thrown: unknown) => thrown);
  expect(String(error)).toBe(
    "Error: Electron could not be downloaded, in 4 attempts: what stopped each is above.",
  );
  expect((error as Error).cause).toEqual(new Error("Electron failed to install correctly."));
  expect(calls()).toBe(4);
});
