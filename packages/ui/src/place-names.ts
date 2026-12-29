import type { Platform } from "@opendesign/core";

/** What the app calls the machine it is on. */
export const thisMachine = (platform: Platform) =>
  platform === "mac" ? "this Mac" : "this computer";
/** The same at the start of a line. */
export const ThisMachine = (platform: Platform) =>
  platform === "mac" ? "This Mac" : "This computer";

/** A server, as a person knows it: `design.example.com`. */
export const hostOf = (origin: string) => origin.replace(/^https?:\/\//, "");

/** `path` as the folders to go through from the folder `home` when it is in it, else as it is. */
export function folderLabel(path: string, home: string): string {
  if (path === home) return "~";
  const rest = path.startsWith(home) ? path.slice(home.length) : "";
  return /^[/\\]/.test(rest) ? rest.slice(1).split(/[/\\]/).join(" / ") : path;
}

/** `names` as in a sentence: the first ones, then how many more there are. */
export function namesOf(names: readonly string[]): string {
  const shown = names.length > 4 ? names.slice(0, 3) : names;
  const more = names.length - shown.length;
  const words = more === 0 ? [...shown] : [...shown, `${more} others`];
  const last = words.pop() ?? "";
  return words.length === 0 ? last : `${words.join(", ")} and ${last}`;
}
