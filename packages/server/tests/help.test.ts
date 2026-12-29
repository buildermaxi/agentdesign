// What `--help` prints, from the programs themselves: each is run as it is built from, and its words are
// held to what the program takes and does (#32).

import { expect, test } from "bun:test";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../src");
const PROGRAMS = {
  agentdesign: join(SRC, "cli-main.ts"),
  serve: join(SRC, "main.ts"),
  access: join(SRC, "access-main.ts"),
  mcp: join(SRC, "../../mcp/src/stdio-main.ts"),
} as const;

async function run(program: keyof typeof PROGRAMS, ...args: string[]) {
  const child = Bun.spawn([process.execPath, PROGRAMS[program], ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}
/** In one line, whatever its width. */
const flat = (text: string) => text.replaceAll(/\s+/g, " ");

test("`serve --help` says that a browser edits and takes over, and what a restart ends", async () => {
  const { out, err, code } = await run("serve", "--help");
  expect([code, err]).toEqual([0, ""]);
  const text = flat(out);
  expect(text).not.toContain("read-only");
  expect(text).toContain("no window and no app");
  expect(text).toContain('one page edits a design at a time, and "Edit here" takes over');
  expect(text).toContain("those who may write edit there");
  expect(text).toContain("on the disk before it is answered");
  expect(text).toContain("ends the undo history and the open transactions");
});

test("`mcp --help` is not on stdout, which has the protocol alone, and names all it relays to", async () => {
  const { out, err, code } = await run("mcp", "--help");
  expect([code, out]).toEqual([0, ""]);
  expect(flat(err)).toContain("the app that is open, or `agentdesign serve`");
});

test("the installed command and `access` print theirs, with where an agent's token comes from", async () => {
  const [installed, access] = await Promise.all([
    run("agentdesign", "--help"),
    run("access", "--help"),
  ]);
  expect([installed.code, installed.err, access.code, access.err]).toEqual([0, "", 0, ""]);
  expect(flat(installed.out)).toContain("invite <name> --agent");
  expect(flat(installed.out)).toContain("its token, shown once");
  expect(flat(access.out)).toContain("A new token, shown once");
});

test.each(["serve", "mcp"] as const)(
  "every option `%s --help` names is one it takes",
  async (program) => {
    const { out, err } = await run(program, "--help");
    const named = [...new Set((out + err).match(/--[a-z][a-z-]*/g))].filter(
      (flag) => flag !== "--help",
    );
    expect(named.length).toBeGreaterThan(1);
    const answers = await Promise.all(
      named.map((flag) => run(program, `${flag}=`, "--no-such-option")),
    );
    for (const [i, answer] of answers.entries()) {
      expect(answer.code).toBe(2);
      // The first it does not know is what it says.
      expect(answer.err.split("\n")[0]).toContain("--no-such-option");
      expect(answer.err.split("\n")[0]).not.toContain(`'${named[i]}'`);
    }
  },
);
