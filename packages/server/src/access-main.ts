// `agentdesign access <data folder> …`: who may reach the projects of a remote server (#269). A Node
// entry: `scripts/build.ts` bundles it into `dist/access.mjs`. Whoever can write in the data folder
// is its owner: nothing here is asked over the network.

import { accessCommand } from "./access-command.ts";

process.exitCode = await accessCommand(process.argv.slice(2), {
  say: (text) => console.log(text),
  fail: (text) => console.error(text),
});
