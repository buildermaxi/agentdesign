// `agentdesign serve <folder>`: the MCP server with no Electron and no window, for the programs of this
// machine. `--remote <data folder>`: for agents and people elsewhere, who prove who they are. A Node entry:
// `scripts/build.ts` bundles it into `dist/serve.mjs`.

import { withoutCodes } from "@opendesign/core";
import { DEFAULT_PORT } from "@opendesign/mcp";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkChromium, visualChecksText } from "./chromium.ts";
import { defaultAssetsFolder, defaultFontsFolder } from "./assets-folder.ts";
import { serve } from "./serve.ts";
import { serveRemote } from "./serve-remote.ts";

const USAGE = `Usage: agentdesign serve <folder> [--port <port>] [--assets <folder>] [--fonts <folder>]

Serves the .opendesign files of <folder> to the agents of this machine, over MCP on 127.0.0.1, with no
window and no app. A browser of this machine opens the same address without /mcp, to watch and edit
them: one page edits a design at a time, and "Edit here" takes over from another. Every change is on
the disk before it is answered. It runs until Ctrl+C, which ends the undo history and the open
transactions.
  --port <port>  The port to listen on, 0 for any free one (default ${DEFAULT_PORT}).
  --assets <folder>
                 The image library (default the agentdesign app's: ${defaultAssetsFolder()}).
  --fonts <folder>
                 The downloaded fonts, only read (default the app's: ${defaultFontsFolder()}).

       agentdesign serve --remote <data folder> --url <https URL>... [--port <port>]

Serves the projects of <data folder> to agents and people of other machines, through Tailscale
Serve or Cloudflare Tunnel on this one, which has the TLS. People open the same address in a browser and sign in with a code; those who may
write edit there, and take over the same way. Agents have a token, and one address
for all their projects, with /mcp. \`agentdesign access <data folder>\` says which projects, and who may reach them.
  --url <https URL>
                 The address it is reached at. Every other is refused, and so is every other site.`;

type Args = { port: number } & (
  | { folder: string; assets?: string; fonts?: string }
  | { remote: string; urls: string[] }
);

/** What the command line asks, or the exit code once it was answered. */
function readArgs(): Args | number {
  let parsed: {
    values: {
      port?: string;
      assets?: string;
      fonts?: string;
      remote?: string;
      url?: string[];
      help?: boolean;
    };
    positionals: string[];
  };
  try {
    parsed = parseArgs({
      options: {
        port: { type: "string" },
        assets: { type: "string" },
        fonts: { type: "string" },
        remote: { type: "string" },
        url: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    console.log(USAGE);
    return 0;
  }
  const port = values.port ?? String(DEFAULT_PORT);
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) {
    return refuse(`--port must be a number from 0 to 65535; got ${port}.`);
  }
  const { assets, fonts, remote, url: urls = [] } = values;
  if (remote !== undefined) {
    if (remote === "") return refuse("--remote needs a folder.");
    if (positionals.length > 0 || assets !== undefined || fonts !== undefined) {
      return refuse("--remote has its folders in its data folder: give no other.");
    }
    if (urls.length === 0) return refuse("--remote needs the address it is reached at, --url.");
    return { remote, urls, port: Number(port) };
  }
  if (urls.length > 0)
    return refuse("--url is for --remote: without it, only this machine is served.");
  const [folder, ...others] = positionals;
  if (folder === undefined || others.length > 0) return refuse("give one folder.");
  if (assets === "") return refuse("--assets needs a folder.");
  if (fonts === "") return refuse("--fonts needs a folder.");
  return {
    folder,
    port: Number(port),
    ...(assets === undefined ? {} : { assets }),
    ...(fonts === undefined ? {} : { fonts }),
  };
}

function refuse(message: string): number {
  console.error(withoutCodes(`agentdesign serve: ${message}\n${USAGE}`));
  return 2;
}

/** Built next to this file (`scripts/build.ts`). */
const PAGE = join(import.meta.dirname, "renderer");

async function start(options: Extract<Args, { folder: string }>) {
  const service = await serve({ ...options, page: PAGE });
  return service.ok ? { ...service, line: `Serving ${service.folder} at ${service.url}` } : service;
}

async function startRemote({ remote, urls, port }: Extract<Args, { remote: string }>) {
  const service = await serveRemote({ data: remote, urls, port, page: PAGE });
  return service.ok
    ? { ...service, pageUrl: null, line: `Serving ${urls.join(", ")} at ${service.local}` }
    : service;
}

const args = readArgs();
if (typeof args === "number") process.exitCode = args;
else {
  const service = "remote" in args ? await startRemote(args) : await start(args);
  if (service.ok) {
    // The one line of stdout: a program that starts the server reads the URL there.
    console.log(service.line);
    // For a person, so beside it.
    if (service.pageUrl !== null) {
      console.error(`Open ${service.pageUrl} in a browser to see the designs.`);
    }
    // Asked once it serves, which waits for no browser: a design opens and saves with none.
    let checking = true;
    void checkChromium({ inServer: true }).then((problem) => {
      checking = false;
      console.error(visualChecksText(problem));
    });
    // Nothing keeps the process running once it is closed, but a browser that does not answer that check:
    // it ends with the process. Kept for a second signal: Ctrl+C under `bun run` sends several, and none
    // may cut a write short.
    const close = () =>
      service.close().then(() => {
        if (checking) process.exit();
      });
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void close());
  } else {
    console.error(withoutCodes(`agentdesign serve: ${service.message}`));
    process.exitCode = 1;
  }
}
