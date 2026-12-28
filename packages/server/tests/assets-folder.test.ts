import { expect, test } from "bun:test";
import { join } from "node:path";
import { defaultAssetsFolder, defaultFontsFolder } from "../src/assets-folder.ts";

const at = (platform: NodeJS.Platform, env: Record<string, string> = {}) =>
  defaultAssetsFolder(platform, env, "/home/me");

test("the app's image library is found on each system, in its own data folder", () => {
  expect(at("linux")).toBe(join("/home/me/.config/Electron/assets"));
  expect(at("linux", { XDG_CONFIG_HOME: "" })).toBe(join("/home/me/.config/Electron/assets"));
  expect(at("linux", { XDG_CONFIG_HOME: "/conf" })).toBe(join("/conf/Electron/assets"));
  expect(at("darwin")).toBe(join("/home/me/Library/Application Support/Electron/assets"));
  expect(at("win32", { APPDATA: "/roaming" })).toBe(join("/roaming/Electron/assets"));
  // Beside its images.
  expect(defaultFontsFolder("linux", {}, "/home/me")).toBe(join("/home/me/.config/Electron/fonts"));
  expect(at("win32")).toBe(join("/home/me/AppData/Roaming/Electron/assets"));
});
