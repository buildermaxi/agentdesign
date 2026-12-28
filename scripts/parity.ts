// `bun run parity`: builds the entry that calls the six rendering tools on both engines, the app's
// render window and the headless Chromium of `agentdesign serve`, then runs it in real Electron. The
// browser comes from `bun run install-browser`.

import { buildParity } from "./build.ts";
import { runElectron } from "./electron.ts";

if (!(await buildParity())) process.exit(1);
process.exit(await runElectron("parity.mjs", process.argv.slice(2)));
