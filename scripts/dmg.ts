// `bun run dmg <version>`: the app for a Mac, in `out/dmg/AgentDesign-macos-<arch>.dmg`, for the processor of the Mac
// that runs it. `release.yml` and `ci.yml` build it, then start it (`packages/desktop/tests/installed-app.ts`).
//
// With what a Mac has, and no packaging tool: the app is Electron's own, under our name, icon and files. What #1 adds
// (a signature by Apple, updates) may bring one, which needs only the names below and `FILES` from here.
// It is signed by nobody ("ad hoc"): without even that, a Mac with an Apple chip calls it damaged.

import { cp, mkdir, rename, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { build } from "./build.ts";
import { electronPath } from "./electron.ts";
import { imageOf } from "./verify-release.ts";

const root = join(import.meta.dir, "..");
const OUT = join(root, "out/dmg");
/** The name people see, in the Dock and the menu bar: a Mac takes it from here. */
const NAME = "AgentDesign";
/** What a Mac knows the app by. Another one would be another app to it. */
const ID = "io.github.buildermaxi.agentdesign";
/** What the app runs, of all that is built. */
const FILES = ["main.mjs", "app-server.mjs", "preload.cjs", "mcp.mjs", "icon.png", "renderer"];
const HELPERS = ["", " (GPU)", " (Plugin)", " (Renderer)"];

async function run(...command: string[]): Promise<void> {
  const child = Bun.spawn(command, { stdio: ["ignore", "ignore", "inherit"] });
  if ((await child.exited) !== 0) throw new Error(`Failed: ${command.join(" ")}`);
}

async function describe(app: string, values: Readonly<Record<string, string>>): Promise<void> {
  const file = join(app, "Contents/Info.plist");
  for (const [key, value] of Object.entries(values)) {
    // oxlint-disable-next-line no-await-in-loop -- one file, changed in turn
    await run("plutil", "-replace", key, "-string", value, file);
  }
}

/** Every size a Mac asks for, from the one icon. */
async function makeIcon(work: string, to: string): Promise<void> {
  const set = join(work, "icon.iconset");
  await mkdir(set);
  const from = join(root, "packages/desktop/assets/icon.png");
  await Promise.all(
    [16, 32, 128, 256, 512].flatMap((size) =>
      [1, 2].map((scale) => {
        const name = `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`;
        const side = String(size * scale);
        return run("sips", "-z", side, side, from, "--out", join(set, name));
      }),
    ),
  );
  await run("iconutil", "-c", "icns", set, "-o", to);
}

async function makeApp(work: string, app: string, version: string): Promise<void> {
  const built = join(work, "built");
  if (!(await build({ smoke: false, into: built, version }))) throw new Error("It did not build.");
  const electron = resolve(await electronPath(), "../../..");
  // Its links and rights are kept.
  await run("ditto", electron, app);
  const contents = join(app, "Contents");
  const resources = join(contents, "Resources");

  await rename(join(contents, "MacOS/Electron"), join(contents, "MacOS", NAME));
  await describe(app, {
    CFBundleName: NAME,
    CFBundleDisplayName: NAME,
    CFBundleExecutable: NAME,
    CFBundleIdentifier: ID,
    CFBundleIconFile: "icon.icns",
    CFBundleShortVersionString: version,
    CFBundleVersion: version,
    LSApplicationCategoryType: "public.app-category.graphics-design",
  });
  // The hash of Electron's own page, which is not in it any more.
  await run("plutil", "-remove", "ElectronAsarIntegrity", join(contents, "Info.plist"));
  for (const kind of HELPERS) {
    const [from, to] = [`Electron Helper${kind}`, `${NAME} Helper${kind}`];
    const helper = join(contents, "Frameworks", `${to}.app`);
    // oxlint-disable-next-line no-await-in-loop -- four, each in three steps that follow
    await rename(join(contents, "Frameworks", `${from}.app`), helper);
    // oxlint-disable-next-line no-await-in-loop -- the same
    await rename(join(helper, "Contents/MacOS", from), join(helper, "Contents/MacOS", to));
    // oxlint-disable-next-line no-await-in-loop -- the same
    await describe(helper, {
      CFBundleName: to,
      CFBundleDisplayName: to,
      CFBundleExecutable: to,
      CFBundleIdentifier: `${ID}.helper${kind.replaceAll(/[ ()]/g, "").replace(/^(?=.)/, ".")}`,
    });
  }

  await Promise.all([
    rm(join(resources, "default_app.asar")),
    rm(join(resources, "electron.icns")),
    makeIcon(work, join(resources, "icon.icns")),
    ...FILES.map((file) =>
      cp(join(built, file), join(resources, "app", file), {
        recursive: true,
        filter: (path) => !path.endsWith(".map"),
      }),
    ),
    Bun.write(
      join(resources, "app/package.json"),
      JSON.stringify({ name: "agentdesign", version, type: "module", main: "main.mjs" }),
    ),
    ...["LICENSE", "LICENSES.chromium.html"].map((file) =>
      cp(resolve(electron, "..", file), join(resources, file)),
    ),
  ]);
  // All that is inside too, as every name in it changed.
  await run("codesign", "--force", "--deep", "--sign", "-", app);
  await run("codesign", "--verify", "--deep", "--strict", app);
}

/** The disk image: the app, and the folder to drag it to. */
async function makeImage(folder: string, to: string): Promise<void> {
  await symlink("/Applications", join(folder, "Applications"));
  const make = ["create", "-volname", NAME, "-srcfolder", folder, "-format", "UDZO", "-ov", to];
  for (let left = 3; ; left--) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      return await run("hdiutil", ...make);
    } catch (error) {
      if (left === 1) throw error;
      // "Resource busy": what indexes the disk was reading it.
      // oxlint-disable-next-line no-await-in-loop -- the wait between two tries
      await Bun.sleep(5000);
    }
  }
}

const [version = "", ...others] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version) || others.length > 0) {
  console.error("Usage: bun run dmg <version>   (a version such as 0.3.0)");
  process.exit(2);
}
const { arch } = process;
if (process.platform !== "darwin" || (arch !== "arm64" && arch !== "x64")) {
  console.error("Only a Mac can make it.");
  process.exit(2);
}
await rm(OUT, { recursive: true, force: true });
const work = join(OUT, "work");
const image = join(work, "image");
await mkdir(image, { recursive: true });
await makeApp(work, join(image, `${NAME}.app`), version);
await makeImage(image, join(OUT, imageOf(arch)));
await rm(work, { recursive: true });
console.log(`AgentDesign ${version}: ${join(OUT, imageOf(arch))}`);
