// The app's entry: bundled as `dist/main.mjs`, next to `preload.cjs` and `renderer/`.

import { app } from "electron";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { fileFromArgs, joinFromArgs, joinHeadersFromArgs, startApp } from "./app.ts";

const args = process.argv.slice(app.isPackaged ? 1 : 2);
void startApp({
  distDir: dirname(fileURLToPath(import.meta.url)),
  file: fileFromArgs(args, process.cwd()),
  join: joinFromArgs(args),
  joinHeaders: joinHeadersFromArgs(args, process.cwd()),
});
