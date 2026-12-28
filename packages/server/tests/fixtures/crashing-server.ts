// Serves `folder` and kills itself, as a crash does, at `moment` of the first save of a design that
// holds `mark`: before the new file takes the old one's place, right after, or once it is saved and
// before the reply. Prints its URL.

import * as fs from "node:fs/promises";
import { writeDesignFile } from "../../src/asset-usage.ts";
import type { AtomicWriteOps } from "../../src/atomic-write.ts";
import { serve } from "../../src/serve.ts";

const [folder, assets, moment, mark] = process.argv.slice(2);
if (folder === undefined || assets === undefined || mark === undefined) {
  throw new Error("usage: crashing-server <folder> <assets> <moment> <mark>");
}

/** Nothing of this process runs after it: no handler, no cleanup. */
async function crash(): Promise<never> {
  process.kill(process.pid, "SIGKILL");
  return new Promise(() => {});
}

const service = await serve({
  folder,
  assets,
  port: 0,
  files: {
    async writeFile(path, text, how) {
      const marked = text.includes(mark);
      const ops: AtomicWriteOps = {
        open: fs.open,
        rm: fs.rm,
        stat: fs.stat,
        async rename(from, to) {
          if (marked && moment === "before-rename") await crash();
          await fs.rename(from, to);
          if (marked && moment === "after-rename") await crash();
        },
      };
      const written = await writeDesignFile(path, text, how, ops);
      if (marked && moment === "before-reply") await crash();
      return written;
    },
  },
});
if (!service.ok) throw new Error(service.message);
console.log(service.url);
