// `agentdesign up`, `status`, `invite`…: the command of an installed server (`scripts/install.sh`). A
// Node entry: `scripts/build.ts` bundles it into `dist/cli.mjs`. The launcher beside it
// (`scripts/release.ts`) runs `serve` and `mcp`, which are programs of their own.

import { installedCommand } from "./installed-command.ts";
import { createInstalledSystem } from "./installed-system.ts";

process.exitCode = await installedCommand(
  process.argv.slice(2),
  createInstalledSystem(import.meta.dirname),
);
