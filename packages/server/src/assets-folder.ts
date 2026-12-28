import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { recordKind, USAGE_FILE } from "./asset-usage.ts";
import { INDEX_FILE, indexKind } from "./image-library.ts";

/**
 * The app's data folder's name, which the app gives Electron: unpackaged, it would share the one of
 * every such app, opendesign (this one's former name) among them. The app's smoke test checks that
 * both lead to the same library.
 */
export const APP_DATA = "agentdesign";

type Env = Readonly<Record<string, string | undefined>>;

/** The app's image library on this machine: `agentdesign serve` shares it (#263). */
export function defaultAssetsFolder(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = homedir(),
): string {
  return join(appData(platform, env, home), APP_DATA, "assets");
}

/** The app's downloaded fonts on this machine, which `agentdesign serve` reads (#264). */
export function defaultFontsFolder(
  platform: NodeJS.Platform = process.platform,
  env: Env = process.env,
  home: string = homedir(),
): string {
  return join(appData(platform, env, home), APP_DATA, "fonts");
}

function appData(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string {
  if (platform === "darwin") return join(home, "Library/Application Support");
  // An empty variable counts as not set.
  if (platform === "win32") return env.APPDATA || join(home, "AppData/Roaming");
  return env.XDG_CONFIG_HOME || join(home, ".config");
}

/** The name of an image in a library: its hash. */
const IMAGE = /^[0-9a-f]{64}$/;

/**
 * Whether `folder` can be opened as a library without replacing a file of another program: it is
 * missing, empty (hidden files aside), or a library already, known by its index, else its record,
 * else its images. An index or a record that is another program's refuses it, whatever else is there.
 */
export async function isLibraryFolder(folder: string): Promise<boolean> {
  const names = await fs.readdir(folder).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === "ENOENT") return [];
    throw error;
  });
  const visible = names.filter((name) => !name.startsWith("."));
  if (visible.length === 0) return true;
  const kinds = await Promise.all([
    indexKind(join(folder, INDEX_FILE)),
    recordKind(join(folder, USAGE_FILE)),
  ]);
  if (kinds.includes("foreign")) return false;
  if (kinds.includes("ours")) return true;
  // Neither can be read: what is there under their names may be another program's.
  return !visible.includes(INDEX_FILE) && !visible.includes(USAGE_FILE) && visible.some(isImage);
}

const isImage = (name: string) => IMAGE.test(name);
