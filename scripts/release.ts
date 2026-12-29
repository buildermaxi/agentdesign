// `bun run release <version> [--arch=x64,arm64]`: what `scripts/install.sh` installs, in `out/release`.
// One archive for each processor, with the Node it runs on: a server then needs no Node, Bun or git.
// Any machine builds both, since nothing here is compiled. `.github/workflows/release.yml` publishes it.

import { chmod, cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { buildServe, DIST } from "./build.ts";

const root = join(import.meta.dir, "..");
const OUT = join(root, "out/release");

/** Its checksums, from https://nodejs.org/dist/v<version>/SHASUMS256.txt: change them together. */
const NODE_VERSION = "24.24.0";
const NODE_SHA256 = {
  x64: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  arm64: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
} as const;
type Arch = keyof typeof NODE_SHA256;

/** `serve` and `mcp` are programs of their own; the rest is `cli.mjs`. */
const LAUNCHER = `#!/bin/sh
here="$(dirname "$(readlink -f "$0")")"
export AGENTDESIGN_HOME="\${here%/versions/*}"
export PLAYWRIGHT_BROWSERS_PATH="$AGENTDESIGN_HOME/browsers"
program=cli
case "\${1:-}" in serve | mcp) program="$1"; shift ;; esac
exec "$here/node" "$here/$program.mjs" "$@"
`;

async function run(command: string[], cwd = root): Promise<void> {
  const child = Bun.spawn(command, { cwd, stdio: ["ignore", "inherit", "inherit"] });
  if ((await child.exited) !== 0) throw new Error(`Failed: ${command.join(" ")}`);
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** Node's own build for `arch`, unpacked: its program and its license. */
async function fetchNode(arch: Arch, folder: string): Promise<void> {
  const name = `node-v${NODE_VERSION}-linux-${arch}`;
  const response = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${name}.tar.gz`);
  if (!response.ok) throw new Error(`${response.url} answered ${response.status}.`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== NODE_SHA256[arch]) throw new Error(`${name} is not the one expected.`);
  const archive = join(folder, "..", `${name}.tar.gz`);
  await Bun.write(archive, bytes);
  const files = [`${name}/bin/node`, `${name}/LICENSE`];
  await run(["tar", "-xzf", archive, "-C", folder, "--strip-components=1", ...files]);
  await run(["mv", join(folder, "bin/node"), join(folder, "node")]);
  await run(["mv", join(folder, "LICENSE"), join(folder, "NODE-LICENSE")]);
  await rm(join(folder, "bin"), { recursive: true });
}

async function pack(version: string, arch: Arch): Promise<string> {
  const name = `agentdesign-linux-${arch}`;
  const folder = join(OUT, "work", name);
  await mkdir(folder, { recursive: true });
  await fetchNode(arch, folder);
  await Promise.all([
    ...["cli.mjs", "serve.mjs", "mcp.mjs"].map((file) => cp(join(DIST, file), join(folder, file))),
    cp(join(DIST, "renderer"), join(folder, "renderer"), {
      recursive: true,
      filter: (path) => !path.endsWith(".map"),
    }),
    // Runs the browser, and installs it.
    cp(
      join(root, "packages/server/node_modules/playwright-core"),
      join(folder, "node_modules/playwright-core"),
      {
        recursive: true,
        dereference: true,
      },
    ),
    Bun.write(join(folder, "VERSION"), `${version}\n`),
    Bun.write(join(folder, "agentdesign"), LAUNCHER),
  ]);
  await chmod(join(folder, "agentdesign"), 0o755);
  const archive = `${name}.tar.gz`;
  const owner = ["--owner=0", "--group=0", "--numeric-owner"];
  await run(["tar", ...owner, "-czf", join(OUT, archive), "-C", join(OUT, "work"), name]);
  return archive;
}

const [version = "", ...options] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) {
  console.error("Usage: bun run release <version> [--arch=x64,arm64]   (a version such as 0.2.0)");
  process.exit(2);
}
const asked = options.find((each) => each.startsWith("--arch="))?.slice(7) ?? "x64,arm64";
const archs = asked.split(",").map((arch) => {
  if (!(arch in NODE_SHA256)) throw new Error(`There is no build for ${arch}.`);
  return arch as Arch;
});
await rm(OUT, { recursive: true, force: true });
if (!(await buildServe({ elsewhere: true, version }))) process.exit(1);
const archives = await Promise.all(archs.map((arch) => pack(version, arch)));
await cp(join(root, "scripts/install.sh"), join(OUT, "install.sh"));
const sums = await Promise.all(
  [...archives, "install.sh"].map(
    async (file) => `${sha256(await Bun.file(join(OUT, file)).bytes())}  ${file}\n`,
  ),
);
await Bun.write(join(OUT, "SHA256SUMS"), sums.join(""));
await rm(join(OUT, "work"), { recursive: true });
console.log(`agentdesign ${version}, in ${OUT}: ${archives.join(", ")}`);
