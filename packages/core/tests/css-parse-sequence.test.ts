import { expect, test } from "bun:test";

// css-tree reuses its token buffer from one `parse` call to the next and reads a slot the new source did not
// write: a previous input could make a later one loop forever. A hang cannot be caught in-process, so the
// calls run in a child process with a deadline.
const SCRIPT = `
  import { parseDeclarationList } from ${JSON.stringify(`${import.meta.dir}/../src/index.ts`)};

  for (const text of ["a: b;c(", "a()){", "color: red; width: calc(", "rgb(0)) {"]) {
    parseDeclarationList(text);
  }

  // Fixed-seed sequence of bracket-heavy inputs (mulberry32). Without the workaround, it hangs around run 1050.
  let state = 7;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pieces = ["a", "b(", "(", ")", "[", "]", "{", "}", ";", ":", " "];
  for (let run = 0; run < 2500; run++) {
    let text = "";
    const length = Math.floor(random() * 12);
    for (let i = 0; i < length; i++) text += pieces[Math.floor(random() * pieces.length)];
    parseDeclarationList(text);
  }
`;

test("a previous call never makes parseDeclarationList hang", () => {
  const result = Bun.spawnSync([process.execPath, "-e", SCRIPT], { timeout: 4_000 });
  // A process killed at the deadline has no exit code.
  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toEqual({
    exitCode: 0,
    stderr: "",
  });
});
