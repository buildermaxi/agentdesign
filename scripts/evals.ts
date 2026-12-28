// `bun run evals`: builds the server with no window, then runs the evals of the MCP on it
// (`packages/mcp/evals`).

import { join } from "node:path";
import { buildServe } from "./build.ts";

if (!(await buildServe())) process.exit(2);
const run = join(import.meta.dir, "../packages/mcp/evals/run.ts");
const child = Bun.spawn([process.execPath, run, ...process.argv.slice(2)], {
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(await child.exited);
