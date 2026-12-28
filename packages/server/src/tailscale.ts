import type { Run } from "./installed-system.ts";

/** The ports tried in turn for the address, the one with no number in it first. */
const HTTPS_PORTS = [443, 8443, 10443] as const;

const HTTPS_SETTINGS = "https://login.tailscale.com/admin/dns";

/** This machine in its tailnet: its name there, and the ports `tailscale serve` has already. */
type Tailnet = { name: string; ip: string | undefined; taken: ReadonlyMap<number, string | null> };

export type Route = { url: string; httpsPort: number };

/**
 * The address `tailscale serve` can give the server that listens on `port`, or why it cannot, in words
 * that say what to do. Nothing is changed yet, and an address given to something else stays its own.
 */
export async function findRoute(
  run: Run,
  port: number,
  /** Whether something of this machine answers at `ip:port`: the tailnet would no longer reach it. */
  answers: (ip: string, port: number) => Promise<boolean>,
): Promise<({ ok: true } & Route) | { ok: false; message: string }> {
  const tailnet = await readTailnet(run);
  if (typeof tailnet === "string") return { ok: false, message: tailnet };
  const { name, ip, taken } = tailnet;
  const given = (httpsPort: number) => ({
    ok: true as const,
    url: httpsPort === 443 ? `https://${name}` : `https://${name}:${httpsPort}`,
    httpsPort,
  });
  for (const [httpsPort, target] of taken) if (target === targetOf(port)) return given(httpsPort);
  for (const httpsPort of HTTPS_PORTS) {
    if (taken.has(httpsPort)) continue;
    // oxlint-disable-next-line no-await-in-loop -- the first that is free, in this order
    if (ip !== undefined && (await answers(ip, httpsPort))) continue;
    return given(httpsPort);
  }
  return {
    ok: false,
    message:
      `The ports ${HTTPS_PORTS.join(", ")} of ${name} are all in use (\`tailscale serve status\`). ` +
      "Free one, then run `agentdesign up` again.",
  };
}

/** Leads `httpsPort` of the tailnet to the server. What Tailscale says and asks is shown. */
export async function openRoute(run: Run, port: number, httpsPort: number): Promise<boolean> {
  const args = ["serve", "--bg", `--https=${httpsPort}`, targetOf(port)];
  return (await run("tailscale", args, { show: true })).code === 0;
}

/** Ends what `openRoute` did, unless the port leads elsewhere by now. */
export async function closeRoute(run: Run, port: number): Promise<void> {
  const tailnet = await readTailnet(run);
  if (typeof tailnet === "string") return;
  for (const [httpsPort, target] of tailnet.taken) {
    if (target !== targetOf(port)) continue;
    // oxlint-disable-next-line no-await-in-loop -- each changes the same configuration
    await run("tailscale", ["serve", `--https=${httpsPort}`, "off"]);
  }
}

const targetOf = (port: number) => `http://127.0.0.1:${port}`;

async function readTailnet(run: Run): Promise<Tailnet | string> {
  const status = await run("tailscale", ["status", "--json"]);
  if (status.code === 127) {
    return (
      "Tailscale is not installed. It gives the server a private address with TLS: install it " +
      "(https://tailscale.com/download), run `sudo tailscale up`, then `agentdesign up` again. With a " +
      "proxy of your own: `agentdesign up --url https://design.example.com`."
    );
  }
  const read = asRecord(parse(status.out));
  // Signed out, it exits with 1 and still says so in its JSON.
  if (read.BackendState !== "Running") {
    return "Tailscale is not connected: run `sudo tailscale up`, then `agentdesign up` again.";
  }
  const self = asRecord(read.Self);
  const name = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
  const domains: unknown[] = Array.isArray(read.CertDomains) ? read.CertDomains : [];
  if (name === "" || !domains.includes(name)) {
    return (
      `Your tailnet gives no HTTPS certificates yet: turn on MagicDNS and HTTPS Certificates at ${HTTPS_SETTINGS}, ` +
      "then run `agentdesign up` again."
    );
  }
  const ips: unknown[] = Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : [];
  const ip = ips.find((each) => typeof each === "string");
  const served = await run("tailscale", ["serve", "status", "--json"]);
  if (served.code !== 0) return `\`tailscale serve status\` failed: ${served.err.trim()}`;
  return { name, ip, taken: takenPorts(parse(served.out), name) };
}

/** Each port that is served, and what its address alone leads to: `null` for anything but a proxy. */
function takenPorts(config: unknown, name: string): Map<number, string | null> {
  const { TCP, Web } = asRecord(config);
  const web = asRecord(Web);
  return new Map(
    Object.keys(asRecord(TCP)).map((port) => {
      const handlers = asRecord(asRecord(web[`${name}:${port}`]).Handlers);
      const { Proxy: proxy } = asRecord(handlers["/"]);
      // With other paths beside it, the port is shared: it is not ours to take or to end.
      const alone = Object.keys(handlers).length === 1 && typeof proxy === "string";
      return [Number(port), alone ? proxy : null];
    }),
  );
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}
