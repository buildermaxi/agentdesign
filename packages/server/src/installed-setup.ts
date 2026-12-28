import * as fs from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.ts";
import type { InstalledSystem } from "./installed-system.ts";
import { readPublicUrl } from "./serve-remote.ts";

/** What `agentdesign up` was told and did, for the next time: `setup.json`. */
export type Setup = {
  url: string;
  port: number;
  /** The port of the address in the tailnet, or `null` for a proxy of one's own. */
  httpsPort: number | null;
  /** The ports of this machine an address of the tailnet may still lead to: ours, to end one day. */
  ports: number[];
  /** The version that was seen to run with this setup, or `null` while it changes. */
  started: string | null;
  /** The first person has been given an access. `up` gives no other: one that ended stays ended. */
  welcomed: boolean;
};

export const UNIT = "agentdesign.service";
const MARK = "# Written by `agentdesign up`, and again each time.";

const setupFile = ({ home }: InstalledSystem) => join(home, "setup.json");
const unitFile = ({ units }: InstalledSystem) => join(units, UNIT);

/**
 * The setup there is, or `undefined` when there is none. The file lost or damaged, it is made again
 * from the service, which has the address and the port.
 */
export async function readSetup(system: InstalledSystem): Promise<Setup | undefined> {
  const text = await fs.readFile(setupFile(system), "utf8").catch(() => "");
  const read = parseSetup(text);
  if (read !== undefined) return read;
  const unit = await readUnit(system);
  const [, url, port] = /^ExecStart=.* --url (\S+) --port (\d+)$/m.exec(unit?.text ?? "") ?? [];
  if (unit?.ours !== true || url === undefined || port === undefined) return undefined;
  const address = new URL(url);
  const tailnet = address.hostname.endsWith(".ts.net");
  return {
    url,
    port: Number(port),
    httpsPort: tailnet ? Number(address.port || 443) : null,
    ports: [Number(port)],
    started: null,
    welcomed: true,
  };
}

function parseSetup(text: string): Setup | undefined {
  let read: Partial<Record<keyof Setup, unknown>> | null;
  try {
    read = JSON.parse(text) as typeof read;
  } catch {
    return undefined;
  }
  const { url, port, httpsPort, ports, started, welcomed } = read ?? {};
  return typeof url === "string" &&
    typeof readPublicUrl(url) !== "string" &&
    typeof port === "number" &&
    (httpsPort === null || typeof httpsPort === "number") &&
    Array.isArray(ports) &&
    ports.every((each) => typeof each === "number") &&
    (started === null || typeof started === "string") &&
    typeof welcomed === "boolean"
    ? { url, port, httpsPort, ports, started, welcomed }
    : undefined;
}

export async function writeSetup(system: InstalledSystem, setup: Setup): Promise<void> {
  await write(setupFile(system), `${JSON.stringify(setup, null, 2)}\n`);
}

/** The service of that name, and whether `up` wrote it. A link is someone else's. */
export async function readUnit(
  system: InstalledSystem,
): Promise<{ path: string; text: string; ours: boolean } | undefined> {
  const path = unitFile(system);
  const stats = await fs.lstat(path).catch(() => null);
  if (stats === null) return undefined;
  if (!stats.isFile()) return { path, text: "", ours: false };
  const text = await fs.readFile(path, "utf8");
  return { path, text, ours: text.startsWith(MARK) };
}

export async function writeUnit(system: InstalledSystem, text: string): Promise<void> {
  await fs.mkdir(system.units, { recursive: true });
  await write(unitFile(system), text);
}

export const unitText = (home: string, { url, port }: Setup): string => `${MARK}
[Unit]
Description=agentdesign server

[Service]
Environment=AGENTDESIGN_HOME=${home}
Environment=PLAYWRIGHT_BROWSERS_PATH=${home}/browsers
ExecStart=${home}/current/node ${home}/current/serve.mjs --remote ${home}/data --url ${url} --port ${port}
Restart=always
RestartSec=3
TimeoutStopSec=60
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
`;

async function write(path: string, text: string): Promise<void> {
  const written = await writeFileAtomic(path, text);
  if (!written.ok) throw new Error(written.message);
}
