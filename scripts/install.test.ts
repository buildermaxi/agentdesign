// `scripts/install.sh`, on a release that has the app beside what a server installs (#121). That of 0.1.0 and of 0.2.0
// reads a release with the same lines, and `agentdesign update` runs the one of the release it goes to.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { filesOf, IMAGES, sha256 } from "./verify-release.ts";

let folder: string;
let mirror: Bun.Server<undefined>;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "agentdesign-install-"));
  mirror = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: ({ url }) =>
      new Response(Bun.file(join(folder, "release", new URL(url).pathname.split("/").at(-1)!))),
  });
});
afterEach(async () => {
  await mirror.stop(true);
  await rm(folder, { recursive: true, force: true });
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0).each(["first", "last"])(
  "a release with the app's images %s in its sums is installed, and none is asked for",
  async (where) => {
    const arch = process.arch === "arm64" ? "arm64" : "x64";
    const name = `agentdesign-linux-${arch}`;
    const made = join(folder, name);
    await mkdir(made);
    await Bun.write(join(made, "VERSION"), "0.3.0\n");
    await Bun.write(join(made, "node"), "#!/bin/sh\n");
    await chmod(join(made, "node"), 0o755);
    const release = join(folder, "release");
    await mkdir(release);
    const packed = Bun.spawnSync([
      "tar",
      "-czf",
      join(release, `${name}.tar.gz`),
      "-C",
      folder,
      name,
    ]);
    expect(packed.exitCode).toBe(0);
    // The images are named in the sums and are not there: asking for one would fail.
    const names = filesOf("0.3.0").filter((each) => each !== "SHA256SUMS");
    const ordered = where === "last" ? names : names.toReversed();
    const lines = await Promise.all(
      ordered.map(async (each) => {
        const file = Bun.file(join(release, each));
        const bytes = (await file.exists()) ? await file.bytes() : new TextEncoder().encode(each);
        return `${sha256(bytes)}  ${each}\n`;
      }),
    );
    expect(lines.join("")).toContain(IMAGES[0]!);
    await Bun.write(join(release, "SHA256SUMS"), lines.join(""));

    const home = join(folder, "home");
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: folder,
      AGENTDESIGN_HOME: home,
      AGENTDESIGN_BIN_DIR: join(folder, "bin"),
      AGENTDESIGN_RELEASES_URL: mirror.url.origin,
    };
    const child = Bun.spawn(["sh", join(import.meta.dir, "install.sh")], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const said = `${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`;
    expect(said).toContain("Installed agentdesign 0.3.0");
    expect(await child.exited).toBe(0);
    expect(await Bun.file(join(home, "current/VERSION")).text()).toBe("0.3.0\n");
  },
);
