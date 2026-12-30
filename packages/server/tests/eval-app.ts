// The app's server with no window, for the evals of the MCP (`packages/mcp/evals`), which start it by its
// path: `bun packages/server/tests/eval-app.ts <designs> <data>`. It renders with the Chromium of `serve`, and
// its Google Fonts are a stand-in on this machine that gives Geist, the font of the interface, for any name.
// It says where it serves, as `agentdesign serve` does. On its input, `save` has every change on disk, and
// `show <path>` has the person go to the tab of that design; each is answered by a line.

import { join } from "node:path";
import { createInterface } from "node:readline";
import { startAppHost } from "../src/app-host.ts";
import { createChromiumRenderer } from "../src/chromium.ts";
import { renderResources } from "../src/library.ts";
import { openImageLibrary } from "../src/image-library.ts";

const [designs = "", data = ""] = process.argv.slice(2);
const fonts = join(data, "fonts");
const GEIST = Bun.file(join(import.meta.dir, "../../ui/assets/geist/Geist-Variable.woff2"));

const google = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(asked) {
    const { origin, pathname, searchParams } = new URL(asked.url);
    if (pathname !== "/css2") return new Response(GEIST);
    // `Geist:ital,wght@0,100;0,200`: a face for each weight asked for, and no other.
    const [family = "", asks = ""] = searchParams.get("family")?.split(":ital,wght@") ?? [];
    const face = (one: string) => {
      const [italic, weight] = one.split(",");
      const style = italic === "1" ? "italic" : "normal";
      return `@font-face { font-family: '${family}'; font-style: ${style}; font-weight: ${weight}; src: url(${origin}/geist.woff2) format('woff2'); }`;
    };
    return new Response(asks.split(";").map(face).join("\n"));
  },
});
const assets = join(data, "assets");
const renderer = createChromiumRenderer({
  resources: renderResources(await openImageLibrary(assets), fonts),
});
const host = await startAppHost(
  {
    version: "0.1.0",
    port: 0,
    assets,
    fonts,
    googleFonts: {
      cssUrl: `http://127.0.0.1:${google.port}/css2`,
      fileOrigins: [`http://127.0.0.1:${google.port}`],
    },
    thumbnails: join(data, "thumbnails"),
    record: join(data, "projects.json"),
    folder: designs,
  },
  {
    renderer,
    shrink: async () => null,
    trash: async () => {},
    // Behind what the person looks at, as in the window.
    agentOpened: async () => {},
    settle: async () => null,
    resume() {},
    closed() {},
    report: (message) => console.error(message),
  },
);
host.installedFonts({ ok: true, faces: [] });

let ending: Promise<void> | undefined;
async function end(): Promise<void> {
  const ended = await host.quit([]);
  if (!ended.ok) await host.quit(ended.unsaved);
  await renderer.close();
  process.exit();
}
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void (ending ??= end()));
}
console.log(`Serving ${designs} at ${host.origin}/mcp`);
for await (const line of createInterface({ input: process.stdin })) {
  const documents = host.workspace.service.documents.list();
  if (line === "save") await Promise.all(documents.map((document) => document.save()));
  else {
    const path = line.slice("show ".length);
    host.shown(documents.find((document) => document.path === path)?.documentId ?? null);
  }
  console.log("done");
}
