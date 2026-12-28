import { expect, test } from "bun:test";
import { join } from "node:path";
import { APP_VERSION } from "../src/version.ts";

test("the app's version is the desktop package's, not Electron's", async () => {
  const manifest = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as {
    version?: unknown;
  };
  expect(APP_VERSION).toBe(manifest.version as string);
  expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
});
