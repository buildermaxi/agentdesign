import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettingsStore } from "../src/settings-store.ts";

const folder = mkdtempSync(join(tmpdir(), "agentdesign-settings-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test("what is set is there at the next start, in a folder made for it", () => {
  const path = join(folder, "new", "settings.json");
  const store = createSettingsStore(path);
  expect(store.now).toEqual({ appearance: "system" });
  store.change({ appearance: "dark" });
  expect(store.now).toEqual({ appearance: "dark" });
  expect(createSettingsStore(path).now).toEqual({ appearance: "dark" });
});

test.each(["", "[]", "null", '"dark"', '{"appearance":"sepia"}', "{"])(
  "a file that says %j gives the defaults",
  (text) => {
    const path = join(folder, "broken.json");
    writeFileSync(path, text);
    expect(createSettingsStore(path).now).toEqual({ appearance: "system" });
  },
);

test("a disk that refuses leaves the choice to the window, and says so in the log", () => {
  const path = join(folder, "file");
  writeFileSync(path, "x");
  const log = spyOn(console, "error").mockImplementation(() => {});
  const store = createSettingsStore(join(path, "settings.json"));
  store.change({ appearance: "light" });
  expect(store.now).toEqual({ appearance: "light" });
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
  expect(readFileSync(path, "utf8")).toBe("x");
});
