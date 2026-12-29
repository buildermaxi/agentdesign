import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type AppSettings, readAppearance } from "@opendesign/core";

const DEFAULTS: AppSettings = { appearance: "system" };

export type SettingsStore = {
  readonly now: AppSettings;
  change(settings: Partial<AppSettings>): void;
};

/** What the person set for the app, in the file at `path`: the defaults for what it does not say. */
export function createSettingsStore(path: string): SettingsStore {
  let now = read(path);
  return {
    get now() {
      return now;
    },
    change(settings) {
      now = { ...now, ...settings };
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(now, null, 2));
      } catch (error) {
        // The window goes on as it was told, until it closes.
        console.error("The settings could not be kept:", error);
      }
    },
  };
}

function read(path: string): AppSettings {
  let kept: unknown;
  try {
    kept = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return DEFAULTS;
  }
  const fields = typeof kept === "object" && kept !== null ? (kept as Record<string, unknown>) : {};
  return { appearance: readAppearance(fields.appearance) ?? DEFAULTS.appearance };
}
