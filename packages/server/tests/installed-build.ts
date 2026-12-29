// `bun packages/server/tests/installed-build.ts <agentdesign> <version> [--blind]`: an installed build at
// work, by its command alone (#19). Each of its programs must say it is `version`; an agent makes a design,
// which must be on the disk; then each visual check runs. With `--blind`, the machine has no browser yet:
// each check must fail, and say what to run. For `scripts/smoke-install.sh` and `scripts/verify-release.ts`.
// It takes a free port and a folder of its own: no service, and nothing of who runs it.

import { VISUAL_CHECKS } from "@opendesign/mcp";
import { type Agent, connectAgent, connectAgentByStdio } from "@opendesign/mcp/testing";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createHostClient } from "../src/host-client.ts";
import { output } from "./remote-fixtures.ts";

/** What gives `check` a node to look at. */
export function visualArguments(check: string, nodeId: string): Record<string, unknown> {
  if (check === "get_computed_styles") return { nodeIds: [nodeId] };
  return check.startsWith("render_") ? { artboardId: nodeId } : { nodeId };
}

/** Those that say which rules they could not check: this server knows no installed font. */
const LINTS = new Set(["lint", "render_breakpoints"]);

export type InstalledBuild = {
  /** The `agentdesign` command. */
  command: string;
  version: string;
  blind: boolean;
  /** Tells of what went as it must. */
  passed(what: string): void;
};

/** Throws at the first thing that is not as it must be. */
export async function checkInstalledBuild(build: InstalledBuild): Promise<void> {
  const { command, version, passed } = build;
  const folder = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "agentdesign-installed-")));
  const env = Object.fromEntries(
    Object.entries(process.env).flatMap(([name, value]) =>
      value === undefined ? [] : [[name, value]],
    ),
  );
  const server = Bun.spawn([command, "serve", folder, "--port", "0"], {
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
  const agents: Agent[] = [];
  try {
    const url = await addressOf(server.stdout);
    const agent = await connectAgent(url, "installed-build");
    agents.push(agent);
    const bridge = await connectAgentByStdio([command, "mcp", "--url", url], "stdio", env);
    agents.push(bridge);
    const host = await createHostClient(new URL(url).origin).identity();
    const cli = Bun.spawnSync([command, "--version"], { env });
    const said: Record<string, unknown> = {
      "the command": cli.stdout.toString().trim(),
      "the MCP over HTTP": agent.client.getServerVersion()?.version,
      "the MCP over stdio": bridge.client.getServerVersion()?.version,
      get_document_info: output(await agent.call("get_document_info")).appVersion,
      "the host": host.ok ? host.identity.version : host.reason,
    };
    for (const [what, one] of Object.entries(said)) {
      if (one !== version) throw new Error(`${what} says ${String(one)}, not ${version}.`);
    }
    passed(`${Object.keys(said).join(", ")}: all say ${version}`);

    const { path, pageId } = output(await bridge.call("create_file", { name: "card" }));
    const board = { pageId, name: "Board", width: 200, height: 100 };
    const { nodeId } = output(await agent.call("create_artboard", board)) as { nodeId: string };
    const html = '<p style="margin: 0; font: 16px sans-serif">Saved by an agent</p>';
    output(await agent.call("insert_html", { parent: nodeId, html }));
    if (!(await fs.readFile(path as string, "utf8")).includes("Saved by an agent")) {
      throw new Error("The design is not on the disk.");
    }
    passed("an agent made a design, and it is on the disk");

    for (const check of VISUAL_CHECKS) {
      // oxlint-disable-next-line no-await-in-loop -- one render at a time
      await look(agent, check, nodeId, build.blind);
    }
    const all = VISUAL_CHECKS.join(", ");
    passed(build.blind ? `with no browser, each says what to run: ${all}` : `they run: ${all}`);
  } finally {
    await Promise.all(agents.map((agent) => agent.close().catch(() => undefined)));
    server.kill("SIGTERM");
    await server.exited;
    await fs.rm(folder, { recursive: true, force: true });
  }
  if (server.exitCode !== 0) throw new Error(`The server ended with ${server.exitCode}.`);
}

async function look(agent: Agent, check: string, nodeId: string, blind: boolean): Promise<void> {
  const result = await agent.call(check, visualArguments(check, nodeId));
  const told = JSON.stringify(result.structuredContent ?? result.content);
  if (blind) {
    if (result.isError === true && told.includes("agentdesign setup-browser")) return;
    throw new Error(`${check}, with no browser, does not say what to run: ${told}`);
  }
  if (result.isError === true) throw new Error(`${check} failed: ${told}`);
  if (LINTS.has(check) && !told.includes('"notChecked":["missing-font"]')) {
    throw new Error(`${check} does not say that it left out \`missing-font\`: ${told}`);
  }
}

/** The address in the line a server says once it answers. */
async function addressOf(stdout: ReadableStream<Uint8Array>): Promise<string> {
  let line = "";
  const decoder = new TextDecoder();
  for await (const chunk of stdout) {
    line += decoder.decode(chunk);
    if (line.includes("\n")) break;
  }
  const url = /^Serving .+ at (http:\/\/127\.0\.0\.1:\d+\/mcp)\n/.exec(line)?.[1];
  if (url === undefined) throw new Error(`The server did not start: ${line}`);
  return url;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { blind: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  const [command, version] = positionals;
  if (command === undefined || version === undefined) {
    console.error("Usage: installed-build.ts <agentdesign> <version> [--blind]");
    process.exit(2);
  }
  await checkInstalledBuild({
    command,
    version,
    blind: values.blind,
    passed: (what) => console.log(`  ok  ${what}`),
  });
}
