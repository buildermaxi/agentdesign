// One agent's session while its access changes (#20): what it is told at the connection, what it is
// refused later and why, and how it finds what it may do now. Who may reach what is in
// `remote.test.ts`; what each connection is told, in `connection.test.ts` of `packages/mcp`.

import { remoteNotes, serverInstructions } from "@opendesign/mcp";
import { type Agent, PROFILES, servedTools } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { output, type Remote, refused, sameDesign, startRemote } from "./remote-fixtures.ts";

let remote: Remote;
let logged: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(async () => {
  logged = spyOn(console, "error").mockImplementation(() => undefined);
  remote = await startRemote();
});
afterEach(async () => {
  await remote.close();
  logged.mockRestore();
});

const call = async (agent: Agent, tool: string, args?: Record<string, unknown>) =>
  output(await agent.call(tool, args));
const access = async (agent: Agent) =>
  (await call(agent, "get_guide", { topic: "access" })).guide as string;
const toolsOf = async ({ client }: Agent) => {
  const { tools } = await client.listTools();
  return tools.map(({ name }) => name);
};
const onDisk = () => fs.readFile(join(remote.folder("shop"), "card.opendesign"), "utf8");

test("a writer and a reader are served what their profiles say", async () => {
  const { shop } = remote.projects;
  for (const [role, name] of [
    ["write", "remoteWriter"],
    ["read", "remoteReader"],
  ] as const) {
    const { connection } = PROFILES[name];
    const { token } = remote.token("agent", role, { shop: role });
    // oxlint-disable-next-line no-await-in-loop -- one session after the other
    const agent = await remote.agent(token, shop);
    // oxlint-disable-next-line no-await-in-loop
    expect(await toolsOf(agent)).toEqual(servedTools(connection));
    // Whole, but for who and where: what is counted of a profile is what an agent gets.
    const told = agent.client.getInstructions() ?? "";
    const caller = /You are `([^`]+)` here/.exec(told)?.[1] ?? "";
    expect(caller).toStartWith(`${role}#`);
    const notes = remoteNotes({ id: caller, writes: connection.writes }, remote.url);
    expect(told).toBe(serverInstructions({ ...connection, caller, notes }));
    // oxlint-disable-next-line no-await-in-loop
    const guide = await access(agent);
    expect(guide).toContain(agent.client.getInstructions() as string);
    expect(guide).toContain(
      `"Shop" (\`${shop}\`, ${role === "write" ? "read and write" : "read only"})`,
    );
  }
});

test("a session goes on through a downgrade, its restoration and its end", async () => {
  const { shop, bank } = remote.projects;
  await sameDesign(remote);
  const { token, id, principal } = remote.token("agent", "claude", { shop: "write" });
  const agent = await remote.agent(token, shop);
  const told = agent.client.getInstructions() ?? "";
  expect(told).toContain("call get_guide `access`");
  expect(await access(agent)).toContain("read and write");

  // Down to reading, with no design open: the client keeps what it was told, the server does not.
  remote.store.grant(principal, shop, "read");
  const before = await onDisk();
  for (const [tool, args] of [
    ["create_page", { name: "Mine" }],
    ["create_file", { name: "mine" }],
    ["claim_comment", { commentId: "1" }],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one call after the other
    const refusal = await refused(agent, tool, args);
    expect(refusal).toMatchObject({ kind: "host", reason: "read-only" });
    expect(refusal.message).toContain("get_guide `access`");
  }
  await expect(agent.client.getPrompt({ name: "port-a-screen" })).rejects.toThrow("to read it");
  const reading = await access(agent);
  expect(reading).toContain("read only");
  expect(reading).toContain("You may read, not change");
  expect(agent.client.getInstructions()).toBe(told);
  // It tells of the projects it may reach alone, and of no place of the machine.
  for (const other of [bank, "Bank", remote.base]) expect(reading).not.toContain(other);
  expect(await toolsOf(agent)).toEqual(servedTools(PROFILES.remoteReader.connection));

  // Given back: nothing refused meanwhile was kept to be made.
  remote.store.grant(principal, shop, "write");
  expect(await access(agent)).toContain(told);
  expect(await onDisk()).toBe(before);
  expect(await fs.readdir(remote.folder("shop"))).toEqual(["card.opendesign"]);
  const { files } = (await call(agent, "list_files")) as { files: { path: string }[] };
  const file = files[0]?.path ?? "";
  await call(agent, "open_file", { path: file });
  await call(agent, "create_page", { file, name: "Mine" });
  expect(await onDisk()).toContain('"Mine"');

  // No access, then an access again with the same token; and a token that ended, for good.
  remote.store.grant(principal, shop, null);
  expect(await access(agent)).not.toContain(shop);
  expect(await call(agent, "list_files", { project: undefined })).toMatchObject({ projects: [] });
  remote.store.grant(principal, shop, "read");
  expect(await access(agent)).toContain("read only");
  remote.store.revoke(id);
  await expect(access(agent)).rejects.toThrow("No valid credential");

  // A new connection starts from what it may do now.
  const next = await remote.agent(remote.store.issue(principal, 1).token, shop);
  expect(next.client.getInstructions()).toContain("You may read, not change");
  expect(await toolsOf(next)).toEqual(servedTools(PROFILES.remoteReader.connection));
});
