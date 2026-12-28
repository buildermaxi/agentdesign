// The server of the app's window, in a process of its own that Electron starts: bundled as
// `dist/app-server.mjs` (`scripts/build.ts`).

import { parentPort } from "./parent-port.ts";
import { runAppProcess } from "./app-process.ts";

const port = parentPort();
if (port === null) {
  console.error("This is started by the agentdesign app: for a server alone, `agentdesign serve`.");
  process.exitCode = 2;
} else runAppProcess(port, { exit: () => process.exit() });
