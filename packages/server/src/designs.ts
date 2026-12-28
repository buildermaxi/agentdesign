import { join } from "node:path";
import { type AssetUsage, openAssetUsage, USAGE_FILE } from "./asset-usage.ts";
import { isLibraryFolder } from "./assets-folder.ts";
import { errorMessage } from "./atomic-write.ts";
import type { ServedFolder } from "./folder.ts";
import { type ImageLibrary, openImageLibrary } from "./image-library.ts";
import { type Library, renderResources } from "./library.ts";
import { createWorkspace, type Workspace, type WorkspaceOptions } from "./workspace.ts";

/** The designs of one folder, with the images and the fonts they show. */
export type Designs = {
  workspace: Workspace;
  library: ImageLibrary;
  usage: AssetUsage;
  resources: Library;
  /** Waits for the writes running, what they reference and the library's index included. */
  close(): Promise<void>;
};

export type DesignsOptions = Omit<WorkspaceOptions, "usage"> & {
  /** The image library's folder. */
  assets: string;
  /** Whether that folder is opened whatever it holds, as the app opens its own. */
  anyAssets?: boolean;
  /** The downloaded fonts', only read. */
  fonts: string;
};

export async function openDesigns(
  folder: ServedFolder,
  options: DesignsOptions,
): Promise<{ ok: true; designs: Designs } | { ok: false; message: string }> {
  const { assets, anyAssets = false, fonts, ...others } = options;
  let library: ImageLibrary;
  let usage: AssetUsage;
  try {
    if (!anyAssets && !(await isLibraryFolder(assets))) {
      return {
        ok: false,
        message: `${assets} is not an image library, and holds other files: give an empty folder, or a library.`,
      };
    }
    library = await openImageLibrary(assets);
    usage = await openAssetUsage(join(assets, USAGE_FILE), {
      libraryEmpty: library.entries().size === 0,
      lost: (hashes) => missingFrom(library, hashes),
      onLost: (path, _message, missing) => workspace.warn(path, missingMessage(missing)),
    });
  } catch (error) {
    return { ok: false, message: `Cannot open the image library: ${errorMessage(error)}` };
  }
  const workspace = createWorkspace(folder, { ...others, usage });
  return {
    ok: true,
    designs: {
      workspace,
      library,
      usage,
      resources: renderResources(library, fonts),
      async close() {
        await workspace.close();
        await Promise.all([usage.flush(), library.settled()]);
      },
    },
  };
}

/**
 * Of `hashes`, those the library does not hold now, whether or not this process ever knew them: the
 * app may have added an image and deleted it since.
 */
async function missingFrom(library: ImageLibrary, hashes: readonly string[]): Promise<string[]> {
  await library.lost(hashes);
  const missing: string[] = [];
  for (const hash of new Set(hashes)) {
    // oxlint-disable-next-line no-await-in-loop -- one image in memory at a time
    if ((await library.read(hash)) === null) missing.push(hash);
  }
  return missing.toSorted();
}

const missingMessage = (missing: readonly string[]) =>
  `The design uses images that are not in the image library, and shows them as missing: ` +
  `${missing.map((hash) => `asset://${hash}`).join(", ")}. Adding the same image again restores it.`;
