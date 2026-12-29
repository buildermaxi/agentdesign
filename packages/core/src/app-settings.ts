import { exactKeys, isFields } from "./message-fields.ts";

/** How the app looks, apart from any design: as the system does, or always the same. */
const APPEARANCES = ["system", "light", "dark"] as const;
export type Appearance = (typeof APPEARANCES)[number];

export function readAppearance(value: unknown): Appearance | undefined {
  return APPEARANCES.find((known) => known === value);
}

/** What the Settings screen shows that the app keeps. */
export type AppSettings = { appearance: Appearance };

export function readAppSettings(value: unknown): AppSettings | undefined {
  if (!isFields(value) || exactKeys(value, ["appearance"]) !== undefined) return undefined;
  const appearance = readAppearance(value.appearance);
  return appearance === undefined ? undefined : { appearance };
}
