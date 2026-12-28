// `bun run serve <folder> [--port <port>]`: builds the server with no window, then runs it on Node.
// `bun run access <data folder> …`: the same for the command that says who may reach a remote one.
// A relative folder counts from the repository root, where `bun run` starts scripts: it does not say
// where it was called from.

import { join } from "node:path";
import { buildServe, DIST } from "./build.ts";

const [program = "serve", ...given] = process.argv.slice(2);
const args = given.filter((arg) => arg !== "--");
if (!(await buildServe())) process.exit(1);
const child = Bun.spawn(["node", join(DIST, `${program}.mjs`), ...args], {
  stdio: ["inherit", "inherit", "inherit"],
});
// Ctrl+C reaches the server too: this process waits for it to end cleanly.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
process.exit(await child.exited);
