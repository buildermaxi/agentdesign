import { expect, test } from "bun:test";
import { join } from "node:path";
import { BUILD_VERSION, SOURCE_VERSION } from "@opendesign/core";

test("the app's version is the desktop package's, not Electron's", async () => {
  const manifest = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as {
    version?: unknown;
  };
  expect(SOURCE_VERSION).toBe(manifest.version as string);
  expect(SOURCE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  // Never taken for the release of that number.
  expect(BUILD_VERSION).toBe(`${SOURCE_VERSION}+source`);
});
